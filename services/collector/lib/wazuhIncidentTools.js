'use strict';
/**
 * WAZ-11: ARGUS reads the Wazuh incident loop. wazuh_incidents (list, open by default) and wazuh_incident_get (one by id)
 * read the SAME store as the CLI's `quox wazuh incidents` / `show` route (wazuhAlerts.listIncidents / getIncident), in
 * process. Org comes from ctx only; read-only (no approval). The shape is a whitelist: no stored log line, no agent
 * address, no intake context snapshot (only the validated log path and a strictly parsed dpkg package, see dpkgOf). Each incident carries its open/closed state, rule, level, MITRE, agent, count,
 * first/last seen, ARGUS's rule-based triage verdict + reasons, and the linked governance incident (id, status, severity,
 * assigned_to), and the routing proposal made from the verdict (verdict, proposed_action, command; WAZ-11). The
 * diagnosis and escalation states are what follows it.
 */

const MAX_LIMIT = 200;
// WAZ P12: a Wazuh incident id as wazuhAlerts mints it (WINC_<base36 time>_<hex>), bounded; nothing else is diagnosed.
const INCIDENT_ID_RE = /^WINC_[A-Za-z0-9_]{1,60}$/;

// WAZ-11 (audit batch 5, NEW-C): ARGUS once told a user to run `quox wazuh incidents claim`, which does not exist.
// Claim and status act on the GOVERNANCE incident (shared lifecycle), so every result carries the literal commands.
const CLAIM_CMD = (gid) => `quox monitoring incidents claim ${gid}`;
const STATUS_CMD = (gid) => `quox monitoring incidents status ${gid} <investigating|resolved|closed|false_positive> --resolution "<what was done>"`;
const HOW_TO_CLAIM = 'Claim or move a Wazuh incident through its governance incident id (governance_incident_id, not the WINC_ id): '
  + 'quox monitoring incidents claim <governance incident id>, or quox monitoring incidents status <governance incident id> <investigating|resolved|closed|false_positive> --resolution "<what was done>". '
  + 'Quote these commands exactly; there is no `quox wazuh incidents claim`.';
const CLAIM_DESC = ' To claim one: quox monitoring incidents claim <governance incident id> (there is no `quox wazuh incidents claim`).';
// WAZ-11 (audit batch 5, N3): two different "escalated"s, labelled apart. unowned-escalated = the governance incident
// was escalated because nobody claimed it (inbox item + LUCID ask); sent to QuoxSecurity = filed as a finding.
function escalationLabels(i) {
  const fnd = i.escalation && typeof i.escalation === 'object' && i.escalation.finding_id ? i.escalation.finding_id : null;
  const u = i.governance_unowned_escalated;
  return {
    unowned: u === true ? 'unowned-escalated' : (u === false ? 'not unowned-escalated' : 'no governance incident'),
    quoxsecurity: fnd ? `sent to QuoxSecurity (${fnd})` : 'not sent to QuoxSecurity',
  };
}
function slotOutcome(r) {
  if (!r || typeof r !== 'object' || !r.slot || !r.outcome) return null;
  return { slot: String(r.slot), outcome: String(r.outcome), reason: r.reason ? String(r.reason) : null, at: r.at || null };
}
const nextSteps = (gid) => (gid ? { claim: CLAIM_CMD(gid), set_status: STATUS_CMD(gid) } : null);

// chatgen7-wazuh-incident-dpkg-detail (2026-11-16): "which package, which log" needs two facts from the stored log line,
// which is attacker-writable and never reaches the model. Only VALIDATED structured fields leave: the log path when it is
// a plain absolute path, and a dpkg.log line parsed with strict character sets. Anything else is null, never the text.
const LOCATION_RE = /^\/[A-Za-z0-9._/-]{1,199}$/;
const DPKG_LINE_RE = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d (?:(status) (installed|half-installed|half-configured|unpacked|config-files|not-installed|triggers-awaited|triggers-pending)|(install|upgrade|remove|purge|configure|trigproc)) ([a-z0-9][a-z0-9+.-]{0,99})(?::([a-z0-9-]{1,20}))? ((?:[0-9][A-Za-z0-9.+~:-]{0,79})|<none>)(?: ((?:[0-9][A-Za-z0-9.+~:-]{0,79})|<none>))?$/;
function safeLocation(loc) { return typeof loc === 'string' && LOCATION_RE.test(loc) && !loc.includes('..') ? loc : null; }
function dpkgOf(i) {
  const loc = safeLocation(i.location);
  if (!loc || !/(?:^|\/)dpkg\.log$/.test(loc) || typeof i.log_snippet !== 'string') return null;
  const m = DPKG_LINE_RE.exec(i.log_snippet.trim());
  if (!m) return null;
  const action = m[1] || m[3];
  // status lines carry one version; install/upgrade/remove carry old then new, so the new one (or the old on remove).
  const version = m[1] ? m[6] : (m[7] && m[7] !== '<none>' ? m[7] : m[6]);
  return { action, state: m[2] || null, package: m[4], arch: m[5] || null, version: version === '<none>' ? null : version };
}

function shape(orgId, i, assignee) {
  const g = i.governance_incident ? { ...i.governance_incident, assigned_to: assignee(orgId, i.governance_incident.id) ?? null } : null;
  const t = i.triage && typeof i.triage === 'object' ? { verdict: i.triage.verdict || null, reasons: Array.isArray(i.triage.reasons) ? i.triage.reasons : [], version: i.triage.version, at: i.triage.at } : null;
  const d = i.diagnosis && typeof i.diagnosis === 'object' ? { status: i.diagnosis.status, summary: i.diagnosis.summary, trigger: i.diagnosis.trigger || i.diagnosis.mode, created_at: i.diagnosis.created_at } : null;
  const p = i.proposal && typeof i.proposal === 'object' && i.proposal.proposed_action
    ? Object.fromEntries(['verdict', 'proposed_action', 'command', 'at'].filter((k) => i.proposal[k] != null).map((k) => [k, i.proposal[k]])) : null;
  // WAZ P12 R2: the package-upgrade proposal (charset-validated values only) and, once run, its receipt.
  const pp = i.patch_proposal && typeof i.patch_proposal === 'object' && i.patch_proposal.cve
    ? Object.fromEntries(['cve', 'package', 'from', 'to', 'argv', 'host', 'approval_id', 'reason', 'status', 'at', 'receipt'].filter((k) => i.patch_proposal[k] !== undefined).map((k) => [k, i.patch_proposal[k]])) : null;
  const e = i.escalation && typeof i.escalation === 'object' && i.escalation.finding_id ? {
    finding_id: i.escalation.finding_id, engagement_id: i.escalation.engagement_id, engagement_name: i.escalation.engagement_name,
    // WAZ P12 R1: the open DRAGO engagement it was routed to (null = none open, see engagement_reason) and ATTEST-Q's verification.
    ...('engagement' in i.escalation ? { engagement: i.escalation.engagement, engagement_reason: i.escalation.engagement_reason || null } : {}),
    ...(i.escalation.verification ? { verification: i.escalation.verification } : {}),
  } : null;
  return {
    id: i.id, open: i.open, state: i.open ? 'open' : 'closed',
    rule_id: i.rule_id, level: i.level, rule_description: i.rule_description, rule_groups: i.rule_groups,
    mitre_ids: i.mitre_ids, mitre_techniques: i.mitre_techniques, mitre_tactics: i.mitre_tactics,
    agent_id: i.agent_id, agent_name: i.agent_name,
    location: safeLocation(i.location), dpkg: dpkgOf(i),
    count: i.count, first_seen: i.first_seen, last_seen: i.last_seen, notified: i.notified,
    suppressed: i.suppressed && i.suppressed.reason ? { reason: i.suppressed.reason } : null,
    closed_at: i.closed_at, close_reason: i.close_reason, closed_by: i.closed_by,
    triage: t,
    proposal: p,
    patch_proposal: pp,
    governance_incident_id: i.governance_incident_id, governance_incident: g,
    diagnosis: d, escalation: e,
    unowned_escalated: typeof i.governance_unowned_escalated === 'boolean' ? i.governance_unowned_escalated : null,
    // WAZ P12: the unowned escalation's slot post (WAZUH_UNOWNED_ESCALATE_SLOT): slot name + posted|skipped|failed (+ reason).
    unowned_escalation_slot: slotOutcome(i.unowned_escalation_slot),
    escalation_labels: escalationLabels(i),
    next_steps: nextSteps(i.governance_incident_id),
  };
}

function storeFail(err) {
  return { success: false, error: 'wazuh_incident_store_unavailable', message: String((err && err.message) || err).slice(0, 200) };
}

const WAZUH_INCIDENT_TOOLS = {
  wazuh_incidents: {
    name: 'wazuh_incidents',
    description: "List this organisation's Wazuh incidents (Wazuh alerts that became Quox incidents, one per rule and agent): OPEN ones by default, or closed too with include_closed. Each has its rule, level, MITRE ids, agent, count, first and last seen, ARGUS's triage verdict (noise / fix_needed / security_event) with reasons, the linked governance incident (id, status, severity, assigned_to) with assigned_to_name (the owner's display name, null when unclaimed or unknown) and any diagnosis or escalation. Two different escalations, never mix them: escalation / escalation_labels.quoxsecurity = sent to QuoxSecurity as a finding (FND_...); unowned_escalated / escalation_labels.unowned = the governance incident was escalated because nobody claimed it (inbox item + LUCID ask); unowned_escalation_slot = the org slot that escalation also posted to (slot, outcome posted|skipped|failed, reason), null when no slot was configured. Also quiet_still_open: governance incidents still open, assigned or investigating after their Wazuh side went quiet (count them as still open). The answer to 'which Wazuh incidents are open'. Same data as `quox wazuh incidents`. Read-only." + CLAIM_DESC,
    input_schema: {
      type: 'object',
      properties: {
        include_closed: { type: 'boolean', description: 'Also list closed incidents (default false: open only)' },
        since: { type: 'string', description: 'Only incidents last seen within this window (30m, 24h, 7d) or since an ISO time' },
        limit: { type: 'number', description: `Max incidents (default 50, capped at ${MAX_LIMIT})` },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, error: 'No organization context' };
      const alerts = require('./wazuhAlerts.js');
      if (input?.since !== undefined && input.since !== null && input.since !== '' && alerts.parseSince(input.since) === undefined) {
        return { success: false, error: 'bad_input', message: 'since must be an ISO time or a duration like 30m, 24h, 7d' };
      }
      try {
        const open = !input?.include_closed;
        const list = alerts.listIncidents(orgId, { open, since: input?.since, limit: input?.limit });
        const shaped = list.map((i) => shape(orgId, i, alerts.governanceAssignee));
        // WAZ-11: governance incidents still open/assigned/investigating after their Wazuh side closed, labelled, so an "is anything
        // open" answer counts them too (the open Wazuh list alone hides them). Same section as the CLI route.
        const section = alerts.quietStillOpenSection(orgId);
        // WAZ-11 (NEW-G): owner display name beside the id (null = unclaimed or unresolvable), same as the route.
        const named = await alerts.withOwnerNames(orgId, shaped, section.incidents || []);
        const incidents = named.incidents;
        const quiet = { ...section, incidents: named.quiet.map((q) => ({ ...q, next_steps: nextSteps(q.id) })) };
        const base = incidents.length ? 'One in full: wazuh_incident_get with its id.' : (open ? 'No open Wazuh incidents. Pass include_closed for closed ones.' : 'No Wazuh incidents recorded for this organisation.');
        const quietHint = quiet.count ? ` Also ${quiet.count} governance incident${quiet.count === 1 ? '' : 's'} where ${quiet.label} (quiet_still_open): report them as still open; claim with quox monitoring incidents claim <governance incident id> (its next_steps.claim).` : '';
        return { success: true, scope: open ? 'open' : 'all', incidents, total: incidents.length, open_count: incidents.filter((i) => i.open).length,
          quiet_still_open: quiet, how_to_claim: HOW_TO_CLAIM, hint: base + quietHint };
      } catch (err) { return storeFail(err); }
    },
  },

  wazuh_incident_get: {
    name: 'wazuh_incident_get',
    description: "One Wazuh incident of this organisation by id (WINC_...), open or closed: rule, level, MITRE, agent, count, first and last seen, the log file it came from (location) and, for a dpkg incident, the package (dpkg: package, arch, version, state), ARGUS's triage verdict and reasons, model_opinion (optional, off by default: a model's second opinion from the log text, labelled 'model opinion, from log text'; never replaces the verdict), the linked governance incident (id, status, severity, assigned_to) with assigned_to_name (the owner's display name, null when unclaimed or unknown), diagnosis and escalation (escalation_labels: unowned-escalated means nobody claimed it, sent to QuoxSecurity means filed as a finding; two different things), and how it was closed. For a noise verdict, suppression_proposal: a PROPOSED Wazuh rule (rule_xml, caveats) a person reviews and applies themselves; Quox never applies it (null for any other verdict). Same data as `quox wazuh incidents show <id>`. Read-only." + CLAIM_DESC,
    input_schema: { type: 'object', properties: { id: { type: 'string', description: 'Incident id from wazuh_incidents (e.g. WINC_...)' } }, required: ['id'] },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, error: 'No organization context' };
      const id = typeof input?.id === 'string' ? input.id.trim() : '';
      if (!id) return { success: false, error: 'bad_input', message: 'id is required (from wazuh_incidents)' };
      const alerts = require('./wazuhAlerts.js');
      try {
        const inc = alerts.getIncident(orgId, id);
        if (!inc) return { success: false, error: 'wazuh_incident_not_found', message: `No Wazuh incident ${id.slice(0, 80)} in this organisation. List them with wazuh_incidents.` };
        const named = await alerts.withOwnerNames(orgId, [shape(orgId, inc, alerts.governanceAssignee)]);
        // WAZ P12: the same proposed suppression rule as the route (noise only, null otherwise); never applied by Quox.
        const suppression_proposal = require('./wazuhSuppressionProposal.js').proposeSuppression(inc, inc.triage);
        // WAZ P12: the optional model opinion (label "model opinion, from log text"; null = none). A second opinion
        // from log text only: it never replaces the rule verdict above.
        const model_opinion = require('./wazuhModelTriage.js').getModelOpinion(alerts.storeDb(), orgId, inc.id);
        return { success: true, incident: { ...named.incidents[0], suppression_proposal, model_opinion }, how_to_claim: HOW_TO_CLAIM };
      } catch (err) { return storeFail(err); }
    },
  },

  // WAZ P12: what a fix_needed approval card runs. wazuhAlerts.proposeFromVerdict files the card (approvalGate, as argus);
  // a person's approve resumes THIS tool through toolResume -> executeTool (agent argus, the card's org), and it runs the
  // same allowlist-only diagnosis as `quox wazuh incidents diagnose` (mode auto: off-list reads are recorded, never sent,
  // so it never files a further card). Org from ctx only, never input. A deny runs nothing (toolResume never calls it).
  // VULCAN review: always held. The tool is in AGENT_ALWAYS_PROPOSE_TOOLS (never DIRECT_REQUEST_OK_TOOLS) and the run is
  // wrapped in the ONE shared withApprovalGate, so a direct call (ARGUS in chat, a person's direct ask) files the card and
  // runs nothing; only the approved resume (verified _approvalId + _resumeToken, input-bound) runs the diagnosis.
  wazuh_incident_diagnose: {
    name: 'wazuh_incident_diagnose',
    description: "Run the read-only diagnosis of one Wazuh incident of this organisation (WINC_...) and record it on the incident: host uptime, sessions, auth failures, listening ports, top processes, last logins and the unit status, through the fleet's read-only allowlist only (a read off the allowlist is recorded as not run, never sent). Changes nothing on the host. This is what approving ARGUS's fix_needed card runs; the same diagnosis as `quox wazuh incidents diagnose <id>`. Returns the diagnosis status and summary; the full result is on wazuh_incident_get.",
    input_schema: { type: 'object', properties: { incident_id: { type: 'string', description: 'Incident id from wazuh_incidents (e.g. WINC_...)' } }, required: ['incident_id'] },
    execute: async (input, ctx) => {
      const orgId = ctx?.orgId;
      const id = typeof input?.incident_id === 'string' ? input.incident_id.trim() : '';
      const notFound = { success: false, error: 'wazuh_incident_not_found', message: `No Wazuh incident ${id} in this organisation. List them with wazuh_incidents.` };
      const alerts = require('./wazuhAlerts.js');
      // The gate binds exactly the input the card stores ({incident_id}, as proposeFromVerdict files it); any other input
      // field is dropped here, so the resume fingerprint matches and a stray field cannot widen what was approved.
      const gateInput = { incident_id: id };
      const gateCtx = { ...(ctx || {}), agentId: ctx?.agentId || 'argus' };
      if (input && input._approvalId) {
        gateInput._approvalId = input._approvalId;
        if (input._resumeToken) gateInput._resumeToken = input._resumeToken;
      }
      // VULCAN (alwaysProposeExecuteGated, FND_01M84Q6M0E61YQ373755GMBC51): every call reaches the ONE shared gate. The
      // org, the id's shape and the incident's existence in this org are checked INSIDE it (preCardRefusal), before any
      // card is filed and before any resume runs.
      const preCardRefusal = () => {
        if (!orgId) return { success: false, error: 'No organization context' };
        if (!INCIDENT_ID_RE.test(id)) return { success: false, error: 'bad_input', message: 'incident_id must be a Wazuh incident id (WINC_..., from wazuh_incidents)' };
        let found;
        try {
          found = alerts.getIncident(orgId, id);
        } catch (err) { return storeFail(err); }
        if (!found) return notFound;
        if (!(input && input._approvalId)) {
          // Card context only: trusted, from the store, never from tool input (lib/wazuhApprovalDescribe.js).
          gateCtx._wazuh = { incident: { agent_name: found.agent_name || null, agent_id: found.agent_id || null, rule_id: found.rule_id || null, level: found.level ?? null, rule_description: found.rule_description || null } };
        }
        return null;
      };
      const run = async () => {
        try {
          const inc = await require('./wazuhDiagnose.js').diagnoseIncident(orgId, id, { trigger: 'approved_proposal', mode: 'auto' });
          if (!inc) return notFound;
          const d = inc.diagnosis && typeof inc.diagnosis === 'object' ? inc.diagnosis : {};
          return {
            success: true, incident_id: id,
            diagnosis: { status: d.status || null, host: d.host || null, summary: d.summary || null, trigger: d.trigger || 'approved_proposal', created_at: d.created_at || null },
            hint: 'The full diagnosis (checks and kept lines) is on wazuh_incident_get.',
          };
        } catch (err) {
          if (err && err.code === 'not_found') return notFound;
          return { success: false, error: 'wazuh_diagnose_failed', message: String((err && err.message) || err).slice(0, 200) };
        }
      };
      return require('./approvalGate.js').withApprovalGate('wazuh_incident_diagnose', gateInput, run, gateCtx, { preCardRefusal });
    },
  },
};

module.exports = { WAZUH_INCIDENT_TOOLS };
