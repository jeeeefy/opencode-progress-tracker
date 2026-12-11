// The forecast. Effort is measured in USD worth of model usage (see `worth`), because raw token
// counts are dominated by cheap cache reads. Two independent estimates of the remaining effort are
// combined:
//
//   A. The AI's own percentage. If it says 40% after $2, the whole run is worth about $5.
//   B. Bottom-up. Each running subagent is expected to grow to the size of a typical finished one,
//      and each subagent the AI still plans costs one typical subagent, plus the orchestrator's share.
//
// The result is always a range. Its width is the disagreement between A and B plus a margin for
// each, so an early estimate is visibly vaguer than a late one.
import { add, minus, worth, zero } from "./prices.ts"
import type { Basis, Forecast, Node, Range, Report, Run, Usage } from "./types.ts"

export interface EstimateInput {
  /** The root session first, then every subagent below it. */
  nodes: readonly Node[]
  run: Run
  /** Worth of a typical finished subagent from earlier workflows, for when this one has none yet. */
  typicalFallback?: number
  /** Recent spend in USD worth per millisecond. */
  pace?: number
  /** Current time; needed for the time left. */
  now?: number
}

export function familyUsage(nodes: readonly Node[]): Usage {
  return nodes.reduce((sum, n) => add(sum, n.usage), zero)
}

export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** What remained at report time, reduced by spend since; approaches zero but never goes below it. */
function decay(remaining: number, spent: number): number {
  return remaining > 0 ? remaining * Math.exp(-spent / remaining) : 0
}

/** Remaining effort implied by an AI percentage. */
export function remainingFromReport(report: Report, run: Run, now: number): Range | undefined {
  const atReport = worth(minus(report.usage, run.base))
  if (atReport <= 0 || report.percent <= 0) return undefined
  const spent = Math.max(0, now - worth(report.usage))
  const left = (percent: number) => {
    const p = Math.min(99, Math.max(1, percent)) / 100
    return decay((atReport * (1 - p)) / p, spent)
  }
  // Models round and tend to be optimistic, so the margin is wider towards "more work left".
  const open = 100 - report.percent
  return { low: left(report.percent + 0.2 * open), mid: left(report.percent), high: left(report.percent - 0.3 * Math.min(report.percent, open)) }
}

/**
 * Median size of a finished subagent. Running ones that are already larger count too: leaving them out
 * would make the typical size too small exactly when the long tasks are the ones still running.
 */
function typicalWorth(finished: readonly Node[], running: readonly Node[]): number | undefined {
  const sizes = finished.map((c) => worth(c.usage))
  const first = median(sizes)
  return first === undefined ? undefined : median([...sizes, ...running.map((c) => worth(c.usage)).filter((w) => w > first)])
}

const openWorth = (child: Node, typical: number) => Math.max(typical - worth(child.usage), 0.2 * typical)

/** Time the slowest running subagent still needs at its own speed. More agents cannot shorten this. */
function slowest(input: EstimateInput): number {
  const running = input.nodes.slice(1).filter((c) => c.running && worth(c.usage) > 0)
  const finished = input.nodes.slice(1).filter((c) => !c.running && !c.failed && c.created >= input.run.startedAt && worth(c.usage) > 0)
  const typical = typicalWorth(finished, running) ?? input.typicalFallback
  if (typical === undefined || input.now === undefined) return 0
  const now = input.now
  return Math.max(0, ...running.map((c) => (openWorth(c, typical) / worth(c.usage)) * Math.max(0, now - c.created)))
}

/** Remaining effort from the subagents that are running or still planned. */
export function remainingFromSubagents(input: EstimateInput): Range | undefined {
  const [root, ...children] = input.nodes
  if (!root) return undefined
  const ours = children.filter((c) => c.created >= input.run.startedAt || c.running)
  const running = ours.filter((c) => c.running)
  const finished = ours.filter((c) => !c.running && !c.failed && worth(c.usage) > 0)
  const typical = typicalWorth(finished, running) ?? input.typicalFallback
  const planned = plannedLeft(input.run, ours)
  if (typical === undefined || (running.length === 0 && planned === 0)) return undefined

  // A subagent already past the typical size still has something left to do.
  const open = running.reduce((sum, c) => sum + openWorth(c, typical), 0)
  const childWorth = ours.reduce((sum, c) => sum + worth(c.usage), 0)
  const rootWorth = worth(minus(root.usage, input.run.base))
  // Early on the orchestrator has paid for planning but no subagent work exists yet, hence the cap.
  const share = childWorth > 0 ? Math.min(0.5, rootWorth / childWorth) : 0.25
  const mid = (open + planned * typical) * (1 + share)
  const spread = finished.length >= 3 ? 1.5 : 2
  return { low: mid / spread, mid, high: mid * spread }
}

/** Subagents started in the same step as a report; the AI does not count them as still to start. */
const SAME_STEP = 15_000

/** Planned subagents from the latest report, less those started since. */
function plannedLeft(run: Run, children: readonly Node[]): number {
  const report = run.reports.at(-1)
  if (!report?.remainingSubagents) return 0
  return Math.max(0, report.remainingSubagents - children.filter((c) => c.created > report.at + SAME_STEP).length)
}

function combine(a: Range | undefined, b: Range | undefined): { left?: Range; basis: Basis } {
  if (a && b) {
    return {
      basis: "ai+subagents",
      left: { low: Math.min(a.low, b.low), mid: Math.sqrt(a.mid * b.mid), high: Math.max(a.high, b.high) },
    }
  }
  if (a) return { left: a, basis: "ai" }
  if (b) return { left: b, basis: "subagents" }
  return { basis: "none" }
}

const scale = (range: Range, by: number): Range => ({ low: range.low * by, mid: range.mid * by, high: range.high * by })

const atLeast = (range: Range, floor: number): Range => ({
  low: Math.max(range.low, floor / 1.5),
  mid: Math.max(range.mid, floor),
  high: Math.max(range.high, floor * 1.5),
})

export function estimate(input: EstimateInput): Forecast {
  const total = familyUsage(input.nodes)
  const used = minus(total, input.run.base)
  const spent = worth(used)
  const running = input.nodes.some((n) => n.running)
  const report = input.run.reports.at(-1)

  if (!running && report && report.percent >= 100) {
    return { status: "done", basis: "ai", percent: 100, used }
  }
  const status = running ? "running" : "waiting"
  // The report says 100 but something still runs: only the running work counts.
  const fromReport = report && report.percent < 100 ? remainingFromReport(report, input.run, worth(total)) : undefined
  const { left, basis } = combine(fromReport, remainingFromSubagents(input))

  // The bar starts at the AI's figure and moves on with spend, so it never contradicts the AI.
  let percent: number | undefined
  const since = report ? Math.max(0, worth(total) - worth(report.usage)) : 0
  // Without a remaining amount, a figure given before the work since then is out of date, not a low estimate.
  const stale = report !== undefined && report.percent < 100 && !left && since > 0
  if (report && !stale) {
    const atReport = left ? left.mid + since : 0
    percent = report.percent + (100 - report.percent) * (atReport > 0 ? 1 - Math.exp(-since / atReport) : 0)
  } else if (left && spent > 0) {
    percent = (100 * spent) / (spent + left.mid)
  }
  if (percent !== undefined) percent = Math.min(99, Math.max(0, percent))

  if (!left || spent <= 0) return { status, basis, ...(percent === undefined ? {} : { percent }), used }
  return {
    status,
    basis,
    ...(percent === undefined ? {} : { percent }),
    used,
    tokens: scale(left, used.tokens / spent),
    billed: scale(left, used.billed / spent),
    plan: scale(left, used.plan / spent),
    ...(running && input.pace ? { time: atLeast(scale(left, 1 / input.pace), slowest(input)) } : {}),
  }
}
