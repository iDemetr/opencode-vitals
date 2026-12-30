# opencode-vitals

Self-state gauge for OpenCode v2: the agent gets a sense of how full its context window
is and how long the current turn has been running.

> A small plugin that gives an OpenCode agent two senses it does not have by default:
> **how much of its context window is already used** and **how much time has passed**.
> A static policy in the system prompt tells the agent what to do with that state; a tool
> hands out exact numbers on demand.

```
Context: 253.4k / 1.0M cap — ~20% — GREEN (compaction at 980.0k)
Estimated steps left until compaction: ~202
turn 2m | now 15:38
```

## Install

```jsonc
// opencode.jsonc
{ "plugins": ["opencode-vitals"] }
```

or a local checkout (must be a **directory**):

```jsonc
{ "plugins": ["/absolute/path/to/opencode-vitals"] }
```

or copy the folder into `~/.config/opencode/plugins/vitals/` — OpenCode picks it up on
its own.

Requires OpenCode **2.2.5+** (V2 plugin API; V1 plugins do not run in V2).

## What it does

| channel | what | where |
|---|---|---|
| telemetry | facts: context fill, band, turn length, deadline, budget | `<context key="vitals">` in the session instructions |
| policy | rules: what each band means, what to do | static system-prompt part |
| tool `vitals` | exact numbers, report, checkpoint | on demand |

- Bands are percentages of the model's **whole context window** (`limit.context`), so 70%
  means the same on any model. The compaction threshold is shown next to it.
- Limits follow the **active model**: switching models in the chat moves the cap.
- Time is measured from the **last user message** — that is the current turn, not the age
  of the session.
- The ambient block is rewritten only when a quantized signal changes (band, 10%, 10
  minutes), so the prompt cache survives and the transcript does not fill up with noise.
- The plugin never compacts a session: that decision stays with you.

## Configure

Global: `~/.config/opencode/vitals.json`. Per project: `<project>/.agents/vitals.json` —
created automatically, with a documented header, when a project has none.

```jsonc
// <project>/.agents/vitals.json
{
  "bands": { "yellow": 45, "red": 65, "critical": 80 },
  "quantize": { "percent": 10, "minutes": 30 },
  "checkpoint": { "path": ".agents/vitals-checkpoint.md" }
}
```

Full reference: [docs/configuration.md](docs/configuration.md).

## Limits

```
/vitals                    → report
/vitals limit 20m          → deadline for the next turn
/vitals budget 50%         → context budget
/vitals off                → clear both
```

Inline directives work too and are stripped from the prompt before the agent sees it:

```
сделай рефакторинг [timelimit:20m] и не трогай [contextmax:50%] контекста
```

## Documentation

- [docs/requirements.md](docs/requirements.md) — what was asked for, item by item (SDD)
- [docs/decisions.md](docs/decisions.md) — why it is built this way
- [docs/architecture.md](docs/architecture.md) — how it fits together
- [docs/protocol.md](docs/protocol.md) — what the agent sees
- [docs/opencode-internals.md](docs/opencode-internals.md) — OpenCode v2 internals, measured
- [docs/operations.md](docs/operations.md) — checks, debugging, release

## License

MIT
