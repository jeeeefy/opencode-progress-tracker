// What the AI is told, and how its answers become reports.
import { familyUsage } from "./estimate.ts"
import type { Node, Report, Run } from "./types.ts"

export const TOOL = "report_progress"

export const toolDescription =
  "Tell the user's progress bar how far the whole current request is. The user checks it to see how much work, " +
  "cost and quota is still to come. Calling it does not interrupt anything."

export const toolInput = {
  type: "object",
  properties: {
    percent: {
      type: "number",
      minimum: 0,
      maximum: 100,
      description:
        "Share of the total effort of the whole request that is done, counting verification and fixes still to come. " +
        "Be realistic rather than optimistic. Use 100 only when everything is finished.",
    },
    phase: { type: "string", description: "What is happening now, in a few words." },
    remaining: { type: "string", description: "What is still to do, in one short sentence." },
    remaining_subagents: {
      type: "integer",
      minimum: 0,
      description: "Subagents you still expect to start, not counting ones already running or started together with this call.",
    },
    new_task: {
      type: "boolean",
      description: "True only for the first report on a new user request that is unrelated to the one reported before.",
    },
  },
  required: ["percent", "phase"],
  additionalProperties: false,
} as const

export const instruction =
  `Whenever you use subagents or work through several phases, call ${TOOL}: first together with the first subagents you ` +
  "start, then each time a subagent's result arrives or a phase ends, and with 100 when all work is finished. The user " +
  "watches the resulting progress bar. Batch the call with other tool calls where you can. Requests you handle alone in a " +
  "few steps need no report, and your replies need not mention it."

export interface ReportInput {
  percent: number
  phase?: string
  remaining?: string
  remainingSubagents?: number
  newTask?: boolean
}

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined

/** Accepts the tool's input or the JSON object an asked model returned. */
export function parseReport(value: unknown): ReportInput | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const v = value as Record<string, unknown>
  const percent = Number(v.percent)
  if (v.percent === null || v.percent === "" || !Number.isFinite(percent)) return undefined
  const subagents = Number(v.remaining_subagents)
  const phase = text(v.phase, 120)
  const remaining = text(v.remaining, 300)
  return {
    percent: Math.min(100, Math.max(0, percent)),
    ...(phase ? { phase } : {}),
    ...(remaining ? { remaining } : {}),
    ...(v.remaining_subagents != null && Number.isFinite(subagents)
      ? { remainingSubagents: Math.min(200, Math.max(0, Math.round(subagents))) }
      : {}),
    ...(v.new_task === true ? { newTask: true } : {}),
  }
}

/** Finds the JSON object in a model's answer, with or without prose or a code fence around it. */
export function parseAnswer(answer: string): ReportInput | undefined {
  const start = answer.indexOf("{")
  const end = answer.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  try {
    return parseReport(JSON.parse(answer.slice(start, end + 1)))
  } catch {
    return undefined
  }
}

export function askPrompt(nodes: readonly Node[], now: number): string {
  const minutes = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))} min`
  const children = nodes.slice(1).map((n) => {
    const started = n.busyAt ?? n.created
    const state = n.running
      ? `running for ${minutes(now - started)}`
      : `${n.failed ? "failed" : "finished"} after ${minutes((n.idleAt ?? now) - started)}`
    return `- ${n.title}: ${state}`
  })
  return [
    "Status check for the user's progress bar. Do not continue the work and do not call tools.",
    "Estimate how far the user's current request is, as a share of its total effort, counting running subagents,",
    "work not started yet, verification and fixes. Be realistic rather than optimistic.",
    ...(children.length ? ["", "Subagents of this session right now:", ...children.slice(-60)] : []),
    "",
    "Answer with only this JSON object:",
    '{"percent": <0-100>, "phase": "<what is happening now, a few words>", "remaining": "<what is still to do, one short sentence>", "remaining_subagents": <subagents still to be started, not counting running ones>}',
  ].join("\n")
}

const KEEP = 30

/** The session's first workflow starts with the session. */
export function firstRun(root: Node): Run {
  return { startedAt: root.created, base: { tokens: 0, billed: 0, plan: 0 }, reports: [] }
}

/** A finished workflow ends when its session is put to work again; what follows is measured afresh. */
export function currentRun(run: Run, nodes: readonly Node[]): Run {
  const root = nodes[0]
  const last = run.reports.at(-1)
  if (!root?.running || !root.busyAt || !last || last.percent < 100 || root.busyAt <= last.at) return run
  return { startedAt: root.busyAt, base: last.usage, reports: [] }
}

export function addReport(run: Run, nodes: readonly Node[], input: ReportInput, source: Report["source"], at: number): Run {
  const { newTask, ...rest } = input
  const usage = familyUsage(nodes)
  const last = run.reports.at(-1)
  const from = newTask && last ? { startedAt: nodes[0]?.busyAt ?? at, base: last.usage, reports: [] } : run
  return { ...from, reports: [...from.reports, { at, source, ...rest, usage }].slice(-KEEP) }
}
