/**
 * Wazuh formatting + result-reading helpers (WAZ P8).
 *
 * Pure functions shared by wazuhClient.js and the Wazuh panels. Each one mirrors
 * the matching logic in the CLI (cli/lib/commands/wazuh.js, wazuhIntake.js,
 * wazuhReport.js, agentAttach.js) so the dashboard shows the same verdicts and
 * numbers `quox wazuh ...` prints for the same collector body.
 */

/** Daemons a manager cannot be called healthy without (CLI REQUIRED_DAEMONS). */
export const REQUIRED_DAEMONS = new Set(['wazuh-analysisd', 'wazuh-remoted', 'wazuh-apid', 'wazuh-db', 'wazuh-modulesd', 'wazuh-execd', 'wazuh-authd', 'wazuh-monitord', 'wazuh-logcollector', 'wazuh-syscheckd'])
/** Daemons Wazuh ships stopped unless the feature is on: stopped is not unhealthy (CLI OPTIONAL_DAEMONS). */
export const OPTIONAL_DAEMONS = new Set(['wazuh-clusterd', 'wazuh-maild', 'wazuh-agentlessd', 'wazuh-integratord', 'wazuh-dbd', 'wazuh-csyslogd', 'wazuh-reportd'])

/**
 * Manager health exactly as `quox wazuh status` judges it: a stopped daemon breaks
 * health when it is required or not known to be optional.
 * @param {Record<string,string>} daemons
 */
export function managerHealth(daemons) {
  const d = daemons && typeof daemons === 'object' ? daemons : {}
  const names = Object.keys(d).sort()
  const running = names.filter((n) => d[n] === 'running')
  const stopped = names.filter((n) => d[n] !== 'running')
  const stoppedCore = stopped.filter((n) => REQUIRED_DAEMONS.has(n) || !OPTIONAL_DAEMONS.has(n))
  return { names, running, stopped, stoppedCore, healthy: names.length > 0 && stoppedCore.length === 0 }
}

/** Agent counts by state, the CLI countStates. */
export function countAgentStates(agents) {
  const states = ['active', 'disconnected', 'never_connected', 'pending']
  const c = { active: 0, disconnected: 0, never_connected: 0, pending: 0, other: 0, total: 0 }
  for (const a of Array.isArray(agents) ? agents : []) {
    c.total++
    if (states.includes(a && a.status)) c[a.status]++
    else c.other++
  }
  return c
}

/**
 * The error a Wazuh body carries inside a collector 200 (CLI wazuhItems): a manager
 * 401/404 arrives as { success, data: <Wazuh body>, status } with the failure inside.
 * Returns a message, or null when the body is a real answer.
 */
export function wazuhUpstreamError(json) {
  if (!json || typeof json !== 'object') return 'the collector returned no body'
  const up = json.data
  const st = json.status
  const detail = up && typeof up === 'object' ? [up.title, up.detail].filter(Boolean).join(': ') : ''
  if ((typeof st === 'number' && st >= 400) || (up && typeof up === 'object' && up.title && !up.data)) {
    return `Wazuh answered ${st || 'an error'}${detail ? ` (${detail})` : ''}`
  }
  if (json.success === false) return json.error || json.message || (typeof up === 'string' ? up.slice(0, 200) : 'the collector answered success:false')
  if (up && typeof up === 'object' && up.error && up.error !== 0) return `Wazuh error ${up.error}${detail ? ` (${detail})` : ''}`
  return null
}

/**
 * One readable line from a collector error body: its own words first (message,
 * error, detail), then the code when it adds something.
 */
export function collectorErrorText(prefix, status, body) {
  const b = body && typeof body === 'object' ? body : {}
  const said = b.message || (typeof b.error === 'string' ? b.error : null) || b.detail || null
  const code = b.code || b.error_code || null
  const parts = [`${prefix}${status ? `: ${status}` : ''}`]
  if (said) parts.push(said)
  let text = parts.join(': ')
  if (code && code !== said) text += ` (${code})`
  return text
}

// ── Governed tool results (POST /api/v1/tools/execute) ──────────────────────

/** The tool's own result: the route answers the tool body itself, older shapes wrap it in .result. */
export function toolResultOf(data) {
  return (data && data.result && typeof data.result === 'object' ? data.result : data) || {}
}

/**
 * A governed tool held for a human answers { success:false, pending:true, approvalId }
 * (at the top or under .result). That is NOT a failure: the approval is filed.
 * Returns the approval id ('unknown' when the body names none), or null. (CLI execResultPending)
 */
export function toolPendingId(data) {
  if (!data || typeof data !== 'object') return null
  const src = data.pending === true ? data : (data.result && typeof data.result === 'object' && data.result.pending === true ? data.result : null)
  if (!src) return null
  return src.approvalId || src.approval_id || (src._approval && src._approval.id) || 'unknown'
}

/** A tool result that reports failure (success/ok false or an error), never for a pending one. */
export function toolFailed(data) {
  if (!data || typeof data !== 'object') return true
  if (toolPendingId(data)) return false
  const neg = (v) => v === false || v === 'no' || v === 'false'
  const r = toolResultOf(data)
  return neg(data.success) || neg(data.ok) || Boolean(data.error) || Boolean(r.error) || neg(r.success)
}

/** The first human-readable reason a failed tool result carries. */
export function toolErrorText(tool, data) {
  const r = toolResultOf(data)
  const code = (typeof r.error === 'string' && r.error) || (data && typeof data.error === 'string' && data.error) || ''
  const said = r.message || (data && data.message) || code || 'tool reported failure'
  return `${tool} failed: ${said}`
}

/** Wazuh agent id as the CLI sends it: numeric ids zero-padded to 3. */
export function padAgentId(id) {
  const s = String(id ?? '').trim()
  return /^\d+$/.test(s) ? s.padStart(3, '0') : s
}

// ── Incidents / triage context (WAZ P7) ─────────────────────────────────────

const UNKNOWN_FLAG = { maintenance: 'MAINT?', kuma: 'KUMA?', deploys: 'DEPLOY?' }
/**
 * Compact CONTEXT flags (MAINT, KUMA-DOWN, DEPLOYED; a source that could not answer
 * shows as SRC?, never as nothing). Mirrors the CLI contextFlags.
 * @returns {string[]} flags; empty when there is no context or nothing to flag
 */
export function contextFlagList(ctx) {
  if (!ctx || typeof ctx !== 'object') return []
  return [...(ctx.flags || []), ...(ctx.unavailable || []).map((s) => UNKNOWN_FLAG[s] || `${String(s).toUpperCase()}?`)]
}

/** The CLI's CONTEXT column text: flags joined by a space, or '-'. */
export function contextFlags(ctx) {
  const parts = contextFlagList(ctx)
  return parts.length ? parts.join(' ') : '-'
}

/** Incident state text as the CLI prints it. */
export function incidentStateText(i) {
  if (!i) return '-'
  return i.open ? 'open' : `closed${i.close_reason === 'quiet' ? ' (quiet)' : ''}`
}

const yesNo = (v) => (v === true ? 'yes' : v === false ? 'no' : 'unknown')
/** The incident detail context rows (Maintenance, Kuma, Deploys), same words as `quox wazuh incidents show`. */
export function incidentContextRows(c) {
  if (!c || typeof c !== 'object') return []
  const m = c.maintenance || {}
  const k = c.kuma || {}
  const d = c.deploys || {}
  const unav = (x) => `unavailable: ${x.reason || 'no answer'}`
  const maint = m.status !== 'ok' ? unav(m)
    : (m.now ? `in a Kuma maintenance window now (${(m.monitors || []).join(', ') || 'monitor'}); at the last alert: ${yesNo(m.at_last_seen)}`
      : `not in a Kuma maintenance window now; at the last alert: ${yesNo(m.at_last_seen)}`)
  const open = k.open || []
  const kuma = k.status !== 'ok' ? unav(k)
    : (open.length ? `${open.length} open Kuma incident${open.length === 1 ? '' : 's'}: ${open.slice(0, 3).map((x) => `${x.monitor_name} (${x.id})`).join(', ')}` : 'no open Kuma incident for this host')
  const recent = d.recent || []
  const dep = d.status !== 'ok' ? unav(d)
    : (recent.length ? `${recent.length} Wazuh deploy${recent.length === 1 ? '' : 's'} to this host in the 24h before the last alert (latest ${recent[0].at}${recent[0].success === false ? ', failed' : ''})` : 'no Wazuh deploy to this host in the 24h before the last alert')
  return [['Maintenance', maint], ['Kuma', kuma], ['Deploys', dep]]
}

// ── CVE exploit priority (WAZ P5) ───────────────────────────────────────────

/** EPSS as the CLI prints it: a probability 0..1 shown as a percentage with one decimal. */
export function formatEpss(epss) {
  return typeof epss === 'number' && Number.isFinite(epss) ? `${(epss * 100).toFixed(1)}%` : '-'
}

/** KEV membership as the CLI prints it. Works for both the priority item (kev object) and a report item. */
export function kevLabel(kev, ransomware) {
  if (!kev) return 'no'
  const rw = ransomware ?? (typeof kev === 'object' ? kev.knownRansomwareCampaignUse : false)
  return rw ? 'yes (ransomware)' : 'yes'
}

/** Feed warnings for the priority summary: a feed that is down is unknown, never "none". */
export function priorityFeedWarnings(summary) {
  const out = []
  const s = summary || {}
  if (s.kev_status && s.kev_status !== 'ok') out.push(`CISA KEV ${s.kev_status}; KEV membership is unknown, not "none".`)
  if (s.epss_status && s.epss_status !== 'ok') out.push(`EPSS ${s.epss_status}; exploit probability is unknown, ranked without it.`)
  return out
}

/** The truncation warning the CLI prints when the ranking covered only the top of the CVE set; null when complete. */
export function priorityTruncationNote(coverage) {
  const cv = coverage || {}
  if (!cv.truncated) return null
  return `Ranked ${cv.cves_ranked} of ${cv.cves_total ?? 'more'} CVEs: the top by CVSS${cv.kev_sweep === 'ok' ? ' plus every CVE in CISA KEV' : `; the CISA KEV sweep is ${cv.kev_sweep}, so a KEV CVE outside the top may be missing`}. Narrow with an agent.`
}

/** One line describing the priority coverage numbers (cves_total, ranked, strategy, KEV sweep). */
export function priorityCoverageLine(coverage) {
  const cv = coverage || {}
  const parts = [`${cv.cves_ranked ?? '?'} of ${cv.cves_total ?? 'unknown'} CVEs ranked`]
  parts.push(cv.truncated ? 'truncated' : 'complete')
  if (cv.kev_sweep) parts.push(`KEV sweep ${cv.kev_sweep}${cv.kev_swept_in ? ` (+${cv.kev_swept_in})` : ''}`)
  if (cv.strategy) parts.push(`strategy ${cv.strategy}`)
  if (cv.details && cv.details !== 'included') parts.push(`details ${cv.details}`)
  return parts.join(' · ')
}

// ── Posture reports (WAZ P5) ────────────────────────────────────────────────

/** Section summary rows for a posture report, same text as `quox wazuh report show`. Unavailable is said, never zero. */
export function reportSectionRows(report) {
  const s = (report && report.sections) || {}
  const st = (x) => (x ? x.status : 'missing')
  const rows = []
  const m = s.manager
  if (m) rows.push(['manager', st(m), m.status === 'unavailable' ? m.error : `${m.running} daemons running${m.stopped && m.stopped.length ? `, stopped: ${m.stopped.join(', ')}` : ''}; agents ${m.agent_counts ? `${m.agent_counts.active ?? '?'} active of ${m.agent_counts.total ?? '?'}` : 'unknown'}`])
  const c = s.coverage
  if (c) rows.push(['coverage', st(c), c.status === 'unavailable' ? c.error : `${c.summary.covered ?? 'unknown'} of ${c.summary.fleet_hosts ?? 'unknown'} fleet hosts covered, ${c.summary.missing_agent ?? 'unknown'} missing an agent, ${c.summary.disconnected} disconnected`])
  const v = s.vulnerabilities
  if (v) rows.push(['vulnerabilities', st(v), v.status === 'unavailable' ? v.error : `${v.summary.cves} CVEs, ${v.summary.in_kev} in CISA KEV, top ${v.items.length} listed`])
  const t = s.alert_triage
  if (t) rows.push(['alert triage', st(t), t.status === 'unavailable' ? t.error : `${t.total_alerts} alerts level ${t.min_level}+ in ${t.window}, ${t.groups.length} rule groups`])
  const sca = s.sca
  if (sca) rows.push(['sca', st(sca), sca.status === 'unavailable' ? sca.error : `${sca.policies.length} policies on agent ${sca.agent_id}`])
  return rows
}

/** The signed bundle a report download carries (the CLI --out shape). */
export function reportBundle(d) {
  return { report_id: d && d.report_id, report: d && d.report, report_sha256: d && d.report_sha256, signature: d && d.signature }
}

/** The verify verdict line, same words as `quox wazuh report verify`. */
export function verifyVerdictLine(v) {
  if (!v) return '-'
  return `hash ${v.hash_ok ? 'matches' : 'DOES NOT match'} · binding ${v.binding_ok ? 'ok' : 'FAILED'} · signature ${v.signature_ok ? 'valid' : 'INVALID'} · key ${v.key_source || 'none'}${v.trust_anchored ? ' (trust anchored)' : ' (not trust anchored)'}`
}

// ── Time ────────────────────────────────────────────────────────────────────

/** Relative "ago" text for an ISO/epoch time; '-' when there is none, 'never' is the caller's call. */
export function agoText(v, now = Date.now()) {
  if (v === null || v === undefined || v === '') return '-'
  const t = typeof v === 'number' ? v : Date.parse(v)
  if (!Number.isFinite(t)) return String(v)
  const s = Math.round((now - t) / 1000)
  if (s < 0) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}

/** Wazuh rule level to the .qx-severity modifier (12+ critical, 7+ high, 4+ medium, 1+ low). */
export function levelSeverity(level) {
  const l = Number(level) || 0
  if (l >= 12) return 'critical'
  if (l >= 7) return 'high'
  if (l >= 4) return 'medium'
  if (l >= 1) return 'low'
  return 'info'
}

// ── Governance lifecycle (WAZ P11) ──────────────────────────────────────────
// Each Wazuh incident at or above the notify level links to ONE governance incident. These shape what the Incidents
// tab shows of it, in the same words as `quox wazuh incidents` / `quox monitoring incidents claim|status`.

/** Statuses a person can move a governance incident to (the CLI's MOVE_STATUSES; the collector validates too). */
export const GOV_MOVE_STATUSES = ['investigating', 'resolved', 'closed', 'false_positive']
/** Moving to one of these needs a resolution (what was done). */
export const GOV_NEEDS_RESOLUTION = new Set(['resolved', 'closed', 'false_positive'])
export const GOV_RESOLUTION_MAX = 500
// WAZ P12: 'assigned' = handed to a slot or agent, nobody started yet; still live.
const GOV_LIVE = new Set(['open', 'assigned', 'investigating'])

/** .qx-pill modifier for a governance status. */
export function govStatusPill(status) {
  if (status === 'open') return 'qx-pill--critical'
  if (status === 'assigned') return 'qx-pill--purple'
  if (status === 'investigating') return 'qx-pill--degraded'
  if (status === 'resolved' || status === 'closed') return 'qx-pill--online'
  if (status === 'false_positive') return 'qx-pill--info'
  return 'qx-pill--ghost'
}

/** The governance status words, as the CLI prints them ('false_positive' reads as 'false positive'). */
export function govStatusText(status) {
  if (!status) return 'status unavailable'
  return String(status).replace(/_/g, ' ')
}

/**
 * Who owns (claimed) the governance incident. assigned_to is a user id (or an email); `name` is the route's optional
 * assigned_to_name (display name). The name wins when present; otherwise an email shows as is and a long id is
 * shortened. The full assigned_to value is always in `title`.
 * @returns {{ text: string, title: string, claimed: boolean }}
 */
export function ownerLabel(assignedTo, name) {
  const v = assignedTo === null || assignedTo === undefined ? '' : String(assignedTo).trim()
  if (!v) return { text: 'unclaimed', title: 'Nobody has claimed this incident yet', claimed: false }
  // WAZ-11 (NEW-G): the route now adds assigned_to_name (display name, null when unresolvable); prefer it.
  const n = typeof name === 'string' ? name.trim() : ''
  if (n) return { text: n, title: v, claimed: true }
  if (v.includes('@') || v.length <= 14) return { text: v, title: v, claimed: true }
  return { text: `${v.slice(0, 10)}…`, title: v, claimed: true }
}

/** True when the governance incident is still live (open/assigned/investigating) and nobody has claimed it. */
export function canClaim(gov) {
  return !!(gov && gov.id && GOV_LIVE.has(gov.status) && !(gov.assigned_to && String(gov.assigned_to).trim()))
}

/** Statuses offered for a move from `current` (never the one it is already in). */
export function govMoveOptions(current) {
  return GOV_MOVE_STATUSES.filter((s) => s !== current)
}

/** The CLI's pre-flight check for `quox monitoring incidents status`: an error string, or null when it may be sent. */
export function govMoveError(status, resolution) {
  if (!GOV_MOVE_STATUSES.includes(status)) return `status must be one of: ${GOV_MOVE_STATUSES.join(', ')}`
  const r = typeof resolution === 'string' ? resolution.trim() : ''
  if (GOV_NEEDS_RESOLUTION.has(status) && !r) return `moving to ${govStatusText(status)} needs a resolution (what was done)`
  if (r.length > GOV_RESOLUTION_MAX) return `a resolution is at most ${GOV_RESOLUTION_MAX} characters (got ${r.length})`
  return null
}

const VERDICT_TEXT = { noise: 'noise', fix_needed: 'fix needed', security_event: 'security event' }
/** ARGUS's rule-based verdict: { verdict, text, pill, reasons } or null when not triaged. */
export function verdictView(triage) {
  if (!triage || typeof triage !== 'object' || !triage.verdict) return null
  const v = String(triage.verdict)
  const pill = v === 'security_event' ? 'qx-pill--critical' : v === 'fix_needed' ? 'qx-pill--degraded' : 'qx-pill--ghost'
  return { verdict: v, text: VERDICT_TEXT[v] || v.replace(/_/g, ' '), pill, reasons: Array.isArray(triage.reasons) ? triage.reasons.filter(Boolean).map(String) : [] }
}

/**
 * The ONE routing proposal ARGUS made from its verdict, and whether anyone acted on it. escalate is done once the
 * incident has a QuoxSecurity finding; diagnose is done once a diagnosis exists. A proposal never runs anything itself.
 * @returns {null | { action: string, text: string, state: 'proposed'|'done', stateText: string, command: string|null }}
 */
export function proposalView(i) {
  const p = i && i.proposal
  if (!p || typeof p !== 'object' || !p.proposed_action) return null
  const action = String(p.proposed_action)
  const text = action === 'escalate' ? 'Escalate to QuoxSecurity' : action === 'diagnose' ? 'Read-only diagnosis' : action
  let done = null
  if (action === 'escalate' && i.escalation && i.escalation.finding_id) done = `done: finding ${i.escalation.finding_id}`
  if (action === 'diagnose' && i.diagnosis && i.diagnosis.status) done = `done: diagnosis ${i.diagnosis.status}`
  return { action, text, state: done ? 'done' : 'proposed', stateText: done || 'proposed, not acted on', command: p.command || null }
}

/**
 * The route's quiet_still_open section (governance incidents still open/investigating after Wazuh went quiet).
 * unknown = the collector could not read the governance store (count null): say so, never show it as none.
 * @returns {{ label: string, rows: object[], unknown: boolean, error: string|null } | null} null = route did not send it
 */
export function quietSection(data) {
  const q = data && data.quiet_still_open && typeof data.quiet_still_open === 'object' ? data.quiet_still_open : null
  if (!q) return null
  const unknown = q.count === null
  return {
    label: q.label || 'Wazuh went quiet; still open in governance',
    rows: !unknown && Array.isArray(q.incidents) ? q.incidents : [],
    unknown,
    error: unknown ? (q.error || 'the collector could not read it') : null,
  }
}
