// vitals — self-state gauge for OpenCode v2 (context fill + time).
// Requirements: R01-R18, R21. Decisions: D01-D16. See docs/requirements.md.
//
// Ambient channel: keyed session instruction entry, announced as a diff at the
// next step boundary (cache friendly). Policy channel: a static contract pushed
// into the system prompt. On-demand channel: the `vitals` tool.
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { resolveConfig, ensureProjectConfig, findProjectConfig, configStamp } from "./config.js"
import { loadModelLimits, loadModelCatalog } from "./metrics.js"
import { seed, getState, forget, setModel, applyStep, applyUser, afterCompaction, snapshot } from "./snapshot.js"
import { renderAmbient, renderReport, signature, buildPolicy } from "./render.js"

function normDir(p) {
  if (!p) return ""
  return String(p)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase()
}

/** "[timelimit:20m]" / "[contextmax:50%]" — parsed, then stripped from the prompt. */
const DIRECTIVE_RE = /\[(timelimit|contextmax)\s*:\s*([0-9]+)\s*(m|min|%|s|sec)?\s*\]/gi

export default {
  id: "vitals",
  async setup(ctx) {
    const location = ctx.location || {}
    const worktree = location.directory || process.cwd()
    const projectDir = location.project?.directory || worktree
    const canonical = location.project?.canonical || projectDir

    // Project config candidates: worktree first, then the project root.
    const dirs = [worktree, projectDir, canonical]

    // Fresh projects get a documented .agents/vitals.json.
    if (!findProjectConfig(dirs)) {
      const target = looksLikeProject(projectDir) ? projectDir : looksLikeProject(worktree) ? worktree : undefined
      if (target) {
        const created = ensureProjectConfig(target)
        if (created) console.error("[vitals] created", created)
      }
    }

    let cfg = resolveConfig(dirs, ctx.options)
    const modelsJson = loadModelLimits()
    const catalog = await loadModelCatalog(ctx)
    const sigs = new Map() // sessionID -> last published signature
    const written = new Map() // sessionID -> last written text
    const initialized = new Set()
    const directives = new Map() // sessionID -> imperative to push once
    const timers = new Map() // sessionID -> interval
    const log = (...a) => {
      try {
        console.error("[vitals]", ...a)
      } catch {}
    }

    let key = cfg.ambient?.key || "vitals"
    let policy = cfg.policy?.enabled === false ? undefined : buildPolicy(cfg)
    let withProtocol = !policy
    let stamp = configStamp(dirs)

    // R06/R10: the config is re-read when its sources change. The plugin is
    // only reloaded when its own files change, so a project config edit would
    // otherwise stay invisible until the next reload.
    function refreshConfig() {
      const next = configStamp(dirs)
      if (next === stamp) return false
      stamp = next
      const before = JSON.stringify(cfg)
      cfg = resolveConfig(dirs, ctx.options)
      key = cfg.ambient?.key || "vitals"
      policy = cfg.policy?.enabled === false ? undefined : buildPolicy(cfg)
      withProtocol = !policy
      if (JSON.stringify(cfg) !== before) {
        log("config reloaded:", cfg._sources?.projectFile || cfg._sources?.globalFile)
      }
      return true
    }

    // D13/R10: the plugin instance is bound to one location. The event stream
    // is server-wide, so sessions of other locations have to be filtered out.
    const ownDirs = [normDir(worktree), normDir(projectDir)].filter(Boolean)
    const accept = (dir) => {
      const d = normDir(dir)
      if (!d) return true
      return ownDirs.some((o) => d === o || d.startsWith(o + "/"))
    }
    const acceptSession = (session) => accept(session?.location?.directory)

    function checkpointPath() {
      const p = cfg.checkpoint?.path || ".agents/vitals-checkpoint.md"
      return path.isAbsolute(p) ? p : path.join(worktree, p)
    }

    async function publish(sessionID, st, force) {
      const s = snapshot(st, cfg)
      const sig = signature(s, cfg)
      if (!force && sigs.get(sessionID) === sig) return s
      sigs.set(sessionID, sig)
      if (cfg.ambient?.enabled === false) return s
      if (cfg.ambient?.mode === "instructions") {
        const text = renderAmbient(s, cfg, true, withProtocol)
        if (written.get(sessionID) === text) return s
        try {
          await ctx.session.instructions.entry.put({ sessionID, key, value: text })
          written.set(sessionID, text)
        } catch (e) {
          log("entry.put failed:", e?.message || e)
          sigs.delete(sessionID)
        }
      }
      return s
    }

    async function touch(sessionID) {
      try {
        const st = await stateFor(sessionID)
        if (!st) return undefined
        if (!initialized.has(sessionID)) initialized.add(sessionID)
        await publish(sessionID, st, false)
        return st
      } catch (e) {
        log("touch failed:", e?.message || e)
        return undefined
      }
    }

    /** Seeds the session state and makes sure the deadline timer is running. */
    async function stateFor(sessionID) {
      const st = await seed(ctx, sessionID, cfg, catalog, modelsJson, acceptSession)
      if (!st) return undefined
      if (st.deadline && !timers.has(sessionID)) armDeadline(sessionID)
      return st
    }

    // ---- limits: deadline and context budget ------------------------------
    async function persistLimits(sessionID, st) {
      try {
        await ctx.storage.set(`limits:${sessionID}`, {
          deadline: st.deadline,
          deadlineMs: st.deadlineMs,
          deadlineEnforced: st.deadlineEnforced === true,
          budget: st.budget,
        })
      } catch (e) {
        log("storage.set failed:", e?.message || e)
      }
    }

    function setDeadline(st, ms) {
      st.deadlineMs = ms
      // The countdown starts with the turn, not with the moment the limit was
      // set: the user still has to type the actual prompt.
      st.deadline = null
      st.deadlineEnforced = false
      if (ms > 0 && st.turnActive) startDeadline(st)
      else armDeadline(st.sessionID)
      void persistLimits(st.sessionID, st)
    }

    function startDeadline(st) {
      st.deadline = Date.now() + st.deadlineMs
      st.deadlineEnforced = false
      armDeadline(st.sessionID)
    }

    function setBudget(st, percent) {
      st.budget = percent > 0 ? percent : 0
      void persistLimits(st.sessionID, st)
    }

    function armDeadline(sessionID) {
      clearTimer(sessionID)
      const st = getState(sessionID)
      if (!st?.deadline) return
      const iv = setInterval(() => {
        void onDeadlineTick(sessionID)
      }, 15000)
      if (typeof iv.unref === "function") iv.unref()
      timers.set(sessionID, iv)
    }

    function clearTimer(sessionID) {
      const iv = timers.get(sessionID)
      if (iv) {
        clearInterval(iv)
        timers.delete(sessionID)
      }
    }

    // R18: the escalation ladder. warn = telemetry only, directive = an
    // imperative pushed into the next request, stop = also interrupt the
    // session. No compaction here (R17).
    async function onDeadlineTick(sessionID) {
      try {
        const st = getState(sessionID)
        if (!st?.deadline || st.deadline > Date.now() || st.deadlineEnforced) return
        st.deadlineEnforced = true
        const level = cfg.enforce?.deadline || "warn"
        if (level === "stop") {
          directives.set(
            sessionID,
            "DEADLINE EXPIRED. The time limit for this turn is over: do not start new work, write your state into the checkpoint file, and report what is done and what is left.",
          )
          try {
            await ctx.session.interrupt({ sessionID, resume: false })
          } catch (e) {
            log("interrupt failed:", e?.message || e)
          }
        } else if (level === "directive") {
          directives.set(
            sessionID,
            "DEADLINE EXPIRED. The time limit for this turn is over: do not start new work, write your state into the checkpoint file, and report what is done and what is left.",
          )
        }
        await publish(sessionID, st, true)
      } catch (e) {
        log("deadline tick failed:", e?.message || e)
      }
    }

    function parseDuration(text) {
      const m = /^([0-9]+)\s*(m|min|s|sec|h|hr)?$/i.exec(String(text || "").trim())
      if (!m) return 0
      const n = Number(m[1])
      const unit = (m[2] || "m").toLowerCase()
      if (unit.startsWith("s")) return n * 1000
      if (unit.startsWith("h")) return n * 3600_000
      return n * 60_000
    }

    function parsePercent(text) {
      const m = /^([0-9]+)\s*%?$/.exec(String(text || "").trim())
      if (!m) return 0
      const n = Number(m[1])
      return n > 0 && n <= 100 ? n : 0
    }

    // R15/R16: a limit is set by the plugin, the agent only reacts to a fact.
    // The reply never wakes the agent (resume: false); a trailing prompt is
    // forwarded so the limit and the task can be given together.
    async function applyCommand(sessionID, text) {
      refreshConfig()
      if (!cfg.enabled) {
        try {
          await ctx.session.synthetic({ sessionID, text: "vitals is disabled in the config.", description: "vitals", resume: false })
        } catch {}
        return
      }
      const st = await stateFor(sessionID)
      if (!st) return
      const arg = String(text || "").trim()
      let reply = ""
      let prompt = ""
      const limit = /^(limit|budget)\s+(\S+)\s*(.*)$/i.exec(arg)
      const off = /^off\s*(.*)$/i.exec(arg)
      const report = /^report\s*(.*)$/i.exec(arg)
      if (limit) {
        const kind = limit[1].toLowerCase()
        const value = limit[2]
        prompt = (limit[3] || "").trim()
        if (kind === "limit") {
          const ms = parseDuration(value)
          if (ms > 0) {
            setDeadline(st, ms)
            reply = `Deadline set: ${Math.round(ms / 60000)}m for the next turn.`
          } else {
            setDeadline(st, 0)
            reply = "Deadline cleared."
          }
        } else {
          const pct = parsePercent(value)
          if (pct > 0) {
            setBudget(st, pct)
            reply = `Context budget set: ${pct}% of the context window.`
          } else {
            setBudget(st, 0)
            reply = "Context budget cleared."
          }
        }
      } else if (off) {
        prompt = (off[1] || "").trim()
        setDeadline(st, 0)
        setBudget(st, 0)
        reply = "Vitals limits cleared."
      } else if (report) {
        prompt = (report[1] || "").trim()
        reply = renderReport(snapshot(st, cfg), cfg)
      } else {
        // "/vitals" alone: show the state, optionally with a prompt.
        const m = /^(.*)$/.exec(arg)
        prompt = (m?.[1] || "").trim()
        reply = renderReport(snapshot(st, cfg), cfg)
      }
      await publish(sessionID, st, true)
      // resume: false -> the notice is stored but does not wake the agent.
      try {
        await ctx.session.synthetic({ sessionID, text: reply, description: "vitals", resume: false })
      } catch (e) {
        log("synthetic failed:", e?.message || e)
      }
      if (prompt) {
        try {
          await ctx.session.prompt({ sessionID, text: prompt })
        } catch (e) {
          log("prompt failed:", e?.message || e)
        }
      }
    }

    // ---- events -----------------------------------------------------------
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.created",
            "session.deleted",
            "session.execution.started",
            "session.step.ended",
            "session.compaction.ended",
            "session.model.selected",
            "session.idle",
            "model.updated",
          ],
          signal: controller.signal,
        })) {
          try {
            refreshConfig()
            if (!cfg.enabled) continue
            if (event?.type === "model.updated") {
              Object.assign(catalog, await loadModelCatalog(ctx))
              continue
            }
            const sid = event?.data?.sessionID
            if (!sid) continue
            if (event.type === "session.deleted") {
              forget(sid)
              sigs.delete(sid)
              written.delete(sid)
              initialized.delete(sid)
              directives.delete(sid)
              clearTimer(sid)
              continue
            }
            if (event.type === "session.step.ended") {
              const st = await stateFor(sid)
              if (!st) continue
              applyStep(st, event.data?.tokens, event.created, cfg)
              await publish(sid, st, false)
              continue
            }
            if (event.type === "session.execution.started") {
              const st = await stateFor(sid)
              if (!st) continue
              applyUser(st, event.created)
              st.turnActive = true
              // The countdown starts with the turn.
              if (st.deadlineMs > 0 && !st.deadline) startDeadline(st)
              // A deadline that already expired belongs to the finished turn.
              else if (st.deadline && st.deadline <= Date.now()) {
                st.deadline = null
                st.deadlineMs = 0
                clearTimer(sid)
                await persistLimits(sid, st)
              }
              // The turn timer restarts here; rewrite the entry so the agent
              // sees the real duration of the current turn right away.
              await publish(sid, st, true)
              continue
            }
            if (event.type === "session.compaction.ended") {
              const st = await stateFor(sid)
              if (!st) continue
              afterCompaction(st)
              await publish(sid, st, true)
              continue
            }
            if (event.type === "session.model.selected") {
              const st = await stateFor(sid)
              if (!st) continue
              if (setModel(st, event.data?.model, cfg, catalog, modelsJson)) await publish(sid, st, true)
              continue
            }
            if (event.type === "session.idle") {
              const st = await stateFor(sid)
              if (st) st.turnActive = false
              await touch(sid)
              continue
            }
            await touch(sid)
          } catch (e) {
            log("event handler failed:", e?.message || e)
          }
        }
      } catch (e) {
        if (e?.name !== "AbortError") log("event loop stopped:", e?.message || e)
      }
    })()

    // ---- prompt admission: parse and strip inline directives ---------------
    // R15: the plugin does the arithmetic, the agent only sees a fact. The
    // directive is removed from the prompt so the agent never tries to count
    // minutes itself.
    const disposers = []
    disposers.push(
      await ctx.session.hook("prompt", async (event) => {
        try {
          const text = event?.prompt?.text
          if (!text || !DIRECTIVE_RE.test(text)) return
          DIRECTIVE_RE.lastIndex = 0
          const sid = event.sessionID
          const st = await stateFor(sid)
          if (!st) return
          const found = []
          event.prompt.text = text.replace(DIRECTIVE_RE, (_m, kind, value, unit) => {
            found.push([kind.toLowerCase(), value, unit])
            return ""
          })
          for (const [kind, value, unit] of found) {
            if (kind === "timelimit") {
              const ms = parseDuration(`${value}${unit || "m"}`)
              if (ms > 0) setDeadline(st, ms)
            } else if (kind === "contextmax") {
              const pct = parsePercent(`${value}${unit || "%"}`)
              if (pct > 0) setBudget(st, pct)
            }
          }
          await publish(sid, st, true)
        } catch (e) {
          log("prompt hook failed:", e?.message || e)
        }
      }),
    )

    // ---- model-request hook ------------------------------------------------
    disposers.push(
      await ctx.session.hook("context", async (event) => {
        try {
          refreshConfig()
          const sid = event?.sessionID
          if (!sid || !cfg.enabled) return
          // 1. The static policy. Constant text, so the system prompt stays
          //    byte identical between requests and the prompt cache survives.
          if (policy) event.system.push({ type: "text", text: policy })
          // 2. A one-off imperative (deadline / budget escalation).
          const directive = directives.get(sid)
          if (directive) {
            event.system.push({ type: "text", text: directive })
            directives.delete(sid)
          }
          if (cfg.ambient?.enabled === false) return
          const st = await stateFor(sid)
          if (!st) return
          // The request carries the model actually in use; keep limits in sync
          // even if the session.model.selected event was missed.
          const changed = setModel(st, event?.model, cfg, catalog, modelsJson)
          if (cfg.ambient?.mode === "system") {
            // Pushed on every request, so it must stay quantized: an exact
            // token count would change the system prompt on every step and
            // break the prompt cache.
            event.system.push({ type: "text", text: renderAmbient(snapshot(st, cfg), cfg, false, withProtocol) })
            return
          }
          if (initialized.has(sid)) {
            if (changed) await publish(sid, st, true)
            return
          }
          initialized.add(sid)
          const s = snapshot(st, cfg)
          const fresh = renderAmbient(s, cfg, true, withProtocol)
          sigs.set(sid, signature(s, cfg))
          let existing
          try {
            const list = await ctx.session.instructions.entry.list({ sessionID: sid })
            existing = (list || []).find((e) => e.key === key && !e.removed)
          } catch {}
          // Compare only the stable core: the turn duration moves on every
          // step and would rewrite the entry on every reload.
          const stale = !existing || coreOf(existing.value) !== coreOf(fresh)
          if (existing) written.set(sid, existing.value)
          // Persist the entry so later steps have it, and seed this one request
          // with a request-only system part (the entry change is announced at
          // the next step boundary, not before the current model call).
          if (stale) {
            try {
              await ctx.session.instructions.entry.put({ sessionID: sid, key, value: fresh })
              written.set(sid, fresh)
            } catch (e) {
              log("entry.put failed:", e?.message || e)
            }
            event.system.push({ type: "text", text: fresh })
          }
        } catch (e) {
          log("context hook failed:", e?.message || e)
        }
      }),
    )

    // ---- command -----------------------------------------------------------
    disposers.push(
      await ctx.command.transform((editor) => {
        editor.add({
          name: "vitals",
          description:
            "Show the session self-state, or set limits: /vitals limit 20m (deadline for this turn), /vitals budget 50% (context budget), /vitals off (clear both).",
          execute: async (invocation) => {
            await applyCommand(invocation.sessionID, invocation.prompt?.text || "")
          },
        })
      }),
    )

    // ---- tool -------------------------------------------------------------
    // R03/R04: exact numbers on demand, plus the checkpoint file.
    if (cfg.tool?.enabled !== false) {
      const name = cfg.tool?.name || "vitals"
      disposers.push(
        await ctx.tool.transform((editor) => {
          editor.add({
            name,
            description:
              "Report your own state: how full the context window is (tokens, percent of the context cap, band, compaction threshold) and time (current clock, duration of the current turn, estimated turns left, deadline). Call it when you need exact numbers or when the band is YELLOW/RED. Pass checkpoint=true to write the checkpoint file before the window fills up.",
            options: { codemode: true },
            input: {
              type: "object",
              properties: {
                detail: { type: "boolean", description: "Include exact token counts, growth rate and limits." },
                checkpoint: { type: "boolean", description: "Write the checkpoint file now." },
              },
              additionalProperties: false,
            },
            execute: async (input, context) => {
              refreshConfig()
              if (!cfg.enabled) return { content: "vitals is disabled in the config." }
              const sid = context.sessionID
              const st = (await stateFor(sid)) || getState(sid)
              const s = snapshot(st, cfg)
              await publish(sid, st, false)
              let text = input?.detail ? renderReport(s, cfg) : renderAmbient(s, cfg, true, withProtocol)
              if (input?.checkpoint) {
                const file = checkpointPath()
                if (cfg.checkpoint?.ask !== false) {
                  await ctx.permission.assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source: { type: "tool", messageID: context.messageID, id: context.id },
                    action: "edit",
                    resources: [file],
                    save: ["*"],
                    metadata: { filepath: file, tool: "vitals" },
                  })
                }
                mkdirSync(path.dirname(file), { recursive: true })
                writeFileSync(file, checkpointBody(s, cfg), "utf8")
                text += `\n\nCheckpoint written to ${file}. Append your current understanding: goal, done, in progress, decisions, files touched, next steps.`
              }
              return { content: text }
            },
          })
        }),
      )
    }

    return () => {
      try {
        controller.abort()
      } catch {}
      for (const id of timers.keys()) clearTimer(id)
      for (const d of disposers) {
        try {
          d?.dispose?.()
        } catch {}
      }
    }
  },
}

/** The stable part of the ambient block: quantized percent, band and clock. */
function coreOf(text) {
  if (typeof text !== "string") return ""
  const pct = /— ~(\d+)% — ([A-Z]+)/.exec(text)
  const now = /now (\d{2}:\d{2})/.exec(text)
  return `${pct?.[1] ?? ""}|${pct?.[2] ?? ""}|${now?.[1] ?? ""}`
}

const PROJECT_MARKERS = [
  ".git",
  ".opencode",
  ".agents",
  "AGENTS.md",
  "CLAUDE.md",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "composer.json",
  "pom.xml",
  "build.gradle",
  "Makefile",
]

/** True when a directory looks like a real project (not a drive root or a config dir). */
function looksLikeProject(dir) {
  if (!dir) return false
  const normalized = normDir(dir)
  if (!normalized || normalized.length <= 2) return false // "c:" or "/"
  const home = normDir(process.env.USERPROFILE || process.env.HOME || "")
  if (home && (normalized === home + "/.config/opencode" || normalized.startsWith(home + "/.config/opencode/"))) return false
  if (home && (normalized === home + "/.opencode" || normalized.startsWith(home + "/.opencode/"))) return false
  try {
    return PROJECT_MARKERS.some((m) => existsSync(path.join(dir, m)))
  } catch {
    return false
  }
}

function checkpointBody(s, cfg) {
  const l = s.limits
  const p = cfg.protocol?.[s.band.toLowerCase()]
  return [
    "# Vitals checkpoint",
    "",
    `Written: ${new Date(s.now).toLocaleString()}`,
    `Session: ${s.sessionID}`,
    `Context: ${s.used} / ${l.context} cap (compaction at ${l.soft}) — ${s.pct.toFixed(1)}% — ${s.band}`,
    `Turns: ${s.turns}; avg growth ${s.avgGrowth}/turn; ~${s.turnsLeft ?? "?"} turns left`,
    p ? `Protocol: ${p}` : "",
    "",
    "## Goal",
    "",
    "## Done",
    "",
    "## In progress",
    "",
    "## Decisions",
    "",
    "## Files touched",
    "",
    "## Next steps",
    "",
  ].join("\n")
}
