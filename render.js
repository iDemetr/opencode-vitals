// Rendering of the vitals block, the policy and the tool report.
// Requirements: R03 (three channels), R04 (band advice), R08/R12 (the signature
// is the cache guard), R14 (static policy for the system prompt).
import { fmtTokens, fmtDuration, fmtClock, quantize } from "./metrics.js"

export function quantized(s, cfg) {
  const p = quantize(s.pct, cfg.quantize.percent)
  return { pct: p }
}

export function signature(s, cfg) {
  // R12: only slow-moving signals belong here. Per-turn values (turn duration,
  // turn count, time since the user spoke) change on every step, so including
  // them would rewrite the instruction entry on every step and churn the prompt
  // cache. The deadline is bucketed the same way, with one exception: the
  // expired flag is exact, so the moment the limit passes is announced once.
  const q = quantized(s, cfg)
  const t = cfg.time
  const bucket = (cfg.quantize.minutes || 10) * 60000
  return JSON.stringify({
    band: s.band,
    pct: q.pct,
    now: t.now ? Math.floor(s.now / bucket) : 0,
    deadline: s.deadlineLeftMs == null ? 0 : Math.floor(s.deadlineLeftMs / bucket),
    expired: s.deadlineLeftMs != null && s.deadlineLeftMs <= 0 ? 1 : 0,
  })
}

/**
 * R14: the static policy injected into the system prompt. It never contains
 * dynamic values, so the system prompt stays byte identical between requests
 * and the prompt cache survives.
 */
export function buildPolicy(cfg) {
  const custom = cfg.policy?.text
  if (custom) return appendExtra(custom, cfg)
  const p = cfg.protocol || {}
  const lines = [
    "## vitals — self-state protocol",
    "",
    'Every request carries a `<context key="vitals">` block with your own state. It is measured, not estimated:',
    "`Context: N% of M cap` is how full your context window is; `compaction at X` is where your transcript gets summarized and detail is lost; `turn Nm` is how long this turn has been running; `deadline` is a limit the user set for this turn.",
    "",
    "Read the block and act on the band. Do not ignore it and do not re-derive it yourself — the numbers are authoritative.",
    "",
  ]
  for (const name of ["yellow", "red", "critical"]) {
    if (p[name]) lines.push(`- ${name.toUpperCase()}: ${p[name]}`)
  }
  lines.push(
    "- DEADLINE EXPIRED: stop starting new work, write your current state into the checkpoint file, then report what is done and what is left.",
    "",
    "While the band is GREEN, ignore this section and work normally.",
  )
  return appendExtra(lines.join("\n"), cfg)
}

function appendExtra(text, cfg) {
  const extra = cfg.policy?.append
  return extra ? `${text}\n${extra}` : text
}

export function renderAmbient(s, cfg, exact = true, withProtocol = false) {
  const q = quantized(s, cfg)
  const l = s.limits
  const lines = []
  const head = exact
    ? `Context: ${fmtTokens(s.used)} / ${fmtTokens(l.context)} cap — ~${q.pct}% — ${s.band}`
    : `Context: ~${q.pct}% of ${fmtTokens(l.context)} cap — ${s.band}`
  lines.push(`${head} (compaction at ${fmtTokens(l.soft)})`)
  if (cfg.time.turnsLeft && s.turnsLeft != null) lines.push(`Estimated steps left until compaction: ~${s.turnsLeft}`)
  const t = []
  if (cfg.time.elapsed) t.push(`turn ${fmtDuration(s.turnMs)}`)
  if (cfg.time.now) t.push(`now ${fmtClock(s.now)}`)
  if (t.length) lines.push(t.join(" | "))
  if (s.deadlineMs) lines.push(`deadline: ${deadlineLine(s, cfg)}`)
  if (s.budget) lines.push(`Context budget: ${s.budget}% of cap`)
  if (withProtocol) {
    const p = cfg.protocol?.[s.band.toLowerCase()]
    if (p) lines.push(`Protocol (${s.band}): ${p}`)
  }
  return lines.join("\n")
}

function deadlineLine(s, cfg) {
  const left = s.deadlineLeftMs
  if (left == null) return "pending (starts with the next turn)"
  if (left <= 0) return `EXPIRED (limit ${fmtDuration(s.deadlineMs)})`
  // Bucketed like everything else: the countdown must not change the entry
  // every minute, that would emit an announcement on every step.
  const bucket = Math.min((cfg.quantize.minutes || 10) * 60000, s.deadlineMs || 60000)
  const shown = Math.max(bucket, Math.ceil(left / bucket) * bucket)
  return `~${fmtDuration(shown)} left (limit ${fmtDuration(s.deadlineMs)})`
}

export function renderReport(s, cfg) {
  const l = s.limits
  const m = s.model
  const out = []
  out.push(`Model: ${m ? `${m.providerID}/${m.id || m.modelID}` : "unknown"}`)
  out.push(`Context: ${fmtTokens(s.used)} used of ${fmtTokens(l.context)} cap (compaction at ${fmtTokens(l.soft)})`)
  out.push(`Fill: ${s.pct.toFixed(1)}% of the context cap — band ${s.band}`)
  out.push(`Tokens: cap=${l.context}, soft=${l.soft}, reserved=${l.reserved}, input=${l.input}, output=${l.output}`)
  out.push(`Steps: ${s.turns} in the current context; avg growth ${fmtTokens(s.avgGrowth)}/step; ~${s.turnsLeft ?? "?"} steps until compaction`)
  out.push(`Time: now ${fmtClock(s.now)}; this turn ${fmtDuration(s.turnMs)}; session ${fmtDuration(s.sessionMs)}`)
  if (s.deadlineMs) out.push(`Deadline: ${deadlineLine(s, cfg)}`)
  if (s.budget) out.push(`Context budget: ${s.budget}% of cap`)
  const p = cfg.protocol?.[s.band.toLowerCase()]
  if (p) out.push(`Protocol (${s.band}): ${p}`)
  return out.join("\n")
}
