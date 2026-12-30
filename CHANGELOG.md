# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `template()` writes only `_docs` into a freshly created `.agents/vitals.json`. Previously
  the scaffold wrote every key with its default, which shadowed global config and any
  later change to plugin defaults. Leave a key out to inherit; set it to override.

## [0.2.0] - 2026-11-10

### Added

- **docs/**: structured documentation. `requirements.md` holds every requirement of the
  brief as an item (R01…R21) plus the constraints (O1…O6); `decisions.md` holds the
  decisions (D01…D16) with the rejected alternatives and the reasons; plus
  `architecture.md`, `configuration.md`, `protocol.md`, `opencode-internals.md` and
  `operations.md`. The code refers to the requirement ids in comments.
- **Policy channel**: the plugin pushes a static "vitals — self-state protocol"
  block into the system prompt of every request. It tells the agent what the
  telemetry block means and what to do in each band. The text is constant, so
  the system prompt stays byte identical and the prompt cache survives.
  Overridable via `policy.text` / `policy.append`, switchable off with
  `policy.enabled`.
- **Deadline axis**: `/vitals limit 20m` sets a deadline for the current turn.
  The block then carries `deadline: 19m left`, and the expiry is handled by
  the plugin, not by the agent's arithmetic.
- **Context budget**: `/vitals budget 50%` tightens the bands so the agent
  offloads before it uses half of the window.
- **Inline directives**: `[timelimit:20m]` and `[contextmax:50%]` are parsed
  from the user prompt, applied by the plugin and stripped from the text, so
  the agent never tries to count minutes itself.
- **Escalation ladder** (`enforce.deadline`, `enforce.budget`): `warn` (telemetry
  only), `directive` (an imperative pushed into the next request) or `stop`
  (the session is interrupted).

### Changed

- The ambient block is telemetry only; the band advice moved into the policy.
- `AGENTS.md` is not needed: the policy travels with the plugin. It is still
  supported as an alternative for projects that prefer to own the text.
- The report now says `steps` instead of `turns` (one model call = one step)
  and states that the estimate is until compaction, not until the window is
  full.

### Fixed

- The config is re-read when its sources change (mtime check on every request), so
  editing `<project>/.agents/vitals.json` takes effect immediately. Previously the
  config was resolved once at load time and a project edit stayed invisible until
  the plugin was reloaded — which opencode only does when the plugin's own files
  change.
- `enabled: false` is now honoured at runtime, so it can be toggled without a
  restart.
- The deadline and the context budget are persisted in the plugin storage, so
  they survive a plugin reload. The plugin is reloaded whenever the model
  catalog is refreshed, which used to silently drop a running deadline.
- A deadline that expired during the previous turn is cleared when the next
  turn starts instead of firing again.

### Not included (on purpose)

- No automatic compaction. The decision to compact always stays with the user.

## [0.1.0] - 2026-11-10

### Added

- Ambient channel: a `<context key="vitals">` block in the session instructions,
  announced as a diff at the next step boundary (cache friendly).
- `vitals` tool for exact numbers (`detail`) and checkpoint writing (`checkpoint`).
- Bands GREEN/YELLOW/RED/CRITICAL, measured against the model's full context
  window (`limit.context`).
- Time awareness: current clock, duration of the current agent turn, estimated
  turns left until compaction.
- Model limits taken from the live server catalog (`ctx.model.list()`), so they
  follow model switches; fallback to `~/.cache/opencode/models.json`.
- Per-project configuration at `<project>/.agents/vitals.json`, created
  automatically with a documented header when a project has none.
- Global configuration at `~/.config/opencode/vitals.json`.
- RED/CRITICAL protocol hints and an optional checkpoint file.

### Fixed

- The plugin instance only handles sessions of its own location; the server
  event stream is global, so foreign sessions were being read and written.
- Model limits are no longer lost for sessions first seen through
  `session.created`.
- The ambient entry is only rewritten when a quantized signal changes, which
  removes the per-turn "Instructions updated" spam.
- The turn timer is refreshed as soon as the user sends a message.
