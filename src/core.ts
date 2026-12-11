// Gathers what the estimate needs from OpenCode: the workflow's sessions, the AI's reports and the
// plan-limit readings. One Core runs per server process (see server.ts).
import type { Context } from "@opencode/plugin/promise/plugin"
import { estimate, familyUsage, median } from "./estimate.ts"
import { listPrice, usageOf, worth } from "./prices.ts"
import { forecastQuota, readingsOf, type Sample } from "./quota.ts"
import { addReport, askPrompt, currentRun, firstRun, parseAnswer, type ReportInput } from "./report.ts"
import type { Node, ProgressState, Report, Run, Tokens } from "./types.ts"
import { decide, DELAY, merge, unfinished, wakeText, type Wake } from "./wake.ts"
import { alerts, covers, NAMES, warningText, type Alert } from "./warn.ts"

/** Plugin options in opencode.json. Both are on unless set to false. */
export interface Options {
  /** Tell working agents when the Claude plan is nearly used up. */
  warnings?: boolean
  /** Continue stopped workflows after the limit resets. */
  wakeUp?: boolean
}

interface SessionLike {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: { id: string; providerID: string }
  cost?: number
  tokens?: Tokens
  outcome?: string
  time: { created: number; updated?: number; busy?: number; idle?: number }
}

interface MessageLike {
  id: string
  type?: string
  model?: { id: string; providerID: string }
  tokens?: Tokens
  native?: unknown
  time?: { created?: number; completed?: number }
}

interface EventData {
  sessionID?: string
  assistantMessageID?: string
  tokens?: Tokens
  native?: unknown
  finish?: string
  reason?: string
  error?: { type?: string; retryAfterMs?: number }
}

const CLAUDE = "claude-agent"
const HOUR = 3_600_000
/** A clock check instead of one long timer, because timers stand still while the computer sleeps. */
const WAKE_CHECK = 30_000
/** A workflow's sessions are read at most this often. */
const FRESH = 2_000
const PACE_WINDOW = 20 * 60_000

export function toNode(s: SessionLike): Node {
  const { busy, idle } = s.time
  const running = busy !== undefined && (idle === undefined || idle < busy)
  return {
    id: s.id,
    ...(s.parentID ? { parentID: s.parentID } : {}),
    title: s.title || "Untitled",
    ...(s.agent ? { agent: s.agent } : {}),
    ...(s.model ? { model: s.model.id } : {}),
    running,
    failed: !running && s.outcome !== undefined && s.outcome !== "succeeded",
    created: s.time.created,
    ...(busy !== undefined ? { busyAt: busy } : {}),
    ...(!running && idle !== undefined ? { idleAt: idle } : {}),
    usage: usageOf(s.model, s.cost, s.tokens),
  }
}

export class Core {
  private readonly ctx: Context
  private readonly onChange: (rootID: string) => void
  private readonly abort = new AbortController()
  private readonly parents = new Map<string, string | undefined>()
  private readonly models = new Map<string, { id: string; providerID: string }>()
  private readonly families = new Map<string, { at: number; nodes: Promise<Node[]> }>()
  private readonly pace = new Map<string, { at: number; worth: number }[]>()
  private readonly runs = new Map<string, Run>()
  private readonly asking = new Map<string, Promise<ProgressState>>()
  private readonly samples = new Map<string, Sample>()
  /** The latest usage warning each session got. */
  private readonly warned = new Map<string, Alert>()
  /** Workflows to continue after the reset, by root session. */
  private readonly wakes = new Map<string, Wake>()
  /** Workflows the user stopped by hand; they are left alone until used again. */
  private readonly halted = new Set<string>()
  private readonly options: Options
  private readonly clock: ReturnType<typeof setInterval>
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private typical: number | undefined

  constructor(ctx: Context, onChange: (rootID: string) => void, options: Options = {}) {
    this.ctx = ctx
    this.onChange = onChange
    this.options = options ?? {}
    this.clock = setInterval(() => void this.wakeDue(), WAKE_CHECK)
    this.clock.unref?.()
    void this.loadWakes().catch(() => {})
    void this.follow()
    void this.backfill().catch(() => {})
  }

  stop() {
    this.abort.abort()
    clearInterval(this.clock)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  async isRoot(sessionID: string): Promise<boolean> {
    return (await this.parentOf(sessionID)) === undefined
  }

  async state(sessionID: string): Promise<ProgressState> {
    const rootID = await this.rootOf(sessionID)
    const nodes = await this.family(rootID)
    const run = await this.run(rootID, nodes)
    const now = Date.now()
    const pace = this.paceOf(rootID, nodes, now)
    const forecast = estimate({
      nodes,
      run,
      now,
      ...(this.typical !== undefined ? { typicalFallback: this.typical } : {}),
      ...(pace !== undefined ? { pace } : {}),
    })
    const report = run.reports.at(-1)
    const samples = [...this.samples.values()].sort((a, b) => a.at - b.at)
    const current = alerts(samples, now)
    const wake = this.wakes.get(rootID)
    const sleeping = wake && !nodes.some((n) => n.running) && decide(wake, nodes, run, this.models.get(rootID)?.providerID, now) !== "drop"
    return {
      rootID,
      title: nodes[0]!.title,
      generatedAt: now,
      startedAt: run.startedAt,
      forecast,
      ...(report ? { report: withoutUsage(report) } : {}),
      quota: nodes.some((n) => n.usage.plan > 0)
        ? forecastQuota(samples, forecast.plan, now).map((q) => {
            const level = current.find((a) => a.id === q.id)?.level
            return level ? { ...q, level } : q
          })
        : [],
      ...(sleeping && unfinished(wake, run) ? { wake: { at: wake.resetsAt + DELAY, cutOff: wake.cut !== undefined } } : {}),
      warned: nodes.filter((n) => {
        const earlier = this.warned.get(n.id)
        return earlier && current.some((a) => covers(earlier, { ...a, level: "low" }))
      }).length,
      subagents: nodes
        .slice(1)
        .filter((n) => n.running || n.created >= run.startedAt)
        .map((n) => ({
          id: n.id,
          title: n.title,
          ...(n.model ? { model: n.model } : {}),
          state: n.running ? "running" : n.failed ? "failed" : "done",
          usage: n.usage,
          startedAt: n.busyAt ?? n.created,
          ...(n.idleAt !== undefined ? { endedAt: n.idleAt } : {}),
        })),
    }
  }

  async report(sessionID: string, input: ReportInput, source: Report["source"]): Promise<string> {
    const rootID = await this.rootOf(sessionID)
    const nodes = await this.family(rootID, true)
    const run = addReport(await this.run(rootID, nodes), nodes, input, source, Date.now())
    await this.save(rootID, run)
    this.onChange(rootID)
    return rootID
  }

  /** One transient question to the root session's model; it never enters the session's history. */
  ask(sessionID: string): Promise<ProgressState> {
    return this.rootOf(sessionID).then((rootID) => {
      const pending = this.asking.get(rootID)
      if (pending) return pending
      const answer = this.question(rootID).finally(() => this.asking.delete(rootID))
      this.asking.set(rootID, answer)
      return answer
    })
  }

  private async question(rootID: string): Promise<ProgressState> {
    const nodes = await this.family(rootID, true)
    const result = (await this.ctx.session.generate({
      sessionID: rootID,
      prompt: askPrompt(nodes, Date.now()),
    } as never)) as unknown as { text: string }
    const input = parseAnswer(result.text)
    if (!input) throw new Error("The AI's answer contained no estimate")
    await this.report(rootID, input, "asked")
    return this.state(rootID)
  }

  // --- sessions ---

  private async get(sessionID: string): Promise<SessionLike> {
    const s = (await this.ctx.session.get({ sessionID } as never)) as unknown as SessionLike
    this.remember(s)
    return s
  }

  private remember(s: SessionLike) {
    this.parents.set(s.id, s.parentID)
    if (s.model) this.models.set(s.id, s.model)
  }

  private async parentOf(sessionID: string): Promise<string | undefined> {
    if (!this.parents.has(sessionID)) await this.get(sessionID)
    return this.parents.get(sessionID)
  }

  private async rootOf(sessionID: string): Promise<string> {
    let id = sessionID
    for (let depth = 0; depth < 20; depth++) {
      const parent = await this.parentOf(id)
      if (!parent) return id
      id = parent
    }
    return id
  }

  private family(rootID: string, fresh = false): Promise<Node[]> {
    const known = this.families.get(rootID)
    if (!fresh && known && Date.now() - known.at < FRESH) return known.nodes
    const nodes = this.readFamily(rootID)
    this.families.set(rootID, { at: Date.now(), nodes })
    nodes.catch(() => this.families.delete(rootID))
    return nodes
  }

  private async readFamily(rootID: string): Promise<Node[]> {
    const nodes = [toNode(await this.get(rootID))]
    let level = [rootID]
    for (let depth = 0; depth < 5 && level.length; depth++) {
      const children = (await Promise.all(level.map((id) => this.children(id)))).flat()
      children.sort((a, b) => a.time.created - b.time.created)
      nodes.push(...children.map(toNode))
      level = children.map((c) => c.id)
    }
    return nodes
  }

  private async children(parentID: string): Promise<SessionLike[]> {
    const found: SessionLike[] = []
    let cursor: unknown
    do {
      const page = (await this.ctx.session.list({ parentID, limit: 100, ...(cursor ? { cursor } : {}) } as never)) as unknown as {
        data: SessionLike[]
        cursor?: { next?: unknown }
      }
      found.push(...page.data)
      cursor = page.data.length ? page.cursor?.next : undefined
    } while (cursor && found.length < 1000)
    for (const s of found) this.remember(s)
    return found
  }

  // --- reports ---

  private async run(rootID: string, nodes: readonly Node[]): Promise<Run> {
    let run = this.runs.get(rootID)
    if (!run) {
      run = ((await this.ctx.storage.get(`run:${rootID}`)) as unknown as Run | undefined) ?? firstRun(nodes[0]!)
      this.runs.set(rootID, run)
    }
    const current = currentRun(run, nodes)
    if (current !== run) await this.save(rootID, current)
    return current
  }

  private async save(rootID: string, run: Run) {
    this.runs.set(rootID, run)
    await this.ctx.storage.set(`run:${rootID}`, JSON.parse(JSON.stringify(run)))
  }

  /** Recent spend per millisecond: measured once there is enough history, else from the running subagents. */
  private paceOf(rootID: string, nodes: readonly Node[], now: number): number | undefined {
    const points = (this.pace.get(rootID) ?? []).filter((p) => now - p.at < PACE_WINDOW)
    points.push({ at: now, worth: worth(familyUsage(nodes)) })
    this.pace.set(rootID, points)
    const first = points[0]!
    const last = points.at(-1)!
    if (last.at - first.at > 4 * 60_000 && last.worth > first.worth) return (last.worth - first.worth) / (last.at - first.at)
    const rate = nodes
      .slice(1)
      .filter((n) => n.running && n.idleAt === undefined)
      .reduce((sum, n) => sum + worth(n.usage) / Math.max(60_000, now - n.created), 0)
    return rate > 0 ? rate : undefined
  }

  // --- events and limit readings ---

  private async follow() {
    while (!this.abort.signal.aborted) {
      try {
        for await (const event of this.ctx.event.subscribe({
          types: ["session.created", "session.step.ended", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
          signal: this.abort.signal,
        })) {
          const data = event.data as EventData
          if (!data.sessionID) continue
          if (event.type === "session.step.ended") {
            const model = this.models.get(data.sessionID) ?? (await this.get(data.sessionID).catch(() => undefined))?.model
            this.sample(data.assistantMessageID ?? `${data.sessionID}:${Date.now()}`, Date.now(), model?.id, data.tokens, data.native)
            // Any other finish ends the agent's turn, and an agent that is done needs no warning.
            if (model?.providerID === CLAUDE && data.finish === "tool-calls") void this.warn(data.sessionID)
            this.halted.delete(data.sessionID)
          } else if (event.type !== "session.created") {
            void this.ended(event.type, data.sessionID, data).catch(() => {})
          }
          this.schedule(data.sessionID)
        }
      } catch {
        // The subscription ended; try again below unless the plugin is stopping.
      }
      if (!this.abort.signal.aborted) await new Promise((r) => setTimeout(r, 5000))
    }
  }

  private schedule(sessionID: string) {
    void this.rootOf(sessionID)
      .then((rootID) => {
        if (this.abort.signal.aborted || this.timers.has(rootID)) return
        this.timers.set(
          rootID,
          setTimeout(() => {
            this.timers.delete(rootID)
            this.families.delete(rootID)
            this.onChange(rootID)
          }, FRESH),
        )
      })
      .catch(() => {})
  }

  /**
   * Tells a working agent once per limit and level that the plan is nearly used up. Agents are warned
   * as they finish a step, so this never starts one that is idle.
   */
  private async warn(sessionID: string) {
    if (this.options.warnings === false) return
    const now = Date.now()
    const earlier = this.warned.get(sessionID)
    const alert = alerts(this.samples.values(), now)[0]
    if (!alert || (earlier && covers(earlier, alert))) return
    this.warned.set(sessionID, alert)
    const { resetsAt } = alert.reading
    const wakeAt = resetsAt !== undefined && this.options.wakeUp !== false ? resetsAt + DELAY : undefined
    try {
      await this.ctx.session.synthetic({
        sessionID,
        text: warningText(alert, await this.isRoot(sessionID), now, wakeAt),
        description: `Claude ${NAMES[alert.id]} limit ${Math.round(alert.reading.percent)}% used: agent told to wrap up${alert.level === "critical" ? " now" : ""}`,
        delivery: "steer",
        resume: false,
      } as never)
    } catch {
      // Try again after the agent's next step.
      if (earlier) this.warned.set(sessionID, earlier)
      else this.warned.delete(sessionID)
      return
    }
    if (resetsAt !== undefined) await this.remind(sessionID, resetsAt).catch(() => {})
  }

  // --- continuing after the reset ---

  private async loadWakes() {
    let after: string | undefined
    do {
      const page = (await this.ctx.storage.scan({ prefix: "wake:", ...(after ? { after } : {}) } as never)) as unknown as {
        entries: { key: string; value: Wake }[]
        next?: string
      }
      for (const { value } of page.entries) if (!this.wakes.has(value.rootID)) this.wakes.set(value.rootID, value)
      after = page.next
    } while (after)
  }

  private async remind(sessionID: string, resetsAt: number, cut?: Wake["cut"]) {
    if (this.options.wakeUp === false) return
    const rootID = await this.rootOf(sessionID)
    if (this.halted.has(rootID)) return
    const providerID = this.models.get(rootID)?.providerID
    const next = { rootID, resetsAt, ...(providerID ? { providerID } : {}), ...(cut ? { cut } : {}) }
    await this.setWake(merge(this.wakes.get(rootID), next, Date.now()))
  }

  private async setWake(wake: Wake) {
    this.wakes.set(wake.rootID, wake)
    await this.ctx.storage.set(`wake:${wake.rootID}`, JSON.parse(JSON.stringify(wake)))
  }

  /** Whether there was one to drop. */
  private async dropWake(rootID: string): Promise<boolean> {
    if (!this.wakes.delete(rootID)) return false
    await this.ctx.storage.remove(`wake:${rootID}`)
    return true
  }

  /** For when the user does not want the stopped workflow to continue. */
  async cancelWake(sessionID: string): Promise<ProgressState> {
    const rootID = await this.rootOf(sessionID)
    await this.dropWake(rootID)
    this.onChange(rootID)
    return this.state(rootID)
  }

  /** An agent's turn ended: by the limit, by the user, or normally. */
  private async ended(type: string, sessionID: string, data: EventData) {
    if (type === "session.execution.interrupted") {
      if (data.reason !== "user" || !(await this.isRoot(sessionID))) return
      this.halted.add(sessionID)
      await this.dropWake(sessionID)
      return
    }
    if (type === "session.execution.failed") {
      const wait = data.error?.retryAfterMs
      if (data.error?.type !== "provider.quota" || wait === undefined) return
      // Read again: the model may have been switched since the session was first seen.
      if ((await this.get(sessionID)).model?.providerID !== CLAUDE) return
      const now = Date.now()
      this.halted.delete(sessionID)
      return this.remind(sessionID, now + wait, { sessionID, at: now })
    }
    // The agent that was cut off has finished after all.
    const wake = this.wakes.get(await this.rootOf(sessionID))
    if (wake?.cut?.sessionID !== sessionID) return
    const { cut: _, ...rest } = wake
    await this.setWake(rest)
  }

  async wakeDue(now = Date.now()) {
    for (const wake of [...this.wakes.values()]) {
      if (now < wake.resetsAt + DELAY) continue
      try {
        await this.wake(wake, now)
      } catch {
        // Try again at the next check; `decide` gives up when it gets too late.
      }
    }
  }

  private async wake(wake: Wake, now: number) {
    const { rootID } = wake
    const nodes = await this.family(rootID, true)
    const decision = decide(wake, nodes, await this.run(rootID, nodes), this.models.get(rootID)?.providerID, now)
    if (decision === "wait") return
    // Another limit, or the new window, may be used up already.
    const blocked = alerts(this.samples.values(), now).find((a) => a.level === "critical" && a.reading.resetsAt !== undefined)
    if (decision === "wake" && blocked) return this.setWake({ ...wake, resetsAt: blocked.reading.resetsAt! })
    // Removed first, so that neither a crash nor an overlapping check can wake it twice.
    if (!(await this.dropWake(rootID)) || decision === "drop" || this.abort.signal.aborted) return
    try {
      await this.ctx.session.synthetic({
        sessionID: rootID,
        text: wakeText(wake, nodes, now),
        description: "Claude limit reset: continuing the stopped work",
        resume: true,
      } as never)
    } catch (error) {
      await this.setWake(wake)
      throw error
    }
    this.onChange(rootID)
  }

  private sample(id: string, at: number, model: string | undefined, tokens: Tokens | undefined, native: unknown) {
    const readings = readingsOf(native)
    if (!readings || !model || !tokens) return
    this.samples.set(id, { at, worth: listPrice(model, tokens), ...readings })
    if (this.samples.size <= 5000) return
    for (const [key, s] of this.samples) if (Date.now() - s.at > 24 * HOUR) this.samples.delete(key)
  }

  /** Learns the typical subagent size and the plan's burn rate from recent sessions. */
  private async backfill() {
    const page = (await this.ctx.session.list({ limit: 200, order: "desc" } as never)) as unknown as { data: SessionLike[] }
    const nodes = page.data.map(toNode)
    this.typical = median(nodes.filter((n) => n.parentID && !n.running && !n.failed && worth(n.usage) > 0).map((n) => worth(n.usage)))

    const recent = page.data
      .filter((s) => s.model?.providerID === CLAUDE && Date.now() - (s.time.updated ?? s.time.created) < 12 * HOUR)
      .slice(0, 40)
    for (const s of recent) {
      if (this.abort.signal.aborted) return
      const messages = (await this.ctx.session.context({ sessionID: s.id } as never).catch(() => [])) as unknown as MessageLike[]
      for (const m of messages) {
        if (!this.samples.has(m.id)) {
          this.sample(m.id, m.time?.completed ?? m.time?.created ?? s.time.created, m.model?.id ?? s.model?.id, m.tokens, m.native)
        }
      }
    }
  }
}

function withoutUsage({ usage: _, ...report }: Report): Omit<Report, "usage"> {
  return report
}
