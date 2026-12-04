/**
 * Hand a Wazuh incident to QuoxSecurity (WAZ P7): `quox wazuh incidents escalate <id> [--engagement <id|name>]`.
 *
 * Reuses the engagement store, never its tables: the engagement is resolved with securityEngagementTools.resolveEngagement
 * (id or exact name, ONLY among the caller's org) or created with securityEngagement.createEngagement
 * (name wazuh-incident-<id>, environment_tier production, risk_ceiling passive: the engagement records an incident, it
 * authorises no scanning), and the finding is filed with securityFindings.createFinding (status candidate, as every
 * reported finding starts). The finding id is linked back onto the incident (wazuhAlerts.recordEscalation).
 *
 * Witnessed with the same intents the REST routes emit (quox.security.engagement.created when one is created,
 * quox.security.finding.reported) plus quox.wazuh.alert.escalated. The finding text carries rule, MITRE, agent, counts
 * and the diagnosis summary; it never carries the stored log line or the agent IP.
 *
 * Org scope: the incident and the engagement are both read with the caller's org; another org's id is not_found /
 * engagement_not_found and nothing is written.
 *
 * WAZ P12 routing R1 (VULCAN bars): with no engagement named, the finding goes to an OPEN engagement led by DRAGO
 * (security_lead: created_by agent:security_lead, status draft or active) in the SAME org, read only through
 * securityEngagement.listEngagements(orgId); another org's engagement is never a candidate. With none open no DRAGO
 * engagement is created: the per-incident record engagement above stays the finding's home and the result, the stored
 * link and the witness say escalation.engagement null, reason no_open_engagement. ATTEST-Q (findings_verifier) is then
 * asked ONCE to verify, given ids only, so it reads its own evidence (the incident store and the read-only diagnosis)
 * and records a verdict through the existing securityFindings.verifyFinding (verified_by agent:findings_verifier); with
 * no evidence it records unverified with the reason and the finding stays candidate. Routing and verification failures
 * are recorded on the link, never thrown: they never block the escalate.
 */

'use strict';

const securityEngagement = require('./securityEngagement.js');
const securityFindings = require('./securityFindings.js');
const { resolveEngagement } = require('./securityEngagementTools.js');

let _securityDb = null;
let _audit = () => {};
/** server.js passes the security.db handle (the same one the /api/v1/security routes use). */
function setSecurityDb(db) { _securityDb = db || null; }
function setAuditFn(fn) { _audit = typeof fn === 'function' ? fn : () => {}; }

const clip = (v, n) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n));
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

const DRAGO = 'security_lead';
const ATTEST_Q = 'findings_verifier';
const OPEN_ENGAGEMENT_STATUSES = Object.freeze(['draft', 'active']);

/** The newest open DRAGO-led engagement of THIS org, or null. Org-scoped read only (listEngagements(orgId)). */
function openDragoEngagement(orgId, deps) {
  const list = securityEngagement.listEngagements(orgId, deps) || [];
  return list.find((e) => e && e.org_id === orgId && e.created_by === `agent:${DRAGO}` && OPEN_ENGAGEMENT_STATUSES.includes(e.status)) || null;
}

/**
 * ATTEST-Q's default verification: given ids only, it reads its OWN evidence (the incident from the Wazuh store and
 * its stored read-only host diagnosis), never the finding or escalation text. Host checks that ran and flagged a
 * problem confirm through securityFindings.verifyFinding; anything less is unverified with the reason (absence of
 * corroboration is not a refutation). Returns { state, reason, evidence }.
 */
function attestQVerify({ orgId, findingId, incidentId }) {
  const deps = { db: _securityDb };
  const finding = securityFindings.getFinding(findingId, orgId, deps);
  if (!finding) return { state: 'unverified', reason: 'the finding could not be read back in this org' };
  const inc = require('./wazuhAlerts.js').getIncident(orgId, incidentId);
  if (!inc) return { state: 'unverified', reason: 'the incident could not be read back in this org' };
  const d = inc.diagnosis && typeof inc.diagnosis === 'object' ? inc.diagnosis : null;
  const checks = d && Array.isArray(d.checks) ? d.checks : [];
  const ran = checks.filter((c) => c && c.status === 'ran');
  const flagged = ran.filter((c) => c.ok === false).map((c) => clip(c.name, 40));
  const evidence = {
    incident_count: inc.count, incident_last_seen: inc.last_seen, diagnosis_status: d ? d.status || null : null,
    checks_ran: ran.map((c) => clip(c.name, 40)), checks_flagged: flagged,
  };
  if (!d) return { state: 'unverified', reason: 'no read-only diagnosis on the incident, so there is no independent host evidence', evidence };
  if (!ran.length) return { state: 'unverified', reason: `the read-only diagnosis (${clip(d.status, 30)}) ran no host check, so there is no independent host evidence`, evidence };
  if (!flagged.length) return { state: 'unverified', reason: `host checks ran (${evidence.checks_ran.join(', ')}) but none flagged a problem; not corroborated, not refuted`, evidence };
  const reason = `ATTEST-Q own read: incident ${inc.id} seen ${inc.count} time(s), last ${inc.last_seen}; read-only diagnosis ${clip(d.status, 30)}: host check(s) ${flagged.join(', ')} flagged a problem.`;
  securityFindings.verifyFinding(findingId, orgId, { verdict: 'confirmed', reason, verified_by: `agent:${ATTEST_Q}` }, deps);
  return { state: 'confirmed', reason, evidence };
}

let _verifier = null;
/** Test/server seam: replace ATTEST-Q's verification ({orgId, findingId, incidentId}) => {state, reason}. null = default. */
function setFindingVerifier(fn) { _verifier = typeof fn === 'function' ? fn : null; }

function runVerification(orgId, findingId, incidentId) {
  const at = new Date().toISOString();
  try {
    const r = (_verifier || attestQVerify)({ orgId, findingId, incidentId }) || {};
    const state = ['confirmed', 'refuted', 'unverified'].includes(r.state) ? r.state : 'unverified';
    return { state, reason: clip(r.reason || 'no reason given', 400), verifier: ATTEST_Q, at, ...(r.evidence ? { evidence: r.evidence } : {}) };
  } catch (err) {
    console.warn('[wazuh-escalate] ATTEST-Q verification failed:', err && err.message);
    return { state: 'error', reason: clip(`verification failed: ${(err && err.message) || err}`, 400), verifier: ATTEST_Q, at };
  }
}

/** Wazuh rule level -> QuoxSecurity severity. */
function severityForLevel(level) {
  const l = Number(level);
  if (l >= 15) return 'critical';
  if (l >= 12) return 'high';
  if (l >= 7) return 'medium';
  if (l >= 4) return 'low';
  return 'info';
}

function envelope(orgId, actor, intent, payload) {
  try {
    _audit({
      v: '1', ts: new Date().toISOString(), type: 'event', from: actor ? `human.${actor}` : 'human.unknown',
      to: intent.startsWith('quox.security.') ? 'agent.security-lead' : 'audit.wazuh', intent,
      corr: `WAZUH_ESCALATE_${payload.incident_id || ''}_${Date.now()}`, reply_to: null,
      payload: { org_id: orgId, ...payload }, priority: 'normal', org_id: orgId,
    });
  } catch (err) { console.error('[wazuh-escalate] envelope failed:', err && err.message); }
}

function findingText(inc) {
  const lines = [
    `Wazuh rule ${inc.rule_id} (level ${inc.level}) fired on agent ${inc.agent_name} (agent ${inc.agent_id}): ${clip(inc.rule_description, 300)}`,
    `Seen ${inc.count} time(s), first ${inc.first_seen}, last ${inc.last_seen}.`,
  ];
  const mitre = [...(inc.mitre_ids || []), ...(inc.mitre_tactics || [])];
  if (mitre.length) lines.push(`MITRE ATT&CK: ${mitre.join(', ')}`);
  if ((inc.rule_groups || []).length) lines.push(`Rule groups: ${inc.rule_groups.join(', ')}`);
  if (inc.location) lines.push(`Source: ${clip(inc.location, 200)}`);
  if (inc.diagnosis && inc.diagnosis.summary) lines.push(`Read-only diagnosis (${inc.diagnosis.status}): ${clip(inc.diagnosis.summary, 400)}`);
  if (inc.suppressed) lines.push(`The inbox alert was suppressed: ${inc.suppressed.reason}.`);
  lines.push(`Quox incident ${inc.id}: quox wazuh incidents show ${inc.id}`);
  return lines.join('\n');
}

/**
 * @returns {{engagement, created_engagement:boolean, finding, incident}}
 * @throws {code:'not_found'|'engagement_not_found'|'already_escalated'|'store_unavailable'|'invalid_input'}
 */
function escalateIncident(orgId, incidentId, { engagementId, actor, userId } = {}) {
  if (!orgId) throw fail('org_required', 'organisation required');
  if (!_securityDb) throw fail('store_unavailable', 'the QuoxSecurity engagement store is not available on this collector');
  const alerts = require('./wazuhAlerts.js');
  const inc = alerts.getIncident(orgId, incidentId);
  if (!inc) throw fail('not_found', 'incident not found');
  if (inc.escalation && inc.escalation.finding_id) throw fail('already_escalated', `incident already escalated as finding ${inc.escalation.finding_id}`, { escalation: inc.escalation });

  const deps = { db: _securityDb };
  let engagement = null;
  let created = false;
  let routing = null;
  if (engagementId !== undefined && engagementId !== null && String(engagementId).trim()) {
    const r = resolveEngagement(String(engagementId).trim(), orgId, deps);
    if (!r.engagement) throw fail(r.matches ? 'invalid_input' : 'engagement_not_found', r.note || 'engagement not found', r.matches ? { matches: r.matches } : {});
    engagement = r.engagement;
    routing = { engagement: { id: r.engagement.id, name: r.engagement.name, led_by: r.engagement.created_by === `agent:${DRAGO}` ? DRAGO : null }, reason: 'named_engagement' };
  } else {
    try {
      const open = openDragoEngagement(orgId, deps);
      if (open) {
        engagement = open;
        routing = { engagement: { id: open.id, name: open.name, led_by: DRAGO }, reason: 'open_engagement' };
      } else routing = { engagement: null, reason: 'no_open_engagement' };
    } catch (err) {
      console.warn('[wazuh-escalate] open DRAGO engagement lookup failed:', err && err.message);
      routing = { engagement: null, reason: 'engagement_lookup_failed' };
    }
  }
  if (!engagement) {
    engagement = securityEngagement.createEngagement({
      org_id: orgId, name: `wazuh-incident-${inc.id}`, environment_tier: 'production', risk_ceiling: 'passive',
      created_by: userId || actor || null,
    }, deps);
    created = true;
    envelope(orgId, actor, 'quox.security.engagement.created', { engagement_id: engagement.id, environment_tier: engagement.environment_tier, risk_ceiling: engagement.risk_ceiling, incident_id: inc.id, source: 'wazuh' });
  }

  const finding = securityFindings.createFinding({
    engagement_id: engagement.id, org_id: orgId, target_value: inc.agent_name || `wazuh-agent-${inc.agent_id}`,
    title: clip(`Wazuh L${inc.level} rule ${inc.rule_id} on ${inc.agent_name}: ${inc.rule_description}`, 200),
    description: findingText(inc), severity: severityForLevel(inc.level),
    reported_by: userId ? `user:${userId}` : (actor ? `user:${actor}` : null),
  }, deps);
  envelope(orgId, actor, 'quox.security.finding.reported', { engagement_id: engagement.id, finding_id: finding.id, severity: finding.severity, incident_id: inc.id, source: 'wazuh' });

  // R1: ATTEST-Q verifies from its own reads (ids only); never throws into the escalate.
  const verification = runVerification(orgId, finding.id, inc.id);
  const verificationShown = verification;
  const link = {
    engagement_id: engagement.id, engagement_name: engagement.name, finding_id: finding.id, severity: finding.severity, created_engagement: created,
    escalated_at: new Date().toISOString(), escalated_by: actor || null,
    engagement: routing.engagement, engagement_reason: routing.reason, verification: verificationShown,
  };
  const updated = alerts.recordEscalation(orgId, inc.id, link);
  envelope(orgId, actor, 'quox.wazuh.alert.escalated', {
    incident_id: inc.id, rule_id: inc.rule_id, level: inc.level, agent_name: inc.agent_name, engagement_id: engagement.id, finding_id: finding.id, created_engagement: created,
    engagement: routing.engagement, engagement_reason: routing.reason, verification: { state: verification.state, verifier: ATTEST_Q },
  });
  // WAZ-10: the escalation teaches QuoxMind (rule only).
  require('./wazuhWisdom.js').observe('quox.wazuh.alert.escalated', { orgId }, { rule_id: inc.rule_id, level: inc.level });
  const findingNow = securityFindings.getFinding(finding.id, orgId, deps) || finding;
  return {
    engagement: { id: engagement.id, name: engagement.name, status: engagement.status }, created_engagement: created, finding: findingNow, incident: updated,
    escalation: { engagement: routing.engagement, reason: routing.reason, verification: verificationShown },
  };
}

module.exports = { escalateIncident, severityForLevel, setSecurityDb, setAuditFn, findingText, setFindingVerifier, attestQVerify, openDragoEngagement };
