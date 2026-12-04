/**
 * WAZ P11 slice 1a: a Wazuh incident at or above the org's notify level opens (or links) ONE governance incident
 * (lib/governanceIncidents.js), so it gets the shared lifecycle (status, assigned_to, SIEM webhooks, ticket dispatch)
 * instead of a parallel one. Called from lib/wazuhAlerts.js at the points that notify: an incident OPENING at/above
 * the notify level, and a repeat that REACHES it (or whose earlier link failed).
 *
 * Governance row: incident_type 'wazuh_alert', org_id of the wazuh incident, corr `wazuh:<wazuh incident id>` (the
 * store's dedup_key hashes org + corr + type, so a retry or repeat returns the same row and never makes a second one),
 * severity from the rule level (SEVERITY_MAP), status 'open', a plain title (level, agent name, rule description),
 * and context_json pointing back at the wazuh incident. No log line, no agent IP, no raw payload.
 *
 * Severity map, matched to the governance store's semantics: 'critical' is the tier that fires the tripwire call
 * (governanceIncidents.createIncident), so it is reserved for Wazuh level 15+ (Wazuh: severe attack, no false
 * positives); 12-14 ("high importance event", the default notify level) is 'high', the same tier as an L1 identity
 * failure; 7-11 is 'medium' (the tier of an ordinary policy denial, reached only when an org lowers its notify level);
 * anything lower is 'low'. 'info' is never used: an incident that pages is never informational.
 *
 * Best effort: every failure is logged with the [wazuh-gov-link] tag and returned as { ok:false }; nothing throws.
 * Verify-to-close (slice 1c, lib/wazuhAlerts.js verifyOnQuietClose / reopenOnRepeat): a quiet close moves a 'resolved'
 * governance incident to 'closed'; a repeat reopens a 'resolved' or 'closed' one. Any other status is left alone.
 */

'use strict';

const governance = require('./governanceIncidents.js');

const INCIDENT_TYPE = 'wazuh_alert';
const SEVERITY_MAP = Object.freeze([
  Object.freeze({ min: 15, severity: 'critical' }),
  Object.freeze({ min: 12, severity: 'high' }),
  Object.freeze({ min: 7, severity: 'medium' }),
  Object.freeze({ min: 0, severity: 'low' }),
]);
const TAG = '[wazuh-gov-link]';

const corrFor = (wazuhIncidentId) => `wazuh:${wazuhIncidentId}`;
const clip = (v, n) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n));

function severityForLevel(level) {
  const n = Number(level);
  const lvl = Number.isFinite(n) ? n : 0;
  for (const s of SEVERITY_MAP) if (lvl >= s.min) return s.severity;
  return 'low';
}

/**
 * Open or link the governance incident for one wazuh incident (the shaped row from wazuhAlerts).
 * deps: { db (voltDb, required), createIncident?, onCreated?(governanceIncident) }.
 * Returns { ok:true, governance_incident_id, created, status } or { ok:false, error }.
 */
function linkIncident(orgId, wazuhIncident, deps = {}) {
  try {
    const db = deps && deps.db;
    if (!db) return fail('no governance store');
    if (typeof orgId !== 'string' || !orgId) return fail('org required');
    if (!wazuhIncident || typeof wazuhIncident !== 'object' || !wazuhIncident.id) return fail('wazuh incident required');
    const corr = corrFor(wazuhIncident.id);

    // Org isolation: the store's dedup key includes the org now, so a colliding corr in another org makes a separate
    // row rather than writing into theirs. Rows keyed before that change still carry the old (org-less) key, so this
    // stays as belt and braces: refuse BEFORE any write if a row with this corr belongs to someone else.
    const foreign = db.prepare('SELECT org_id FROM governance_incidents WHERE corr = ? AND incident_type = ? AND org_id != ? LIMIT 1').get(corr, INCIDENT_TYPE, orgId);
    if (foreign) return fail('org mismatch on corr, not linked');

    // WAZ-11 (audit 3, NEW-1): ONE governance incident per org + rule + agent while it is being worked. A repeat after
    // a quiet close opens a new Wazuh incident; if this org already has an open, assigned or investigating wazuh_alert governance
    // incident for the same rule on the same agent, the new Wazuh incident JOINS it (its id is recorded on that row's
    // context) instead of opening a second. Resolved / closed / false_positive ones are not joined (a fresh incident
    // opens, as before). A retry for this same Wazuh incident keeps the store's own dedup (its corr row exists).
    // CVE grouping (owner ask 2026-11-13, 17 governance incidents that were one CVE): an alert that carries a CVE joins
    // this org's open/assigned/investigating incident for the same rule + CVE on ANY agent, and its host is listed on that row
    // (context_json.hosts). Alerts without a CVE keep the rule + agent join.
    const joined = wazuhIncident.cve
      ? joinOpenForRuleCve(db, orgId, wazuhIncident, corr)
      : joinOpenForRuleAgent(db, orgId, wazuhIncident, corr);
    if (joined) return joined;

    const create = typeof deps.createIncident === 'function' ? deps.createIncident : governance.createIncident;
    const level = Number(wazuhIncident.level) || 0;
    const agent = clip(wazuhIncident.agent_name || `agent ${wazuhIncident.agent_id || '?'}`, 120);
    const rule = clip(wazuhIncident.rule_description || `Wazuh rule ${wazuhIncident.rule_id || '?'}`, 200);
    const g = create(db, {
      org_id: orgId,
      incident_type: INCIDENT_TYPE,
      severity: severityForLevel(level),
      status: 'open',
      corr,
      title: clip(`Wazuh level ${level} on ${agent}: ${rule}`, 300),
      description: `Wazuh rule ${clip(wazuhIncident.rule_id, 20)} (level ${level}) on ${agent}. Wazuh incident ${wazuhIncident.id}: quox wazuh incidents show ${wazuhIncident.id}`,
      context_json: {
        source: 'wazuh',
        wazuh_incident_id: wazuhIncident.id,
        rule_id: wazuhIncident.rule_id || null,
        level,
        agent_id: wazuhIncident.agent_id || null,
        agent_name: wazuhIncident.agent_name || null,
        mitre_ids: Array.isArray(wazuhIncident.mitre_ids) ? wazuhIncident.mitre_ids.slice(0, 12) : [],
        ...(wazuhIncident.cve ? { cve: String(wazuhIncident.cve), hosts: [hostOf(wazuhIncident)], host_count: 1 } : {}),
      },
    });
    if (!g || !g.id) return fail('governance store returned no incident');
    if (g.org_id !== orgId) return fail('org mismatch on stored incident, not linked');
    if (g._inserted && typeof deps.onCreated === 'function') {
      try { deps.onCreated(g); } catch (err) { console.warn(`${TAG} onCreated side effect failed (link kept):`, err && err.message); }
    }
    return { ok: true, governance_incident_id: g.id, created: !!g._inserted, status: g.status };
  } catch (err) {
    return fail(err && err.message);
  }
}

// WAZ P12: 'assigned' (handed on, not started) is live too, so a repeat joins it.
const JOIN_STATUSES = Object.freeze(['open', 'assigned', 'investigating']);
const JOIN_MAX_IDS = 50;

/**
 * WAZ-11: this org's open/assigned/investigating wazuh_alert governance incident for the same rule + agent (oldest first), with
 * the new Wazuh incident id appended to context_json.wazuh_incident_ids (bounded). Org checked on the read AND the
 * write. updated_at is left alone: the lifecycle (status, owner) did not change. Returns the link result, or null when
 * there is nothing to join (or the row for this Wazuh incident's own corr already exists).
 */
function joinOpenForRuleAgent(db, orgId, wazuhIncident, corr) {
  const ruleId = wazuhIncident.rule_id == null ? '' : String(wazuhIncident.rule_id);
  const agentId = wazuhIncident.agent_id == null ? '' : String(wazuhIncident.agent_id);
  if (!ruleId || !agentId) return null;
  const own = db.prepare('SELECT id FROM governance_incidents WHERE corr = ? AND incident_type = ? AND org_id = ? LIMIT 1').get(corr, INCIDENT_TYPE, orgId);
  if (own) return null;
  const rows = db.prepare(`SELECT id, org_id, status, context_json FROM governance_incidents
      WHERE org_id = ? AND incident_type = ? AND status IN (${JOIN_STATUSES.map(() => '?').join(',')}) ORDER BY created_at ASC, id ASC`)
    .all(orgId, INCIDENT_TYPE, ...JOIN_STATUSES);
  for (const r of rows) {
    let ctx;
    try { ctx = JSON.parse(r.context_json || '{}') || {}; } catch { continue; }
    if (String(ctx.rule_id ?? '') !== ruleId || String(ctx.agent_id ?? '') !== agentId) continue;
    const ids = Array.isArray(ctx.wazuh_incident_ids) ? ctx.wazuh_incident_ids.slice() : (ctx.wazuh_incident_id ? [ctx.wazuh_incident_id] : []);
    if (!ids.includes(wazuhIncident.id)) ids.push(wazuhIncident.id);
    const next = { ...ctx, wazuh_incident_ids: ids.slice(-JOIN_MAX_IDS) };
    const w = db.prepare('UPDATE governance_incidents SET context_json = ? WHERE id = ? AND org_id = ?').run(JSON.stringify(next), r.id, orgId);
    if (!w.changes) return null;
    return { ok: true, governance_incident_id: r.id, created: false, joined: true, status: r.status };
  }
  return null;
}

const JOIN_MAX_HOSTS = 500;
const hostOf = (w) => ({ agent_id: w.agent_id == null ? null : String(w.agent_id), agent_name: w.agent_name == null ? null : clip(w.agent_name, 120) });

/** This org's open/assigned/investigating wazuh_alert governance rows (oldest first) with parsed context. Org in the WHERE. */
function openRows(db, orgId) {
  const rows = db.prepare(`SELECT id, org_id, status, context_json FROM governance_incidents
      WHERE org_id = ? AND incident_type = ? AND status IN (${JOIN_STATUSES.map(() => '?').join(',')}) ORDER BY created_at ASC, id ASC`)
    .all(orgId, INCIDENT_TYPE, ...JOIN_STATUSES);
  const out = [];
  for (const r of rows) {
    try { out.push({ ...r, ctx: JSON.parse(r.context_json || '{}') || {} }); } catch { /* unreadable context: never joined */ }
  }
  return out;
}

/** The id of this org's open/assigned/investigating wazuh_alert governance incident for rule + CVE, or null. Read only. */
function openForRuleCve(db, orgId, ruleId, cve) {
  if (!db || !orgId || ruleId == null || ruleId === '' || !cve) return null;
  const rid = String(ruleId);
  const c = String(cve).toUpperCase();
  const hit = openRows(db, orgId).find((r) => String(r.ctx.rule_id ?? '') === rid && String(r.ctx.cve ?? '').toUpperCase() === c);
  return hit ? hit.id : null;
}

/**
 * CVE grouping: this org's open/assigned/investigating wazuh_alert governance incident for the same rule + CVE (any agent,
 * oldest first). The new Wazuh incident id is appended to context_json.wazuh_incident_ids (bounded) and its host to
 * context_json.hosts (deduped on agent_id, bounded), with host_count kept in step. The title is left alone (the store
 * has no title update path); the count lives in context. Org checked on the read AND the write. Returns the link
 * result, or null when there is nothing to join (or the row for this Wazuh incident's own corr already exists).
 */
function joinOpenForRuleCve(db, orgId, wazuhIncident, corr) {
  const ruleId = wazuhIncident.rule_id == null ? '' : String(wazuhIncident.rule_id);
  const cve = String(wazuhIncident.cve || '').toUpperCase();
  if (!ruleId || !cve) return null;
  const own = db.prepare('SELECT id FROM governance_incidents WHERE corr = ? AND incident_type = ? AND org_id = ? LIMIT 1').get(corr, INCIDENT_TYPE, orgId);
  if (own) return null;
  const r = openRows(db, orgId).find((x) => String(x.ctx.rule_id ?? '') === ruleId && String(x.ctx.cve ?? '').toUpperCase() === cve);
  if (!r) return null;
  const ctx = r.ctx;
  const ids = Array.isArray(ctx.wazuh_incident_ids) ? ctx.wazuh_incident_ids.slice() : (ctx.wazuh_incident_id ? [ctx.wazuh_incident_id] : []);
  if (!ids.includes(wazuhIncident.id)) ids.push(wazuhIncident.id);
  const hosts = Array.isArray(ctx.hosts) ? ctx.hosts.slice() : (ctx.agent_id != null ? [{ agent_id: String(ctx.agent_id), agent_name: ctx.agent_name ?? null }] : []);
  const h = hostOf(wazuhIncident);
  if (h.agent_id != null && !hosts.some((x) => x && String(x.agent_id) === h.agent_id) && hosts.length < JOIN_MAX_HOSTS) hosts.push(h);
  const next = { ...ctx, wazuh_incident_ids: ids.slice(-JOIN_MAX_IDS), hosts, host_count: hosts.length };
  const w = db.prepare('UPDATE governance_incidents SET context_json = ? WHERE id = ? AND org_id = ?').run(JSON.stringify(next), r.id, orgId);
  if (!w.changes) return null;
  return { ok: true, governance_incident_id: r.id, created: false, joined: true, status: r.status, cve, host_count: hosts.length };
}

/** true when this org's governance incident was opened by ANOTHER Wazuh incident (this one joined it). */
function isJoinedLink(db, orgId, wazuhIncidentId, governanceIncidentId) {
  if (!db || !orgId || !wazuhIncidentId || !governanceIncidentId) return false;
  try {
    const r = db.prepare('SELECT corr FROM governance_incidents WHERE id = ? AND org_id = ?').get(String(governanceIncidentId), orgId);
    return !!r && r.corr !== corrFor(wazuhIncidentId);
  } catch { return false; }
}

function fail(error) {
  console.warn(`${TAG} not linked:`, error);
  return { ok: false, error: String(error || 'unknown') };
}

/** { id, status, severity } of this org's governance incident, or null (other org, missing row, no table). */
function governanceSummary(db, orgId, governanceIncidentId) {
  if (!db || !orgId || !governanceIncidentId) return null;
  try {
    const r = db.prepare('SELECT id, status, severity FROM governance_incidents WHERE id = ? AND org_id = ?').get(String(governanceIncidentId), orgId);
    return r ? { id: r.id, status: r.status, severity: r.severity } : null;
  } catch { return null; }
}

/** WAZ-11: who the linked governance incident is assigned to (this org's only). undefined = no such row; null = unassigned. */
function governanceAssignee(db, orgId, governanceIncidentId) {
  if (!db || !orgId || !governanceIncidentId) return undefined;
  try {
    const r = db.prepare('SELECT assigned_to FROM governance_incidents WHERE id = ? AND org_id = ?').get(String(governanceIncidentId), orgId);
    return r ? (r.assigned_to || null) : undefined;
  } catch { return undefined; }
}

/**
 * WAZ-11 (audit batch 5, N3): the governance row's `escalated` flag, which for a wazuh_alert incident means
 * "escalated as UNOWNED" (an inbox item + a LUCID ask because nobody claimed it), never "sent to QuoxSecurity".
 * true/false for this org's row; null = no such row (other org, missing, no table).
 */
function governanceUnownedEscalated(db, orgId, governanceIncidentId) {
  if (!db || !orgId || !governanceIncidentId) return null;
  try {
    const r = db.prepare('SELECT escalated FROM governance_incidents WHERE id = ? AND org_id = ?').get(String(governanceIncidentId), orgId);
    return r ? r.escalated === 1 : null;
  } catch { return null; }
}

module.exports = { linkIncident, JOIN_STATUSES, openForRuleCve, isJoinedLink, JOIN_MAX_HOSTS, governanceSummary, governanceAssignee, governanceUnownedEscalated, severityForLevel, corrFor, SEVERITY_MAP, INCIDENT_TYPE };
