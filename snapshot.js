// Per-session state, fed by events (cheap) and seeded from the API once.
// Requirements: R01, R02, R13 (turn time from the last user message),
// R15 (deadline and budget), D12 (state from events, one seed), D14 (limits in storage).
// Context occupancy = token usage of the last completed assistant step.
import { total, limitsFor, bandFor } from "./metrics.js"

const states = new Map()

export function getState(sessionID) {
  return states.get(sessionID)
}

export function forget(sessionID) {
  states.delete(sessionID)
}

// Reads the session once: creation time, model, last assistant tokens, last user time.
// `accept` filters out sessions that belong to another location.
export async function seed(ctx, sessionID, cfg, catalog, modelsJson, accept) {
  const existing = states.get(sessionID)
  if (existing) return existing

  let session
  try {
    session = await ctx.session.get({ sessionID })
  } catch {
    return undefined
  }
  if (accept && !accept(session)) return undefined

  let messages = []
  try {
    messages = (await ctx.session.context({ sessionID })) || []
  } catch {
    messages = []
  }

  const assistants = messages.filter((m) => m?.type === "assistant" && m.tokens)
  const last = assistants[assistants.length - 1]
  const lastUser = [...messages].reverse().find((m) => m?.type === "user" || m?.type === "synthetic")
  const window = (cfg.history?.window || 8) + 1

  const st = {
    sessionID,
    createdAt: session?.time?.created || Date.now(),
    model: session?.model,
    limits: limitsFor(session?.model, cfg, catalog, modelsJson),
    used: total(last?.tokens),
    history: assistants.slice(-window).map((m) => total(m.tokens)),
    turns: assistants.length,
    lastUserAt: lastUser?.time?.created || null,
    lastAssistantAt: last?.time?.created || null,
    deadline: null,
    deadlineMs: 0,
    deadlineEnforced: false,
    budget: 0,
    updatedAt: Date.now(),
  }
  // Limits survive a plugin reload (the plugin is reloaded whenever the model
  // catalog is refreshed).
  try {
    const saved = await ctx.storage?.get?.(`limits:${sessionID}`)
    if (saved && typeof saved === "object") {
      st.deadline = saved.deadline ?? null
      st.deadlineMs = saved.deadlineMs ?? 0
      st.deadlineEnforced = saved.deadlineEnforced === true
      st.budget = saved.budget ?? 0
    }
  } catch {}
  states.set(sessionID, st)
  return st
}

/**
 * Points the state at the model in use. Returns true when the limits changed,
 * so callers can republish the ambient block after a model switch.
 */
export function setModel(st, model, cfg, catalog, modelsJson) {
  if (!st || !model) return false
  const id = model.id || model.modelID
  const prevId = st.model?.id || st.model?.modelID
  const same = st.model && st.model.providerID === model.providerID && prevId === id
  // Recompute when the model changed, when we have no limits yet, or when the
  // variant changed (variants can carry their own limits).
  if (same && st.limits?.soft && (st.model?.variant || "") === (model.variant || "")) return false
  st.model = model
  st.limits = limitsFor(model, cfg, catalog, modelsJson)
  return true
}

export function applyStep(st, tokens, at, cfg) {
  if (!st) return st
  st.used = total(tokens)
  st.history.push(st.used)
  const max = (cfg.history?.window || 8) + 1
  if (st.history.length > max) st.history = st.history.slice(-max)
  st.turns += 1
  st.lastAssistantAt = at || Date.now()
  st.updatedAt = Date.now()
  return st
}

export function applyUser(st, at) {
  if (!st) return st
  st.lastUserAt = at || Date.now()
  return st
}

export function afterCompaction(st) {
  if (!st) return st
  st.used = 0
  st.history = []
  // The turn counter survives a compaction: it counts the work of this session.
  st.updatedAt = Date.now()
  return st
}

/**
 * Bands with an optional runtime context budget: "don't use more than half of
 * the window" tightens the thresholds without touching the config.
 */
export function effectiveBands(cfg, budget) {
  const b = cfg.bands
  if (!budget || budget <= 0) return b
  return {
    yellow: Math.min(b.yellow, Math.max(1, Math.floor(budget / 2))),
    red: Math.min(b.red, Math.max(2, budget - 10)),
    critical: Math.min(b.critical, budget),
  }
}

export function snapshot(st, cfg) {
  const now = Date.now()
  const soft = st?.limits?.soft || 0
  const cap = st?.limits?.context || soft
  const used = st?.used || 0
  // Bands are measured against the model's whole context window (cap), not the
  // lower compaction threshold, so the percentages mean the same thing on every
  // model.
  const pct = cap > 0 ? (used / cap) * 100 : 0
  const history = st?.history || []
  const deltas = []
  for (let i = 1; i < history.length; i++) {
    const d = history[i] - history[i - 1]
    if (d > 0) deltas.push(d) // ignore compaction drops and flat steps
  }
  const avgGrowth = deltas.length ? Math.round(deltas.reduce((a, b) => a + b, 0) / deltas.length) : 0
  const turnsLeft = avgGrowth > 0 ? Math.max(0, Math.floor((soft - used) / avgGrowth)) : null
  const turnStart = st?.lastUserAt || st?.createdAt || now
  return {
    sessionID: st?.sessionID,
    used,
    limits: st?.limits || { context: 0, input: 0, output: 0, reserved: 0, soft: 0 },
    pct,
    band: bandFor(pct, effectiveBands(cfg, st?.budget)),
    turns: st?.turns || 0,
    avgGrowth,
    turnsLeft,
    // Time of the current agent turn: from the user's last message (or the
    // session start when there is none yet).
    turnStartedAt: turnStart,
    turnMs: now - turnStart,
    sessionMs: now - (st?.createdAt || now),
    deadlineMs: st?.deadlineMs || 0,
    deadlineLeftMs: st?.deadline ? st.deadline - now : null,
    budget: st?.budget || 0,
    now,
    model: st?.model,
  }
}
