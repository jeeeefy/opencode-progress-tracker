# Progress Tracker for OpenCode

A plugin for the [OpenCode](https://opencode.ai) desktop app that helps you run long multi-agent workflows on a Claude
plan. It shows how far the work is and what it will still use, tells the agents to wrap up before a limit cuts them off,
and continues the work after the limit resets.

![The progress panel while agents work, and after the limit stopped them](docs/panel.png)

## What it does

### Progress bar

A bar with a percentage appears in the session header once a session uses subagents or the AI has reported progress.
Click it, or type `/progress`, for the details:

- what the AI is doing now, what is still to do and how long that may take
- tokens, money and Claude plan quota: used so far and still to come
- every subagent with its state, duration and cost

**Ask the AI for an update** gets a fresh estimate from the main agent. The question is not added to the conversation and
does not interrupt the work, but it uses some quota.

### Quota notice

When the Claude plan is nearly used up, every working Claude agent gets one short message. It says how much is left, how
long that lasts at the current pace and when the limit resets, and asks the agent to wrap up. A second message follows
when very little is left.

| Limit  | First notice                                        | Last notice                                        |
| ------ | --------------------------------------------------- | -------------------------------------------------- |
| 5-hour | 85% used, or from 70% if it lasts under 12 minutes  | 95% used, or from 80% if it lasts under 5 minutes  |
| Weekly | 95% used                                            | 98% used                                           |

There is no first notice if the limit resets before it would run out. Idle agents and agents on other providers are left
alone.

### Wake-up after the reset

Five minutes after the limit resets, the plugin continues workflows that the limit stopped. The session header shows the
time, for example "Resumes 14:35", and the panel has a **Do not continue** button.

- Only the main agent is woken. It knows the plan and restarts its own subagents, so nothing runs twice.
- It is woken if an agent was cut off, or if its last progress report was below 100%. A chat that got the notice and
  simply finished stays asleep.
- Nothing happens if the work was resumed in the meantime, if you stopped the main agent yourself, or if you switched it
  to another provider.
- The wake-up survives a restart of OpenCode. OpenCode has to be running and the computer awake at that time. Otherwise it
  happens when they are back, up to 12 hours late.

## Install

You need OpenCode 2.5 or later and Node.js 22 or later.

```sh
git clone https://github.com/jeeeefy/opencode-progress-tracker.git
cd opencode-progress-tracker
npm install
```

Add the full path of the folder to `plugins` in your global `~/.config/opencode/opencode.json`. The desktop part does not
load from a project's config.

```json
{
  "plugins": ["/path/to/opencode-progress-tracker"]
}
```

It loads without a restart. To remove it, delete the line.

### Options

Both are on by default. To turn one off, use the object form:

```json
{
  "plugins": [
    {
      "package": "/path/to/opencode-progress-tracker",
      "options": { "warnings": false, "wakeUp": false }
    }
  ]
}
```

| Option     | Effect                                                  |
| ---------- | ------------------------------------------------------- |
| `warnings` | Tell working agents when the Claude plan is nearly used up |
| `wakeUp`   | Continue stopped workflows after the limit resets       |

With `warnings` off, agents that were cut off are still woken.

## Where the numbers come from

They are estimates. The main agent gets a `report_progress` tool and one short instruction to use it at milestones.
Subagents do not get it. Two estimates are combined into a range:

1. the AI's percentage, compared with what has been used so far
2. the size of a typical finished subagent, applied to the running ones and those the AI still plans

A percentage with `~` means that the AI has not reported yet. It then covers only the subagents started so far, so the
whole job may be much larger.

- **Billed to you** is the cost OpenCode records for paid providers.
- **Covered by Claude plan** is what the same work costs at API prices. You are not charged for it. The prices are in
  [`src/prices.ts`](src/prices.ts) and were read on 2026-12-10.
- **Claude plan limits** come from Claude's own answers and cover your whole account. The expected extra use is based on
  how fast recent work used up the limit, so using Claude elsewhere at the same time makes it less accurate.

## Limitations

- Quota figures, notices and wake-ups work only for sessions that use a Claude plan (provider `claude-agent`).
- Agents hear the notice after their current step. One very long step can still be cut off.
- The notice and the tool are instructions to a model. Models usually follow them, but not always.
- The desktop part uses OpenCode's experimental GUI plugin interface, which may change.

## Privacy

The plugin has no servers and collects nothing. It reads your sessions through OpenCode and stores its reports and
planned wake-ups in OpenCode's own plugin storage. Its messages go to the model that the session already uses.

## Development

```sh
npm test
npm run typecheck
npm run build   # after a change to the GUI; commit dist/, because it is loaded from there
```

OpenCode reloads the plugin when a file changes, also while agents are running.

| File                | Purpose                                                  |
| ------------------- | -------------------------------------------------------- |
| `src/server.ts`     | Entry point: tool, instruction and RPC                   |
| `src/core.ts`       | Reads sessions and events, sends notices and wake-ups    |
| `src/estimate.ts`   | Progress and remaining work                              |
| `src/quota.ts`      | Limit readings and how fast they rise                    |
| `src/warn.ts`       | When agents get a notice, and its text                   |
| `src/wake.ts`       | Which workflows are woken, and the text they get         |
| `src/report.ts`     | The `report_progress` tool and the question to the AI    |
| `src/prices.ts`     | Claude API prices                                        |
| `src/gui.tsx`       | Header bar and side panel                                |

## License

[MIT](LICENSE)
