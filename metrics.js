// Metric computation for the vitals plugin (OpenCode v2).
// Requirements: R01 (context gauge), R02 (time gauge), R11 (limits follow the
// active model, bands are measured against the whole window).
// Context occupancy = the token usage of the last completed assistant message:
// input + output + reasoning + cache.read + cache.write, exactly what opencode
// itself compares against the compaction limit.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

export function total(t) {
  if (!t) return 0
  return (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (t.cache?.read || 0) + (t.cache?.write || 0)
}

export function loadModelLimits() {
  const file = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cache", "opencode", "models.json")
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
  } catch {
    return {}
  }
}

function keysFor(providerID, id, variant) {
  const out = [`${providerID}/${id}`]
  if (variant) out.push(`${providerID}/${id}#${variant}`)
  return out
}

/**
 * Live catalog of model limits from the running server: providerID/modelID -> limit.
 * This is the authoritative source and follows model switches. The returned map
 * is mutated in place so callers can refresh it without re-plumbing references.
 */
export async function loadModelCatalog(ctx) {
  const catalog = {}
  try {
    const res = await ctx.model.list({})
    for (const m of res?.data || []) {
      const id = m?.modelID || m?.id
      if (!id || !m?.providerID) continue
      const limit = m?.limit
      if (!limit) continue
      for (const key of keysFor(m.providerID, id)) catalog[key] = limit
      for (const v of m?.variants || []) {
        const vid = v?.id
        if (!vid) continue
        catalog[`${m.providerID}/${id}#${vid}`] = limit
      }
    }
  } catch {
    // The server may not expose the catalog; the models.json fallback covers it.
  }
  return catalog
}

/**
 * Mirrors opencode's own compaction threshold:
 *   reserved = compaction.reserved ?? min(10000, model.limit.output)
 *   soft = (model.limit.input ?? model.limit.context) - reserved
 */
export function limitsFor(model, cfg, catalog, modelsJson) {
  const provider = model?.providerID
  const id = model?.id || model?.modelID
  const variant = model?.variant
  let live
  for (const key of keysFor(provider, id, variant)) {
    if (catalog?.[key]) {
      live = catalog[key]
      break
    }
  }
  const fromJson = modelsJson?.[provider]?.models?.[id]?.limit
  const context = live?.context || model?.limit?.context || fromJson?.context || 0
  const output = live?.output || model?.limit?.output || fromJson?.output || 0
  const input = live?.input || fromJson?.input || context
  const reserved = cfg.limits.reservedTokens ?? Math.min(10000, output)
  const soft = cfg.limits.softOverride ?? Math.max(0, (input || context) - reserved)
  return { context, input, output, reserved, soft }
}

export function bandFor(pct, bands) {
  if (pct >= bands.critical) return "CRITICAL"
  if (pct >= bands.red) return "RED"
  if (pct >= bands.yellow) return "YELLOW"
  return "GREEN"
}

export function quantize(n, step) {
  if (!step || step <= 0) return n
  return Math.floor(n / step) * step
}

export function fmtTokens(n) {
  if (!n) return "0"
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M"
  if (n >= 1000) return (n / 1000).toFixed(1) + "k"
  return String(n)
}

export function fmtDuration(ms) {
  if (ms < 0 || !Number.isFinite(ms)) return "?"
  const s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m`
  return `${s}s`
}

export function fmtClock(ts) {
  const d = new Date(ts)
  const p = (n) => String(n).padStart(2, "0")
  return `${p(d.getHours())}:${p(d.getMinutes())}`
}
