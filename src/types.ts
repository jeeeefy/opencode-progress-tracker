// Shapes shared by the server part, the RPC contract and the GUI. Everything is plain JSON;
// times are epoch milliseconds and money is USD.

export interface Tokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

/** What has been used: `billed` is really charged, `plan` is the API list price of work a Claude plan covers. */
export interface Usage {
  tokens: number
  billed: number
  plan: number
  /** Nominal price of work on free models, only so that it counts as effort. Never shown as money. */
  free?: number
}

export interface Node {
  id: string
  parentID?: string
  title: string
  agent?: string
  model?: string
  running: boolean
  failed: boolean
  created: number
  /** Start of the current or latest execution. */
  busyAt?: number
  /** End of the latest execution; undefined while running. */
  idleAt?: number
  usage: Usage
}

/** A progress figure that came from the AI, either through the tool or the Ask button. */
export interface Report {
  at: number
  source: "tool" | "asked"
  /** 0..100 */
  percent: number
  phase?: string
  remaining?: string
  /** Subagents the AI still expects to start, not counting running ones. */
  remainingSubagents?: number
  /** Family usage when the report was made. */
  usage: Usage
}

/** One workflow within a session: usage before `base` belongs to earlier requests. */
export interface Run {
  startedAt: number
  base: Usage
  reports: Report[]
}

export interface Range {
  low: number
  mid: number
  high: number
}

export type Basis = "ai" | "ai+subagents" | "subagents" | "none"

export interface Forecast {
  status: "running" | "waiting" | "done"
  basis: Basis
  /** 0..100; undefined when there is nothing to base an estimate on. */
  percent?: number
  used: Usage
  /** Remaining amounts; undefined when there is no estimate. */
  tokens?: Range
  billed?: Range
  plan?: Range
  /** Milliseconds of work left at the recent pace. */
  time?: Range
}

export interface QuotaForecast {
  id: "five_hour" | "seven_day"
  label: string
  /** Percent of the plan's limit used now, 0..100. */
  percent: number
  resetsAt?: number
  /** Further percentage points this workflow is expected to use. */
  extra?: Range
  /** Set when the limit is nearly used up and agents are being told so. */
  level?: "low" | "critical"
}

export interface SubagentRow {
  id: string
  title: string
  model?: string
  state: "running" | "done" | "failed"
  usage: Usage
  startedAt?: number
  endedAt?: number
}

export interface ProgressState {
  rootID: string
  title: string
  generatedAt: number
  startedAt: number
  forecast: Forecast
  report?: Omit<Report, "usage">
  quota: QuotaForecast[]
  /** Set while the workflow is stopped by the limit and will continue by itself at `at`. */
  wake?: { at: number; cutOff: boolean }
  /** Agents of this workflow that were told to wrap up before the next reset. */
  warned: number
  subagents: SubagentRow[]
}
