// How much of the Claude plan's 5-hour and weekly limits a dollar's worth of work uses up, measured
// from the limit readings Claude returns with each answer. Readings are account-wide and rounded to
// a whole percent, so the result is a range.
import type { QuotaForecast, Range } from "./types.ts"

export interface Reading {
  /** Percent, 0..100. */
  percent: number
  resetsAt?: number
}

export interface Sample {
  at: number
  /** Worth of the answer this reading came with, in USD. */
  worth: number
  five_hour?: Reading
  seven_day?: Reading
}

export const WINDOWS = [
  { id: "five_hour", label: "5-hour limit" },
  { id: "seven_day", label: "Weekly limit" },
] as const

export type WindowID = (typeof WINDOWS)[number]["id"]

/** Reads `native.rateLimit` of a Claude answer. */
export function readingsOf(native: unknown): Pick<Sample, WindowID> | undefined {
  const windows = (native as { rateLimit?: { unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> } } | undefined)
    ?.rateLimit?.unifiedWindows
  if (!windows) return undefined
  const out: Pick<Sample, WindowID> = {}
  for (const { id } of WINDOWS) {
    const w = windows[id]
    if (typeof w?.utilization !== "number") continue
    out[id] = { percent: w.utilization * 100, ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt * 1000 } : {}) }
  }
  return out.five_hour || out.seven_day ? out : undefined
}

export const sameWindow = (a: Reading, b: Reading) => Math.abs((a.resetsAt ?? 0) - (b.resetsAt ?? 0)) < 10 * 60_000

/** The newest reading of a limit, unless the limit has been reset since. */
export function latestReading(samples: readonly Sample[], id: WindowID, now: number): Reading | undefined {
  let newest: Sample | undefined
  for (const s of samples) if (s[id] && (!newest || s.at >= newest.at)) newest = s
  const reading = newest?.[id]
  return reading?.resetsAt !== undefined && reading.resetsAt <= now ? undefined : reading
}

/** Milliseconds until a limit is used up if all agents go on as in the last quarter of an hour. */
export function timeToEmpty(samples: readonly Sample[], id: WindowID, now: number): number | undefined {
  const latest = latestReading(samples, id, now)
  if (!latest) return undefined
  const recent = samples
    .filter((s) => s[id] && sameWindow(s[id], latest) && now - s.at < 15 * 60_000)
    .sort((a, b) => a.at - b.at)
  const first = recent[0]
  const last = recent.at(-1)
  if (!first || !last) return undefined
  const span = last.at - first.at
  const gain = last[id]!.percent - first[id]!.percent
  // Readings are whole percents, so a short stretch or a small rise says little.
  if (span < 4 * 60_000 || gain < 2.5) return undefined
  return Math.max(0, ((100 - last[id]!.percent) / gain) * span - (now - last.at))
}

/** Percentage points per USD worth, over every stretch of samples within one limit window. */
export function burnRate(samples: readonly Sample[], id: WindowID): Range | undefined {
  let points = 0
  let spend = 0
  let stretches = 0
  let first: Reading | undefined
  let peak = 0
  let stretchSpend = 0
  const close = () => {
    if (first && stretchSpend > 0) {
      points += peak - first.percent
      spend += stretchSpend
      stretches++
    }
  }
  for (const sample of samples) {
    const reading = sample[id]
    if (!reading) continue
    if (!first || !sameWindow(first, reading)) {
      close()
      first = reading
      peak = reading.percent
      stretchSpend = 0
      continue
    }
    peak = Math.max(peak, reading.percent)
    stretchSpend += sample.worth
  }
  close()
  if (spend <= 0) return undefined
  // Each stretch is the difference of two readings rounded to a whole percent.
  const error = stretches
  return { low: Math.max(0, points - error) / spend, mid: Math.max(points, 0.5) / spend, high: (points + error) / spend }
}

export function forecastQuota(samples: readonly Sample[], plan: Range | undefined, now: number): QuotaForecast[] {
  return WINDOWS.flatMap(({ id, label }) => {
    const latest = samples.findLast((s) => s[id])?.[id]
    if (!latest) return []
    const expired = latest.resetsAt !== undefined && latest.resetsAt <= now
    const rate = plan && plan.mid > 0 ? burnRate(samples, id) : undefined
    return [
      {
        id,
        label,
        percent: expired ? 0 : latest.percent,
        ...(latest.resetsAt !== undefined && !expired ? { resetsAt: latest.resetsAt } : {}),
        ...(plan && rate
          ? { extra: { low: plan.low * rate.low, mid: plan.mid * rate.mid, high: plan.high * rate.high } }
          : {}),
      },
    ]
  })
}
