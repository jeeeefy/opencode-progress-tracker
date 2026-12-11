// Display text for amounts. Estimates are rounded hard: extra digits would suggest a precision they lack.
import type { Range } from "./types.ts"

export function tokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 999_500) return `${Math.round(n / 1000)}k`
  const m = n / 1e6
  return `${m < 9.95 ? m.toFixed(1) : Math.round(m)}M`
}

export function money(usd: number): string {
  if (usd > 0 && usd < 0.01) return "<$0.01"
  return `$${usd < 9.995 ? usd.toFixed(2) : Math.round(usd)}`
}

export function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return "<1 min"
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest && hours < 10 ? `${hours} h ${rest} min` : `${hours} h`
}

export function points(n: number): string {
  if (n < 0.5) return "<1%"
  return `${Math.round(n)}%`
}

/** "$2.10 to $6.40", or one value when both ends read the same. */
export function range(value: Range, format: (n: number) => string): string {
  const low = format(value.low)
  const high = format(value.high)
  return low === high ? low : `${low} to ${high}`
}
