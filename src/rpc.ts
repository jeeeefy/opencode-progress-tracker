// RPC contract between the server part and the GUI. Shapes are documented by ./types.ts.
import { Rpc } from "@opencode/plugin/rpc"

const session = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const ProgressRpc = Rpc.define({
  id: "progress-tracker",
  methods: {
    /** ProgressState of the workflow the session belongs to. Any session of the workflow will do. */
    state: { input: session, output: { type: "object", required: ["rootID", "forecast", "subagents"] } },
    /** Asks the workflow's AI for a fresh estimate, then returns the new ProgressState. Uses some quota. */
    ask: { input: session, output: { type: "object", required: ["rootID", "forecast", "subagents"] } },
    /** Leaves a workflow that the limit stopped alone after the reset. Returns the new ProgressState. */
    cancelWake: { input: session, output: { type: "object", required: ["rootID", "forecast", "subagents"] } },
  },
  events: {
    /** Something in this workflow changed; fetch `state` again. */
    changed: {
      schema: { type: "object", properties: { rootID: { type: "string" } }, required: ["rootID"] },
    },
  },
})
