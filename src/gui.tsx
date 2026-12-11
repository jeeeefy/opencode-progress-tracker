// Desktop GUI part: a progress bar in the session header and a side panel with the full forecast.
import {
  Command,
  createKeyed,
  createLatest,
  MenuItem,
  Panel,
  Plugin,
  Slot,
  Style,
  usePlugin,
  type MountedSession,
  type PanelTab,
} from "@opencode/plugin/gui"
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { duration, money, points, range, tokens } from "./format.ts"
import css from "./gui.css?inline"
import { ProgressRpc } from "./rpc.ts"
import { clock } from "./warn.ts"
import type { Forecast, ProgressState, QuotaForecast, SubagentRow } from "./types.ts"

/** Fallback for a missed `changed` event, and what keeps "3 min ago" and durations current. */
const POLL = 15_000

/** The workflow's state, or undefined until it is known. `session` undefined pauses it. */
function createProgress(session: () => MountedSession | undefined) {
  const [tick, setTick] = createSignal(0)
  const [answered, setAnswered] = createSignal<{ id: string; state: ProgressState }>()
  const source = createMemo(() => {
    const s = session()
    return s ? { session: s, id: s.id, tick: tick() } : undefined
  })
  const result = createLatest(source, async (value, signal) => {
    const state = await value.session.server.client.rpc(ProgressRpc).state({ sessionID: value.id }, { signal })
    return { id: value.id, state: state as unknown as ProgressState }
  })
  // A reply for another session must never show while this session's first reply is on its way.
  const state = createMemo(() => {
    const id = session()?.id
    const known = [result.latest, answered()].filter((r) => r !== undefined && r.id === id).map((r) => r!.state)
    return known.sort((a, b) => b.generatedAt - a.generatedAt)[0]
  })

  createKeyed(
    session,
    (s) => {
      const refresh = () => setTick((n) => n + 1)
      const timer = setInterval(refresh, POLL)
      const off = s.server.client.rpc(ProgressRpc).events.on("changed", (event) => {
        const root = (event.data as { rootID: string }).rootID
        if (!state() || state()!.rootID === root) refresh()
      })
      onCleanup(() => {
        clearInterval(timer)
        off()
      })
    },
    { equals: (a, b) => a.id === b.id && a.server.id === b.server.id },
  )

  return {
    state,
    error: () => (state() ? undefined : result.error),
    async ask(s: MountedSession) {
      const id = s.id
      const next = await s.server.client.rpc(ProgressRpc).ask({ sessionID: id })
      setAnswered({ id, state: next as unknown as ProgressState })
    },
    async cancelWake(s: MountedSession) {
      const id = s.id
      const next = await s.server.client.rpc(ProgressRpc).cancelWake({ sessionID: id })
      setAnswered({ id, state: next as unknown as ProgressState })
    },
  }
}

const tone = (f: Forecast) => (f.status === "done" ? "done" : f.status === "waiting" ? "paused" : "running")

function Bar(props: { forecast: Forecast; warning?: boolean }) {
  const percent = () => props.forecast.percent
  return (
    <div
      class="ptk-track"
      data-tone={props.warning ? "warning" : tone(props.forecast)}
      data-unknown={percent() === undefined && props.forecast.status === "running" ? "" : undefined}
      role="progressbar"
      aria-label="Estimated progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent() === undefined ? undefined : Math.round(percent()!)}
    >
      <div class="ptk-fill" style={percent() === undefined ? {} : { width: `${percent()}%` }} />
    </div>
  )
}

/** "About $3.10 and 4.2M tokens left" */
function leftText(f: Forecast): string {
  if (f.status === "done") return "Workflow finished"
  if (!f.tokens) return "No estimate yet"
  const cost = (f.billed?.mid ?? 0) + (f.plan?.mid ?? 0)
  const amount = `${tokens(f.tokens.mid)} tokens left`
  return cost > 0 ? `About ${money(cost)} and ${amount}` : `About ${amount}`
}

/** Without a report the figure covers only the agents started so far, so it must not read as the whole job. */
const partial = (s: ProgressState) => !s.report && s.forecast.percent !== undefined

/** A limit that is nearly used up while agents are still working. */
const urgent = (s: ProgressState) => s.forecast.status === "running" && s.quota.find((q) => q.level)

function Chip(props: { session: MountedSession; active: boolean; compact: boolean }) {
  const ctx = usePlugin()
  const progress = createProgress(() => (props.active ? props.session : undefined))
  // Ordinary one-agent chats have nothing to track.
  const shown = createMemo(() => {
    const s = progress.state()
    if (s?.wake) return s
    if (!s || (s.subagents.length === 0 && !s.report)) return undefined
    return s.forecast.status === "waiting" && s.forecast.percent === undefined ? undefined : s
  })
  const label = (s: ProgressState) => {
    const f = s.forecast
    if (s.wake) return props.compact ? clock(s.wake.at, s.generatedAt) : `Resumes ${clock(s.wake.at, s.generatedAt)}`
    if (f.status === "done") return "Done"
    if (f.percent === undefined) return props.compact ? "…" : "Working"
    const percent = `${partial(s) ? "~" : ""}${Math.round(f.percent)}%`
    return f.status === "waiting" && !props.compact ? `Idle at ${percent}` : percent
  }
  const hint = (s: ProgressState) => {
    if (s.wake) return `Stopped by the Claude limit. Continues by itself at ${clock(s.wake.at, s.generatedAt)}`
    const left = partial(s) ? `${leftText(s.forecast)} in the subagents started so far` : leftText(s.forecast)
    const limit = urgent(s)
    return limit ? `${limit.label} ${points(limit.percent)} used. ${left}` : left
  }
  return (
    <Show when={shown()}>
      {(s) => (
        <ctx.ui.Tooltip value={hint(s())}>
          <button
            type="button"
            class="ptk-chip"
            aria-label={`Workflow progress: ${label(s())}. ${hint(s())}`}
            onClick={() => ctx.layout.toggle(`${ctx.id}:main`, props.session)}
          >
            <Show when={!props.compact}>
              <Bar forecast={s().forecast} warning={!!urgent(s())} />
            </Show>
            <span>{label(s())}</span>
          </button>
        </ctx.ui.Tooltip>
      )}
    </Show>
  )
}

function ago(at: number, now: number): string {
  return now - at < 60_000 ? "just now" : `${duration(now - at)} ago`
}

function basisText(s: ProgressState): string {
  if (s.report) {
    const when = ago(s.report.at, s.generatedAt)
    return s.report.source === "asked" ? `The AI's answer, ${when}` : `Reported by the AI, ${when}`
  }
  if (s.forecast.basis === "subagents") {
    return "Rough guess that covers only the subagents started so far, not work the AI still plans. Ask the AI for a figure for the whole job."
  }
  return "No estimate yet. Ask the AI for one."
}

function Summary(props: { state: ProgressState }) {
  const f = () => props.state.forecast
  const heading = () => {
    const percent = f().percent
    if (f().status === "done") return "Done"
    return percent === undefined ? "No estimate" : `${partial(props.state) ? "~" : ""}${Math.round(percent)}%`
  }
  const side = () => {
    if (f().status === "done") return undefined
    if (f().status === "waiting") return "Nothing running"
    const time = f().time
    return time ? `${range(time, duration)} left` : "Running"
  }
  return (
    <section>
      <div class="ptk-head">
        <span class="ptk-percent">{heading()}</span>
        <span class="ptk-muted">{side()}</span>
      </div>
      <Bar forecast={f()} />
      <Show when={props.state.report?.phase}>{(phase) => <p>{phase()}</p>}</Show>
      <Show when={f().status !== "done" && props.state.report?.remaining}>
        {(remaining) => <p class="ptk-muted">Still to do: {remaining()}</p>}
      </Show>
      <Show when={f().status === "waiting" && f().percent !== undefined && !props.state.wake}>
        <p>The AI has stopped. It may be waiting for you, or finished without reporting it.</p>
      </Show>
      <p class="ptk-muted">{basisText(props.state)}</p>
    </section>
  )
}

function Amounts(props: { forecast: Forecast }) {
  const f = () => props.forecast
  const left = (value: Forecast["tokens"], format: (n: number) => string) =>
    f().status === "done" ? "None" : value ? range(value, format) : "Unknown"
  return (
    <section>
      <table class="ptk-table">
        <thead>
          <tr>
            <th scope="col">Usage</th>
            <th scope="col">So far</th>
            <th scope="col">Still to come</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Tokens</th>
            <td>{tokens(f().used.tokens)}</td>
            <td>{left(f().tokens, tokens)}</td>
          </tr>
          <tr>
            <th scope="row">Billed to you</th>
            <td>{money(f().used.billed)}</td>
            <td>{f().used.billed > 0 ? left(f().billed, money) : money(0)}</td>
          </tr>
          <Show when={f().used.plan > 0}>
            <tr>
              <th scope="row">Covered by Claude plan</th>
              <td>{money(f().used.plan)}</td>
              <td>{left(f().plan, money)}</td>
            </tr>
          </Show>
        </tbody>
      </table>
      <Show when={f().used.plan > 0}>
        <p class="ptk-muted">The plan amount is what the same work costs at API prices. You are not charged for it.</p>
      </Show>
    </section>
  )
}

function Limit(props: { quota: QuotaForecast; now: number; done: boolean }) {
  const q = () => props.quota
  const over = () => !props.done && q().percent + (q().extra?.high ?? 0) >= 100
  const reset = () => {
    const at = q().resetsAt
    return at && at > props.now ? `resets in ${duration(at - props.now)}` : undefined
  }
  const extra = () => {
    if (props.done) return undefined
    const e = q().extra
    if (!e) return "Expected use not known yet"
    return e.high < 0.5 ? "This workflow needs less than 1% more" : `This workflow needs about ${range(e, points)} more`
  }
  return (
    <div>
      <div class="ptk-head">
        <span>{q().label}</span>
        <span>{points(q().percent)} used</span>
      </div>
      <div class="ptk-track" data-tone={over() ? "warning" : "running"}>
        <div class="ptk-fill" style={{ width: `${Math.min(100, q().percent)}%` }} />
        <div
          class="ptk-extra"
          style={{
            left: `${Math.min(100, q().percent)}%`,
            width: `${Math.min(100 - Math.min(100, q().percent), props.done ? 0 : (q().extra?.mid ?? 0))}%`,
          }}
        />
      </div>
      <p class="ptk-muted">{[extra(), reset()].filter(Boolean).join(", ")}</p>
      <Show when={over() && !q().level && q().percent < 99.5}>
        <p class="ptk-warning">This limit may run out before the workflow finishes.</p>
      </Show>
    </div>
  )
}

function Agent(props: { row: SubagentRow; now: number }) {
  const ctx = usePlugin()
  const spent = () => props.row.usage.billed + props.row.usage.plan
  const took = () => {
    const start = props.row.startedAt
    return start === undefined ? "" : duration((props.row.endedAt ?? props.now) - start)
  }
  return (
    <li>
      <span class="ptk-agent-icon">
        <Show
          when={props.row.state !== "running"}
          fallback={<ctx.ui.Loader />}
        >
          <ctx.ui.Icon name={props.row.state === "failed" ? "circle-x" : "circle-check"} size="small" />
        </Show>
      </span>
      <span class="ptk-agent-title" title={props.row.title}>
        {props.row.title}
      </span>
      <Show when={props.row.state === "failed"}>
        <span class="ptk-danger">Failed</span>
      </Show>
      <span class="ptk-muted">{took()}</span>
      <span>{money(spent())}</span>
    </li>
  )
}

function Details(props: { session: MountedSession }) {
  const ctx = usePlugin()
  const progress = createProgress(() => props.session)
  const [asking, setAsking] = createSignal<string>()
  const [failed, setFailed] = createSignal<{ id: string; text: string }>()

  const ask = async () => {
    const session = props.session
    setAsking(session.id)
    setFailed(undefined)
    try {
      await progress.ask(session)
    } catch (error) {
      setFailed({ id: session.id, text: error instanceof Error ? error.message : String(error) })
    } finally {
      setAsking(undefined)
    }
  }
  const stay = () =>
    progress.cancelWake(props.session).catch(() => ctx.toast.show({ title: "The wake-up could not be cancelled. Try again.", variant: "error" }))
  const running = (s: ProgressState) => s.subagents.filter((a) => a.state === "running").length

  return (
    <div class="ptk-panel">
      <Show
        when={progress.state()}
        fallback={
          <Show when={progress.error()} fallback={<ctx.ui.Loader size="large" />}>
            <p class="ptk-danger">Could not read the workflow's progress. Trying again every 15 seconds.</p>
          </Show>
        }
      >
        {(s) => (
          <>
            <Summary state={s()} />
            <Show when={s().wake}>
              {(wake) => (
                <section>
                  <p>
                    {wake().cutOff ? "The Claude limit cut this work off." : "The agents stopped because the Claude limit was nearly used up."}{" "}
                    The main agent continues by itself at {clock(wake().at, s().generatedAt)}, five minutes after the reset.
                  </p>
                  <div>
                    <ctx.ui.Button variant="neutral" onClick={() => void stay()}>
                      Do not continue
                    </ctx.ui.Button>
                  </div>
                </section>
              )}
            </Show>
            <section>
              <div>
                <ctx.ui.Button variant="neutral" icon="refresh" busy={asking() === props.session.id} onClick={() => void ask()}>
                  Ask the AI for an update
                </ctx.ui.Button>
              </div>
              <p class="ptk-muted">Does not interrupt the work. Uses a little of your quota.</p>
              <Show when={failed()?.id === props.session.id}>
                <p class="ptk-danger">The AI gave no estimate: {failed()!.text}</p>
              </Show>
            </section>
            <Amounts forecast={s().forecast} />
            <Show when={s().quota.length > 0}>
              <section>
                <h3>Claude plan limits</h3>
                <For each={s().quota}>{(q) => <Limit quota={q} now={s().generatedAt} done={s().forecast.status === "done"} />}</For>
                <Show when={urgent(s())}>
                  {(limit) => (
                    <p class="ptk-warning">
                      {limit().label} nearly used up.{" "}
                      {s().warned > 0
                        ? `${s().warned} ${s().warned === 1 ? "agent was" : "agents were"} told to wrap up.`
                        : "Agents are told as they finish their current step."}
                    </p>
                  )}
                </Show>
              </section>
            </Show>
            <Show when={s().subagents.length > 0}>
              <section>
                <div class="ptk-head">
                  <h3>Subagents</h3>
                  <span class="ptk-muted">
                    {running(s())} running, {s().subagents.length - running(s())} finished
                  </span>
                </div>
                <ul class="ptk-agents">
                  <For each={s().subagents}>{(row) => <Agent row={row} now={s().generatedAt} />}</For>
                </ul>
              </section>
            </Show>
          </>
        )}
      </Show>
    </div>
  )
}

export default Plugin.define({
  i18n: {
    en: {
      title: "Progress",
      command: "Show workflow progress",
    },
  },
  setup(ctx) {
    const tab: PanelTab = {
      id: "main",
      get title() {
        return ctx.t("title")
      },
      closable: "compact",
      fallback: true,
    }
    const key = `${ctx.id}:main`

    ctx.add(Style, css)
    ctx.add(Slot, {
      at: "session.header",
      order: 10,
      render: (input) => <Chip session={input.session} active={input.active} compact={input.compact} />,
    })
    ctx.add(Panel, {
      id: "main",
      region: "side",
      width: "narrow",
      list: (input) => (input.open.includes("main") ? [tab] : []),
      render: (props) => <Details session={props.session} />,
    })
    ctx.add(MenuItem, (): MenuItem => {
      const session = ctx.sessions.current()
      return {
        menu: "session.panel",
        id: "open",
        title: ctx.t("title"),
        icon: "speed-test",
        opened: !!session && ctx.layout.state(key, session) !== "closed",
        run: () => {
          if (session) ctx.layout.open(key, session)
        },
      }
    })
    ctx.add(Command, () => ({
      id: "open",
      title: ctx.t("command"),
      slash: { name: "progress" },
      run: () => {
        const session = ctx.sessions.current()
        if (session) ctx.layout.open(key, session)
      },
    }))
  },
})
