// Claude list prices, used to value work that a Claude plan covers (OpenCode reports cost 0 for it).
// USD per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing (2026-12-10).
// Cache writes use the 5-minute rate.
import type { Tokens, Usage } from "./types.ts"

interface Price {
  input: number
  write: number
  read: number
  output: number
}

const price = (input: number, write: number, read: number, output: number): Price => ({ input, write, read, output })

/** First match wins, so specific versions come before the family's alias. */
const PRICES: readonly (readonly [RegExp, Price])[] = [
  [/fable-5-1/, price(10, 12.5, 0.25, 50)],
  [/fable-5(?!-\d(?!\d))/, price(10, 12.5, 1, 50)],
  [/fable/, price(8, 10, 0.2, 40)],
  [/opus-(5(?!-\d(?!\d))|4)/, price(5, 6.25, 0.5, 25)],
  [/opus/, price(4, 5, 0.2, 20)],
  [/sonnet-4/, price(3, 3.75, 0.3, 15)],
  [/sonnet-5(?!-\d(?!\d))/, price(2, 2.5, 0.2, 10)],
  [/sonnet/, price(2, 2.5, 0.1, 10)],
  [/haiku-4/, price(1, 1.25, 0.1, 5)],
  [/haiku/, price(0.1, 0.125, 0.01, 0.5)],
]

/** About what a small open model costs; free work only needs to count in proportion. */
const NOMINAL = price(0.3, 0.3, 0.03, 1.2)

const PLAN_PROVIDER = "claude-agent"

export function totalTokens(t: Tokens): number {
  return t.input + t.output + t.reasoning + t.cache.read + t.cache.write
}

/** List price of `tokens`; 0 for a model without a known Claude price. */
function value(tokens: Tokens, p: Price): number {
  return (
    (tokens.input * p.input +
      tokens.cache.write * p.write +
      tokens.cache.read * p.read +
      (tokens.output + tokens.reasoning) * p.output) /
    1e6
  )
}

export function listPrice(modelID: string, tokens: Tokens): number {
  const p = PRICES.find(([pattern]) => pattern.test(modelID))?.[1]
  return p ? value(tokens, p) : 0
}

export function usageOf(
  model: { providerID: string; id: string } | undefined,
  cost: number | undefined,
  tokens: Tokens | undefined,
): Usage {
  if (!tokens) return { tokens: 0, billed: cost ?? 0, plan: 0 }
  const plan = !cost && model?.providerID === PLAN_PROVIDER ? listPrice(model.id, tokens) : 0
  return {
    tokens: totalTokens(tokens),
    billed: cost ?? 0,
    plan,
    ...(cost || plan ? {} : { free: value(tokens, NOMINAL) }),
  }
}

export const zero: Usage = { tokens: 0, billed: 0, plan: 0 }

const combine = (a: Usage, b: Usage, f: (x: number, y: number) => number): Usage => ({
  tokens: f(a.tokens, b.tokens),
  billed: f(a.billed, b.billed),
  plan: f(a.plan, b.plan),
  ...(a.free || b.free ? { free: f(a.free ?? 0, b.free ?? 0) } : {}),
})

export function add(a: Usage, b: Usage): Usage {
  return combine(a, b, (x, y) => x + y)
}

/** `a - b`, never below zero. */
export function minus(a: Usage, b: Usage): Usage {
  return combine(a, b, (x, y) => Math.max(0, x - y))
}

/** The one number effort is measured in: what the work is worth in USD. */
export const worth = (u: Usage): number => u.billed + u.plan + (u.free ?? 0)
