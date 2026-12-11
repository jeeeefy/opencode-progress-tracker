// Decides when running agents hear that the Claude plan is nearly used up, and what they are told.
import { latestReading, sameWindow, timeToEmpty, WINDOWS, type Reading, type Sample, type WindowID } from "./quota.ts"

export type Level = "low" | "critical"

const MINUTE = 60_000

/**
 * Percent used at which agents are told to wrap up, and to do it at once. Fast work is told earlier:
 * from `from` percent on, when the limit lasts less than `minutes` at the current pace. The weekly
 * limit warns later and by percentage only, because each percent of it lasts several times longer.
 */
const LEVELS: Record<WindowID, Record<Level, { percent: number; from?: number; minutes?: number }>> = {
  five_hour: { low: { percent: 85, from: 70, minutes: 12 }, critical: { percent: 95, from: 80, minutes: 5 } },
  seven_day: { low: { percent: 95 }, critical: { percent: 98 } },
}

export const NAMES: Record<WindowID, string> = { five_hour: "5-hour", seven_day: "weekly" }

export interface Alert {
  id: WindowID
  level: Level
  reading: Reading
  /** Milliseconds until the limit is used up at the current pace. */
  left?: number
}

/** Limits that are nearly used up right now, the most urgent first. */
export function alerts(samples: Iterable<Sample>, now: number): Alert[] {
  const all = [...samples]
  return WINDOWS.flatMap(({ id }): Alert[] => {
    const reading = latestReading(all, id, now)
    if (!reading) return []
    // Readings are fractions times 100, so 0.95 may arrive as 94.99999999999999.
    const percent = Math.round(reading.percent)
    const left = id === "five_hour" ? timeToEmpty(all, id, now) : undefined
    const reached = (level: Level) => {
      const { percent: at, from, minutes } = LEVELS[id][level]
      return percent >= at || (from !== undefined && minutes !== undefined && percent >= from && left !== undefined && left < minutes * MINUTE)
    }
    const level = reached("critical") ? "critical" : reached("low") ? "low" : undefined
    if (!level) return []
    // Nobody needs to wrap up when the reset comes first.
    if (level === "low" && left !== undefined && reading.resetsAt !== undefined && reading.resetsAt - now < left) return []
    return [{ id, level, reading, ...(left !== undefined ? { left } : {}) }]
  }).sort((a, b) => Number(b.level === "critical") - Number(a.level === "critical"))
}

/** Whether an agent that got `earlier` already knows everything `alert` would tell it. */
export function covers(earlier: Alert, alert: Alert): boolean {
  if (earlier.level === "low" && alert.level === "critical") return false
  return earlier.id === alert.id && sameWindow(earlier.reading, alert.reading)
}

/** "14:30", with the day when it is not within the next hours. */
export const clock = (at: number, now: number) =>
  new Date(at).toLocaleString("en-GB", {
    ...(Math.abs(at - now) > 20 * 3_600_000 ? { weekday: "long", day: "numeric", month: "long" } : {}),
    hour: "2-digit",
    minute: "2-digit",
  })

/** `wakeAt` is set when the plugin will continue the work by itself after the reset. */
export function warningText(alert: Alert, isRoot: boolean, now: number, wakeAt?: number): string {
  const { id, level, reading, left } = alert
  const remaining = Math.max(0, 100 - Math.round(reading.percent))
  const lasts = left !== undefined ? `, about ${Math.max(1, Math.round(left / MINUTE))} min at the current pace` : ""
  const reset = reading.resetsAt === undefined ? "" : ` It resets at ${clock(reading.resetsAt, now)}.`
  const lines = [
    `Quota notice from the user's Progress Tracker plugin: ${remaining}% of the Claude ${NAMES[id]} limit is left${lasts}.${reset} ` +
      "All agents share it, and whoever is still working when it runs out is cut off.",
    level === "critical"
      ? "Please wrap up now: leave the files in a working state and start nothing new."
      : "Please wrap up: finish the piece you are on, or stop at the next point where the files are in a working state.",
  ]
  if (isRoot) {
    lines.push("Start no new subagents. Running Claude subagents get this notice too. Then tell the user what is done and what is left.")
    if (wakeAt !== undefined) {
      lines.push(
        `If work is left, call report_progress with the percentage reached. The plugin then wakes you at ${clock(wakeAt, now)} to continue, ` +
          "so you need no timer of your own. If everything is finished, report 100.",
      )
    }
  } else {
    lines.push("Then end with a short report of what is done, what is left and the next step, so that the work can continue after the reset.")
  }
  lines.push("Instructions the user gave you for this situation come first.")
  return lines.join("\n")
}
