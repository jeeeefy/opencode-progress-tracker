import assert from "node:assert/strict"
import { test } from "node:test"
import { Core, toNode } from "../src/core.ts"
import { estimate } from "../src/estimate.ts"
import { listPrice, usageOf } from "../src/prices.ts"
import { burnRate, forecastQuota, readingsOf, type Sample } from "../src/quota.ts"
import { addReport, currentRun, firstRun, parseAnswer, parseReport } from "../src/report.ts"
import type { Node, Run } from "../src/types.ts"
import { decide, DELAY, merge, unfinished, wakeText, type Wake } from "../src/wake.ts"
import { alerts, warningText } from "../src/warn.ts"

const node = (id: string, plan: number, over: Partial<Node> = {}): Node => ({
  id,
  title: id,
  running: false,
  failed: false,
  created: 100,
  usage: { tokens: plan * 1000, billed: 0, plan },
  ...over,
})
const root = (plan: number, over: Partial<Node> = {}) => node("root", plan, { created: 0, running: true, busyAt: 0, ...over })
const reported = (nodes: Node[], percent: number, remainingSubagents?: number): Run =>
  addReport(firstRun(nodes[0]!), nodes, { percent, ...(remainingSubagents === undefined ? {} : { remainingSubagents }) }, "tool", 1000)
const near = (actual: number | undefined, expected: number, tolerance = 0.01) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) <= tolerance, `${actual} is not ${expected}`)

test("prices tell model versions apart", () => {
  const output = (id: string) => listPrice(id, { input: 0, output: 1e6, reasoning: 0, cache: { read: 0, write: 0 } })
  const expected: Record<string, number> = {
    fable: 40, "claude-fable-5-2": 40, "claude-fable-5-1": 50, "claude-fable-5": 50,
    opus: 20, "claude-opus-5-5": 20, "claude-opus-5": 25, "claude-opus-4-8": 25,
    sonnet: 10, "claude-sonnet-5": 10, "claude-sonnet-4-6": 15,
    haiku: 0.5, "claude-haiku-4-5-20251001": 5, "some-other-model": 0,
  }
  for (const [id, usd] of Object.entries(expected)) near(output(id), usd)
})

test("plan work is valued, paid work keeps its real cost", () => {
  const tokens = { input: 0, output: 1e6, reasoning: 0, cache: { read: 0, write: 0 } }
  assert.deepEqual(usageOf({ providerID: "claude-agent", id: "opus" }, 0, tokens), { tokens: 1e6, billed: 0, plan: 20 })
  assert.deepEqual(usageOf({ providerID: "deepseek", id: "deepseek-v4-pro" }, 1.5, tokens), { tokens: 1e6, billed: 1.5, plan: 0 })
})

test("a session runs from busy until a later idle", () => {
  assert.equal(toNode({ id: "a", time: { created: 1, busy: 5, idle: 3 }, outcome: "failed" }).running, true)
  assert.equal(toNode({ id: "a", time: { created: 1, busy: 5, idle: 9 } }).running, false)
  assert.equal(toNode({ id: "a", time: { created: 1 } }).running, false)
})

test("the AI's percentage sets the bar and the remaining cost", () => {
  const nodes = [root(2)]
  const f = estimate({ nodes, run: reported(nodes, 40) })
  assert.equal(f.basis, "ai")
  near(f.percent, 40)
  near(f.plan?.mid, 3)
  assert.ok(f.plan!.low < 3 && f.plan!.high > 3)
  near(f.billed?.mid, 0)
  near(f.tokens?.mid, 3000)
})

test("spending moves the bar forward between reports, never to 100", () => {
  const run = reported([root(2)], 40)
  let previous = 40
  for (const spent of [2.5, 4, 8, 100]) {
    const f = estimate({ nodes: [root(spent)], run })
    assert.ok(f.percent! > previous && f.percent! <= 99)
    assert.ok(f.plan!.mid >= 0)
    previous = f.percent!
  }
})

test("running subagents are measured against finished ones", () => {
  const nodes = [root(1), node("a", 2), node("b", 2), node("c", 2), node("d", 0.5, { running: true })]
  const f = estimate({ nodes, run: firstRun(nodes[0]!) })
  assert.equal(f.basis, "subagents")
  // 1.5 left for d, plus the orchestrator's share of 1 / 6.5.
  near(f.plan?.mid, 1.5 * (1 + 1 / 6.5))
})

test("planned subagents count until they start", () => {
  const nodes = [root(1), node("a", 2)]
  const run = reported(nodes, 30, 2)
  const before = estimate({ nodes, run })
  assert.equal(before.basis, "ai+subagents")
  const started = [...nodes, node("b", 2, { created: 60_000 }), node("c", 2, { created: 60_000 })]
  assert.equal(estimate({ nodes: started, run }).basis, "ai")
})

test("without a report or subagents there is no made-up estimate", () => {
  const f = estimate({ nodes: [root(1)], run: firstRun(root(1)) })
  assert.equal(f.basis, "none")
  assert.equal(f.percent, undefined)
  assert.equal(f.plan, undefined)
})

test("idle orchestrator with running subagents is not finished", () => {
  const nodes = [root(1, { running: false }), node("a", 1, { running: true })]
  const run = reported(nodes, 100)
  assert.equal(estimate({ nodes, run }).status, "running")
  const ended = [root(1, { running: false }), node("a", 1)]
  assert.deepEqual([estimate({ nodes: ended, run }).status, estimate({ nodes: ended, run }).percent], ["done", 100])
})

test("a new request after a finished one starts from zero", () => {
  const run = reported([root(5)], 100)
  const same = currentRun(run, [root(5, { busyAt: 500 })])
  assert.equal(same, run)
  const next = currentRun(run, [root(6, { busyAt: 5000 })])
  assert.equal(next.reports.length, 0)
  near(estimate({ nodes: [root(6, { busyAt: 5000 })], run: next }).used.plan, 1)
})

test("reports survive odd model output", () => {
  assert.equal(parseAnswer('Sure:\n```json\n{"percent": 62, "phase": "Fixing", "remaining_subagents": 2}\n```')?.percent, 62)
  assert.equal(parseAnswer("no idea"), undefined)
  assert.equal(parseReport({ phase: "x" }), undefined)
  assert.equal(parseReport({ percent: null }), undefined)
  assert.equal(parseReport({ percent: 140 })?.percent, 100)
})

test("burn rate covers each limit window separately", () => {
  const s = (at: number, worth: number, percent: number, resetsAt: number): Sample => ({ at, worth, five_hour: { percent, resetsAt } })
  const samples = [s(1, 1, 80, 1e9), s(2, 2, 90, 1e9), s(3, 1, 2, 2e9), s(4, 2, 12, 2e9)]
  const rate = burnRate(samples, "five_hour")!
  near(rate.mid, 20 / 4)
  near(rate.low, 18 / 4)
  near(rate.high, 22 / 4)
  const [quota] = forecastQuota(samples, { low: 1, mid: 2, high: 4 }, 1e8)
  near(quota?.extra?.mid, 10)
  assert.equal(quota?.percent, 12)
  assert.equal(forecastQuota(samples, undefined, 3e9)[0]?.percent, 0)
})

test("limit readings come from Claude's answer", () => {
  const native = { rateLimit: { unifiedWindows: { five_hour: { utilization: 0.36, resetsAt: 10, status: "allowed" } } } }
  assert.deepEqual(readingsOf(native), { five_hour: { percent: 36, resetsAt: 10_000 } })
  assert.equal(readingsOf(undefined), undefined)
})

test("free models get an estimate but no money", () => {
  const tokens = { input: 1e6, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  const usage = usageOf({ providerID: "opencode", id: "big-pickle" }, 0, tokens)
  assert.equal(usage.billed + usage.plan, 0)
  const nodes = [root(0, { usage }), node("a", 0, { usage, running: true })]
  const forecast = estimate({ nodes, run: firstRun(nodes[0]!), typicalFallback: 1 })
  assert.ok(forecast.percent! > 0 && forecast.tokens!.mid > 0)
  assert.equal(forecast.billed!.high + forecast.plan!.high, 0)
})

test("a report made before any spend does not pull the bar back", () => {
  const start = root(0)
  const run = addReport(firstRun(start), [start], { percent: 5, remainingSubagents: 1 }, "tool", 1000)
  const started = [1, 2, 3].map((i) => node(`c${i}`, 1, { running: false, created: 2000 }))
  // The three started with the report are not the planned one, so one typical subagent is still to come.
  const forecast = estimate({ nodes: [root(0.3), ...started], run })
  assert.ok(forecast.percent! > 50, String(forecast.percent))
  const last = node("c4", 1, { running: false, created: 60_000 })
  assert.equal(estimate({ nodes: [root(0.3), ...started, last], run }).percent, undefined)
})

test("time left is never shorter than the slowest running subagent needs", () => {
  const done = [1, 2, 3].map((i) => node(`d${i}`, 4, { created: 0 }))
  // $1 in 10 minutes and about $3 to go: 30 minutes, however fast the others are.
  const nodes = [root(1), ...done, node("slow", 1, { created: 0, running: true })]
  const f = estimate({ nodes, run: firstRun(nodes[0]!), pace: 1 / 1000, now: 600_000 })
  assert.equal(Math.round(f.time!.mid / 60_000), 30)
})

test("long-running subagents raise the typical size", () => {
  const done = [1, 2, 3].map((i) => node(`d${i}`, 2))
  const left = (big: number) => {
    const nodes = [root(1), ...done, ...[1, 2, 3, 4].map((i) => node(`r${i}`, big, { running: true })), node("new", 1, { running: true })]
    return estimate({ nodes, run: firstRun(nodes[0]!) }).plan!.mid / (1 + 1 / (6 + 4 * big + 1))
  }
  assert.ok(left(6) > left(2) + 3)
})

const reading = (percent: number, over: Partial<Sample> = {}): Sample => ({ at: 1000, worth: 1, five_hour: { percent, resetsAt: 5e6 }, ...over })
const week = (percent: number) => ({ five_hour: undefined, seven_day: { percent, resetsAt: 9e6 } }) as unknown as Partial<Sample>

test("limits raise an alert only when nearly used up and not yet reset", () => {
  const level = (s: Sample, now = 2000) => alerts([s], now)[0]?.level
  assert.equal(level(reading(84)), undefined)
  assert.equal(level(reading(85)), "low")
  assert.equal(level(reading(0.95 * 100)), "critical")
  assert.equal(level(reading(99), 6e6), undefined)
  assert.equal(level(reading(0, week(94))), undefined)
  assert.equal(level(reading(0, week(98))), "critical")
  // The newest reading counts, whatever the order.
  assert.deepEqual(alerts([reading(2, { at: 3000, five_hour: { percent: 2, resetsAt: 8e6 } }), reading(99)], 4000), [])
})

test("the warning tells the main agent and subagents different things", () => {
  const [critical] = alerts([reading(96)], 2000)
  assert.match(warningText(critical!, true, 2000), /4% of the Claude 5-hour limit is left[\s\S]*wrap up now[\s\S]*no new subagents/)
  assert.doesNotMatch(warningText(critical!, false, 2000), /subagents/)
  assert.match(warningText(critical!, true, 2000, 6e6), /wakes you at/)
  assert.match(warningText(alerts([reading(86)], 2000)[0]!, false, 2000), /14% .*[\s\S]*Please wrap up: finish/)
})

test("each working Claude agent is warned once per level, idle and other agents never", async () => {
  const sent: { sessionID: string; text: string; resume: boolean }[] = []
  let push: (event: unknown) => void = () => {}
  let refuse = false
  const sessions: Record<string, unknown> = {
    root: { id: "root", model: { id: "opus", providerID: "claude-agent" }, time: { created: 1 } },
    child: { id: "child", parentID: "root", model: { id: "opus", providerID: "claude-agent" }, time: { created: 1 } },
    other: { id: "other", model: { id: "deepseek", providerID: "deepseek" }, time: { created: 1 } },
  }
  const ctx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID],
      list: async () => ({ data: [] }),
      synthetic: async (input: never) => {
        if (refuse) throw new Error("refused")
        sent.push(input)
      },
    },
    event: {
      async *subscribe() {
        while (true) yield await new Promise((resolve) => (push = resolve))
      },
    },
  }
  const core = new Core(ctx as never, () => {})
  const settle = () => new Promise((r) => setTimeout(r, 5))
  let n = 0
  const step = async (sessionID: string, utilization: number, finish = "tool-calls") => {
    await settle()
    const native = { rateLimit: { unifiedWindows: { five_hour: { utilization, resetsAt: Date.now() / 1000 + 3600 } } } }
    const tokens = { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    push({ type: "session.step.ended", data: { sessionID, assistantMessageID: `m${n++}`, finish, tokens, ...(sessionID === "other" ? {} : { native }) } })
    await settle()
  }
  const count = () => sent.splice(0).map((s) => s.sessionID)

  await step("root", 0.5)
  assert.deepEqual(count(), [])
  refuse = true
  await step("child", 0.86)
  refuse = false
  await step("child", 0.86)
  await step("child", 0.87)
  assert.deepEqual(count(), ["child"])
  await step("root", 0.88, "stop")
  await step("other", 0.88)
  assert.deepEqual(count(), [])
  await step("root", 0.96)
  await step("child", 0.96)
  await step("child", 0.97)
  assert.ok(sent.every((s) => s.resume === false))
  assert.deepEqual(count(), ["root", "child"])
  core.stop()
})

test("fast work is told earlier, and not at all when the reset comes first", () => {
  const MIN = 60_000
  const resetsAt = 1000 * MIN
  // 2 points a minute: at 78% about 11 minutes are left.
  const climb = (to: number) => [10, 5, 0].map((ago) => reading(to - ago * 2, { at: (600 - ago) * MIN, five_hour: { percent: to - ago * 2, resetsAt } }))
  const [fast] = alerts(climb(78), 600 * MIN)
  assert.equal(fast?.level, "low")
  assert.match(warningText(fast!, false, 600 * MIN), /22% .* about 11 min at the current pace/)
  assert.equal(alerts(climb(60), 600 * MIN).length, 0)
  assert.equal(alerts(climb(91), 600 * MIN)[0]?.level, "critical")
  const soon = climb(86).map((s) => ({ ...s, five_hour: { percent: s.five_hour!.percent, resetsAt: 602 * MIN } }))
  assert.equal(alerts(soon, 600 * MIN).length, 0)
})

test("only unfinished work that nobody resumed is woken, after the reset", () => {
  const resetsAt = 1e9
  const due = resetsAt + DELAY
  const wake: Wake = { rootID: "root", resetsAt, providerID: "claude-agent" }
  const cut: Wake = { ...wake, cut: { sessionID: "root", at: resetsAt - 1e6 } }
  const idle = [root(5, { running: false, busyAt: 1, idleAt: resetsAt - 1e6 })]
  const at = (percent: number) => addReport(firstRun(idle[0]!), idle, { percent }, "tool", resetsAt - 2e6)
  const none = firstRun(idle[0]!)
  const call = (w: Wake, run: Run, nodes = idle, now = due, provider = "claude-agent") => decide(w, nodes, run, provider, now)

  assert.equal(call(wake, at(60)), "wake")
  assert.equal(call(wake, at(60), idle, due - 1), "wait")
  assert.equal(call(wake, at(100)), "drop")
  // An ordinary chat that got the notice and finished stays asleep; one that was cut off does not.
  assert.equal(call(wake, none), "drop")
  assert.equal(call(cut, none), "wake")
  assert.equal(call(cut, at(60), [root(5, { running: false, busyAt: resetsAt + 1, idleAt: resetsAt + 2 })]), "drop")
  assert.equal(call(cut, at(60), [root(5, { running: false, busyAt: 1, idleAt: resetsAt + 2 })]), "drop")
  assert.equal(call(cut, at(60), [...idle, node("a", 1, { running: true })]), "wait")
  assert.equal(call(cut, at(60), idle, due, "deepseek"), "drop")
  assert.equal(call(cut, at(60), idle, due + 13 * 3_600_000), "drop")

  assert.equal(unfinished(cut, at(100)), true)
  assert.equal(merge(cut, { ...wake, resetsAt: 2e9 }, 1), cut)
  assert.equal(merge(wake, { ...wake, resetsAt: 2e9 }, 1).resetsAt, resetsAt)
  assert.equal(merge(wake, { ...wake, resetsAt: 2e9 }, resetsAt).resetsAt, 2e9)
  assert.match(wakeText(cut, [...idle, node("a", 1, { running: false, failed: true, idleAt: resetsAt - 1000 })], due), /Subagents that ended[\s\S]*\(a\)/)
})

test("a cut-off workflow is stored, survives a restart and is woken exactly once", async () => {
  const store = new Map<string, unknown>()
  const sent: { sessionID: string; resume: boolean; text: string }[] = []
  const t0 = Date.now()
  const claude = { id: "opus", providerID: "claude-agent" }
  const sessions: Record<string, object> = {
    root: { id: "root", model: claude, outcome: "failed", time: { created: t0 - 9000, busy: t0 - 8000, idle: t0 } },
    child: { id: "child", parentID: "root", model: claude, outcome: "failed", time: { created: t0 - 9000, busy: t0 - 8000, idle: t0 } },
  }
  let push: (event: unknown) => void = () => {}
  let refuse = false
  const ctx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => sessions[sessionID],
      list: async ({ parentID }: { parentID?: string }) => ({ data: parentID === "root" ? [sessions.child] : [] }),
      synthetic: async (input: never) => {
        if (refuse) throw new Error("refused")
        sent.push(input)
      },
    },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
      }),
    },
    event: {
      async *subscribe() {
        while (true) yield await new Promise((resolve) => (push = resolve))
      },
    },
  }
  const settle = () => new Promise((r) => setTimeout(r, 5))
  const fail = async (sessionID: string) => {
    push({ type: "session.execution.failed", data: { sessionID, error: { type: "provider.quota", retryAfterMs: 3_600_000 } } })
    await settle()
  }
  const due = t0 + 3_600_000 + DELAY + 1000

  const first = new Core(ctx as never, () => {})
  await settle()
  await fail("child")
  assert.equal((await first.state("child")).wake?.cutOff, true)
  first.stop()

  const second = new Core(ctx as never, () => {})
  await settle()
  await second.wakeDue(due - DELAY)
  assert.equal(sent.length, 0)
  refuse = true
  await second.wakeDue(due)
  refuse = false
  await Promise.all([second.wakeDue(due), second.wakeDue(due)])
  await second.wakeDue(due)
  assert.deepEqual(sent.map((s) => [s.sessionID, s.resume]), [["root", true]])
  assert.equal([...store.keys()].some((k) => k.startsWith("wake:")), false)

  // The user's own stop, and the button, both call it off.
  await fail("root")
  push({ type: "session.execution.interrupted", data: { sessionID: "root", reason: "user" } })
  await settle()
  assert.equal((await second.state("root")).wake, undefined)
  await fail("root")
  assert.ok((await second.state("root")).wake)
  assert.equal((await second.cancelWake("root")).wake, undefined)
  await second.wakeDue(due + 1000)
  assert.equal(sent.length, 1)
  second.stop()

  const off = new Core(ctx as never, () => {}, { wakeUp: false })
  await settle()
  await fail("root")
  assert.equal((await off.state("root")).wake, undefined)
  off.stop()
})
