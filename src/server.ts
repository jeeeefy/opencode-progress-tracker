// Server part. OpenCode creates one plugin instance per project directory in the same process. Every
// instance adds the tool and answers the RPC, but only one "leader" runs the Core; leadership moves
// to another instance when the leader unloads.
import { Plugin } from "@opencode/plugin"
import { Core, type Options } from "./core.ts"
import { instruction, parseReport, TOOL, toolDescription, toolInput } from "./report.ts"
import { ProgressRpc } from "./rpc.ts"

interface Instance {
  lead(): void
}

interface Registry {
  instances: Instance[]
  leader?: Instance
  core?: Core
}

const KEY = Symbol.for("opencode.progress-tracker.registry")
const registry: Registry = ((globalThis as Record<symbol, Registry | undefined>)[KEY] ??= { instances: [] })

function core(): Core {
  if (!registry.core) throw new Error("progress-tracker is not running")
  return registry.core
}

export default Plugin.define({
  id: "progress-tracker",
  async setup(ctx) {
    const rpc = await ctx.rpc.register(ProgressRpc, {
      state: async (input) => (await core().state((input as { sessionID: string }).sessionID)) as never,
      ask: async (input) => (await core().ask((input as { sessionID: string }).sessionID)) as never,
      cancelWake: async (input) => (await core().cancelWake((input as { sessionID: string }).sessionID)) as never,
    })

    const tool = await ctx.tool.transform((editor) =>
      editor.add({
        name: TOOL,
        description: toolDescription,
        input: toolInput,
        options: { codemode: false },
        execute: async (input, call) => {
          const report = parseReport(input)
          if (!report) throw new Error("percent must be a number from 0 to 100")
          await core().report(call.sessionID, report, "tool")
          return { content: "Progress recorded." }
        },
      }),
    )

    // Only the session the user talks to reports. A subagent sees one slice of the work, and leaving
    // its request untouched keeps its prompt cache intact.
    const prepare = async (event: { sessionID: string; system: unknown[]; tools: Record<string, unknown> }) => {
      if (!(TOOL in event.tools)) return
      if (await core().isRoot(event.sessionID).catch(() => false)) event.system.push({ type: "text", text: instruction })
      else delete event.tools[TOOL]
    }
    const hooks = [await ctx.session.hook("context", prepare as never), await ctx.session.hook("generate", prepare as never)]

    const self: Instance = {
      lead() {
        registry.leader = self
        registry.core = new Core(ctx, (rootID) => void rpc.events.emit("changed", { rootID } as never).catch(() => {}), ctx.options as Options)
      },
    }
    registry.instances.push(self)
    if (!registry.leader) self.lead()

    return async () => {
      registry.instances = registry.instances.filter((i) => i !== self)
      if (registry.leader === self) {
        registry.core?.stop()
        registry.core = undefined
        registry.leader = undefined
        registry.instances[0]?.lead()
      }
      await Promise.allSettled([...hooks, tool, rpc].map((r) => r.dispose()))
    }
  },
})
