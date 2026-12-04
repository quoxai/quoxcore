'use strict';
/**
 * WAZ-11 (monitoring/wazuh-report-verify-latest): wazuh_report_verify, a read-only check of an EXISTING signed Wazuh posture
 * report for ARGUS and QUOX. Same store and verdict as lib/wazuhPostureReports.js verifyStoredTrusted: org from the turn,
 * WARD key only, VERIFIED / BROKEN / UNKNOWN with the reason. Kept beside lib/wazuhTools.js (the manager/indexer reads)
 * the way lib/wazuhIncidentTools.js is, because it reads the collector's own report store, not Wazuh.
 */

const TOP = 5;
const clip = (v, n = 200) => (v == null ? v : String(v).slice(0, n));
/**
 * The stored report's sections in the compact shape wazuh_posture_report returns (lib/wazuhTools.js): top 5 CVEs in the
 * report's ranked order, top 5 alert groups, manager agent counts, other summaries. A degraded section keeps its data and
 * its notes/errors; an unavailable one is its status and error only, never a zero. Per-host agent lists stay out.
 */
function compactSections(sections) {
  const out = {};
  for (const [k, s] of Object.entries(sections && typeof sections === 'object' ? sections : {})) {
    if (!s || typeof s !== 'object') continue;
    const v = { status: s.status };
    if (s.status === 'unavailable') { v.error = clip(s.error, 300); out[k] = v; continue; }
    if (Array.isArray(s.notes) && s.notes.length) v.notes = s.notes.slice(0, 5).map((n) => clip(n, 200));
    if (k === 'vulnerabilities') { v.summary = s.summary; v.top = (s.items || []).slice(0, TOP).map((i) => ({ cve: i.cve, kev: !!i.kev, epss: i.epss, cvss: i.cvss, hosts: i.agents_affected })); }
    else if (k === 'manager') { v.agent_counts = s.agent_counts; if (s.agent_counts_error) v.agent_counts_error = clip(s.agent_counts_error, 300); }
    else if (k === 'alert_triage') { v.total_alerts = s.total_alerts; v.top = (s.groups || []).slice(0, TOP).map((g) => ({ rule_id: g.rule_id, level: g.level, count: g.count, description: clip(g.description) })); }
    else if (s.summary) v.summary = s.summary;
    for (const e of ['fleet_error', 'vuln_error']) if (s[e]) v[e] = clip(s[e], 300);
    out[k] = v;
  }
  return out;
}

const WAZUH_REPORT_VERIFY_TOOLS = {
  // WAZ-11 (monitoring/wazuh-report-verify-latest): check an EXISTING report. Chat cannot run `quox wazuh report verify`
  // (its <id|file> argument reaches the filesystem, so validate.js refuses it), and wazuh_posture_report makes a NEW
  // report. Same store as GET /api/v1/wazuh/reports/:id/verify, in-process, org from the turn, WARD key only.
  wazuh_report_verify: {
    name: 'wazuh_report_verify',
    description: "Check that a stored, signed Wazuh posture report has not been changed since it was signed: recomputes its SHA-256 and checks the signature against this instance's own WARD key. Use it when someone asks whether a posture report is genuine, intact, untampered or still valid. Omit report_id for the newest report. Answers VERIFIED, BROKEN (with what no longer matches) or UNKNOWN (with why it could not be checked). Read-only: it never creates a report and changes nothing.",
    input_schema: { type: 'object', properties: { report_id: { type: 'string', description: 'A report id such as WPR_MW9YNNFH_98B591BF7D; omit for the newest report' } }, required: [] },
    execute: async (input, ctx) => {
      const reports = require('./wazuhPostureReports.js');
      const id = input && Object.prototype.hasOwnProperty.call(input, 'report_id') && input.report_id !== '' ? input.report_id : undefined;
      if (id !== undefined && !reports.isReportId(id)) {
        return { success: false, verdict: 'UNKNOWN', error: 'invalid_report_id', message: 'A report id looks like WPR_ followed by capital letters, digits and underscores (see `quox wazuh report list`); nothing was checked.' };
      }
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, verdict: 'UNKNOWN', error: 'org_required', message: 'No organization context, so no report was checked.' };
      const v = reports.verifyStoredTrusted(orgId, id);
      const SAYS = {
        verified: 'VERIFIED: the report is exactly as signed, and the signature checks against this instance\'s WARD key.',
        report_hash_mismatch: 'BROKEN: the stored report has changed since it was signed (its SHA-256 no longer matches).',
        signature_not_bound_to_report: 'BROKEN: the report and its hash were changed together, but the signature still covers the original hash.',
        signature_mismatch: 'BROKEN: the signature does not check against this instance\'s WARD key (the report was altered, or the WARD key has changed since it was signed).',
        missing_signature: 'BROKEN: the stored report has no signature.',
        malformed_bundle: 'BROKEN: the stored report is not a complete signed report.',
      };
      const summary = SAYS[v.reason] || `UNKNOWN: ${v.error || 'the report could not be checked'}`;
      const out = { success: !!v.success, verdict: v.verdict, reason: v.reason, summary };
      for (const k of ['report_id', 'report_sha256', 'created_at', 'key_id', 'signed_key_id', 'trust_anchored', 'checks']) if (v[k] !== undefined) out[k] = v[k];
      if (!v.success) { out.error = v.error_code; out.message = v.error; }
      return out;
    }
  },

  // WAZ (SEER proof monitoring/wazuh-report-show-latest, 2026-11-20): READ an existing report. "What did my most recent
  // posture report find?" answered "my tools can't open its contents": chat could make a report and verify one, never read
  // one. Same store and org scope as `quox wazuh report show` (GET /api/v1/wazuh/reports/:id): org from the turn, id
  // shape-checked before any store call, another org's id reads like a missing one, never the signature bytes.
  wazuh_report_show: {
    name: 'wazuh_report_show',
    description: "Read what a stored Wazuh posture report found: the CVEs it ranked as the top risk (CISA KEV, EPSS, CVSS, hosts affected, in the report's ranked order), the top alert groups it triaged (rule, level, count, description), the manager's agent counts and coverage, and what it could not establish. Omit report_id for the newest report. Use it for 'what did my latest posture report find / show my report'. Read-only: it never creates a report and changes nothing.",
    input_schema: { type: 'object', properties: { report_id: { type: 'string', description: 'A report id such as WPR_MW9YNNFH_98B591BF7D; omit for the newest report' } }, required: [] },
    execute: async (input, ctx) => {
      const reports = require('./wazuhPostureReports.js');
      const id = input && Object.prototype.hasOwnProperty.call(input, 'report_id') && input.report_id !== '' ? input.report_id : undefined;
      if (id !== undefined && !reports.isReportId(id)) {
        return { success: false, error: 'invalid_report_id', message: 'A report id looks like WPR_ followed by capital letters, digits and underscores (see `quox wazuh report list`); nothing was read.' };
      }
      const orgId = ctx?.orgId;
      if (!orgId) return { success: false, error: 'org_required', message: 'No organization context, so no report was read.' };
      let bundle;
      let reportId = id;
      try {
        if (!reportId) {
          const newest = reports.listReports(orgId, { limit: 1 })[0];
          if (!newest) return { success: false, error: 'no_reports', message: 'This organisation has no stored Wazuh posture reports yet (wazuh_posture_report makes one).' };
          reportId = newest.report_id;
        }
        bundle = reports.getReport(orgId, reportId);
      } catch (err) {
        return { success: false, error: 'store_unavailable', message: `The posture report store could not be read (${String(err && err.message).slice(0, 120)}), so no report was read.` };
      }
      if (!bundle) return { success: false, error: 'report_not_found', report_id: reportId, message: `No posture report ${reportId} exists in this organisation.` };
      const rep = bundle.report && typeof bundle.report === 'object' ? bundle.report : {};
      return {
        success: true,
        report_id: reportId,
        report_sha256: bundle.report_sha256 || null,
        created_at: bundle.created_at || null,
        generated_at: rep.generated_at || null,
        scope: rep.scope || null,
        ...(rep.agent ? { agent: { id: rep.agent.id, name: rep.agent.name ?? null } } : {}),
        wazuh_manager: rep.wazuh_manager ?? null,
        sections: compactSections(rep.sections),
        sections_unavailable: Array.isArray(rep.sections_unavailable) ? rep.sections_unavailable : [],
        not_included: Array.isArray(rep.not_included) ? rep.not_included : [],
        cannot_establish: Array.isArray(rep.cannot_establish) ? rep.cannot_establish : [],
        verify: `quox wazuh report verify ${reportId}`,
        verify_in_chat: 'wazuh_report_verify checks this report against the WARD key (pass this report_id).',
      };
    }
  },
};

module.exports = { WAZUH_REPORT_VERIFY_TOOLS };
