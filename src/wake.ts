// Continues a workflow that the Claude limit stopped, a few minutes after the limit resets. Only the
// main agent is woken: it knows the plan and restarts its own subagents, so nothing runs twice.
import type { Node, Run } from "./types.ts"
import { clock } from "./warn.ts"

export const DELAY = 5 * 60_000
/** Past this, for example after a weekend with the computer off, work no longer starts by itself. */
const TOO_LATE = 12 * 3_600_000

/** A workflow that was told to wrap up or was cut off. Stored, so that it survives a restart. */
export interface Wake {
  rootID: string
  resetsAt: number
  /** The main agent's provider at the time; a switch means that the user carried on another way. */
  providerID?: string
  /** The latest agent that the limit cut off in the middle of its work. */
  cut?: { sessionID: string; at: number }
}

/**
 * A cut-off is certain, so a warning never changes what it set. Of two warnings the earlier reset
 * counts; if the other limit still blocks the work then, the wake-up is postponed (see Core).
 */
export function merge(earlier: Wake | undefined, next: Wake, now: number): Wake {
  if (!earlier || next.cut || earlier.resetsAt <= now) return next
  if (earlier.cut) return earlier
  return { ...next, resetsAt: Math.min(earlier.resetsAt, next.resetsAt) }
}

/** Work is left if an agent was cut off, or if the main agent last reported less than 100%. */
export function unfinished(wake: Wake, run: Run): boolean {
  const last = run.reports.at(-1)
  if (!last) return wake.cut !== undefined
  return last.percent < 100 || (wake.cut !== undefined && wake.cut.at > last.at)
}

export function decide(wake: Wake, nodes: readonly Node[], run: Run, providerID: string | undefined, now: number): "wait" | "wake" | "drop" {
  const root = nodes[0]
  if (!root || now > wake.resetsAt + DELAY + TOO_LATE) return "drop"
  if (now < wake.resetsAt + DELAY) return "wait"
  // It worked through the reset, or the user, a timer or a subagent's result got there first.
  if (root.running || Math.max(root.busyAt ?? 0, root.idleAt ?? 0) >= wake.resetsAt) return "drop"
  if (wake.providerID !== providerID || !unfinished(wake, run)) return "drop"
  return nodes.some((n) => n.running) ? "wait" : "wake"
}

export function wakeText(wake: Wake, nodes: readonly Node[], now: number): string {
  const stopped = nodes.slice(1).filter((n) => n.failed && n.idleAt !== undefined && n.idleAt > wake.resetsAt - 5 * 3_600_000)
  return [
    `Automatic wake-up from the user's Progress Tracker plugin: the Claude limit that stopped this work was reset at ${clock(wake.resetsAt, now)}.`,
    "Continue the user's request where it stopped. Agents may have been cut off in the middle of an edit, so check the state of the files first, " +
      "and do not repeat work that is already done. Prefer continuing a stopped subagent over starting a new one for the same task.",
    ...(stopped.length ? ["Subagents that ended without finishing:", ...stopped.slice(-20).map((n) => `- ${n.title} (${n.id})`)] : []),
    "If nothing is left to do, or the user asked you to wait, say so in one sentence and stop.",
  ].join("\n")
}
