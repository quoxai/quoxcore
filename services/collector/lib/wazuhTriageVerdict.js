/**
 * WAZ P11 slice 1c: ARGUS's FREE first-pass triage verdict on a Wazuh incident. Deterministic, rule based, no model
 * call, no I/O. Called once, at the point a Wazuh incident opens (links) its governance incident
 * (lib/wazuhAlerts.js linkGovernance); the result is stored on the wazuh row (triage_json) and witnessed
 * (quox.wazuh.alert.triaged). It is a first pass for a human, never an action: nothing is closed or suppressed by it.
 *
 * verdict(inc, context) -> { verdict: 'noise' | 'fix_needed' | 'security_event', reasons: [string], version: 1 }
 *   inc      the shaped wazuh incident (rule_id, level, rule_groups, mitre_ids, mitre_tactics)
 *   context  the intake context snapshot (lib/wazuhContext.js: maintenance, deploys, flags), or null
 *
 * Rules, first match wins:
 *   1. security_event  a MITRE ATT&CK tactic on the rule is one of SECURITY_TACTICS (credential access, initial access,
 *                      execution, persistence, privilege escalation, lateral movement, exfiltration, impact): the rule
 *                      author mapped it to an attacker goal, so it is never noise whatever the host is doing.
 *   2. security_event  rule level >= 10 with a SECURITY_GROUPS group (authentication_failures, attack, rootcheck):
 *                      repeated auth failures, a known attack signature, or a rootkit check at a level Wazuh documents
 *                      as "multiple/high importance" events.
 *   3. security_event  rule level >= 15: Wazuh's own definition of level 15 is "severe attack, no false positives".
 *   4. fix_needed      a FIX_GROUPS group (vulnerability-detector, sca): a CVE or a failed hardening check is a real
 *                      defect whether or not the host is in planned work, so it is never noise.
 *   5. noise           the host is in a maintenance window (context MAINT) or had a SUCCESSFUL Wazuh deploy in the 24h before
 *                      the alert (context DEPLOYED; a failed deploy never counts), AND the rule carries no security signal at all: no MITRE id or tactic,
 *                      no SECURITY_GROUPS group at any level. Planned work explains the change (e.g. syscheck drift).
 *   6. fix_needed      everything else, including syscheck/config drift outside planned work. When unsure the verdict
 *                      is fix_needed, never noise: a likely attack is never classified as noise.
 *
 * Reasons are built ONLY from fixed strings, the numeric rule id and level, validated MITRE ids (T1234 / T1234.001),
 * the constants in this file that matched, and context flag names. No rule description, log line, agent name, IP or
 * any other free text from the alert ever goes into a reason.
 */

'use strict';

const VERSION = 1;
const SECURITY_TACTICS = Object.freeze([
  'credential-access', 'initial-access', 'execution', 'persistence', 'privilege-escalation', 'lateral-movement', 'exfiltration', 'impact',
]);
const SECURITY_GROUPS = Object.freeze(['authentication_failures', 'attack', 'rootcheck']);
const SECURITY_GROUP_MIN_LEVEL = 10;
const SEVERE_LEVEL = 15;
const FIX_GROUPS = Object.freeze(['vulnerability-detector', 'sca']);

const norm = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/[\s_]+/g, '-');
const list = (v) => (Array.isArray(v) ? v : []);
const MITRE_ID = /^T\d{4}(\.\d{3})?$/;

function contextFlags(context) {
  const flags = new Set();
  if (!context || typeof context !== 'object') return flags;
  for (const f of list(context.flags)) if (f === 'MAINT' || f === 'DEPLOYED') flags.add(f);
  const m = context.maintenance;
  if (m && m.status === 'ok' && (m.now === true || m.at_last_seen === true)) flags.add('MAINT');
  const d = context.deploys;
  // WAZ-11 (NEW-F): only a successful deploy counts. A deploys.recent that lists deploys but none successful (a
  // snapshot taken before this fix may still carry flags DEPLOYED for it) never makes the alert noise.
  const recent = d && d.status === 'ok' ? list(d.recent) : [];
  if (recent.some((r) => r && r.success === true)) flags.add('DEPLOYED');
  else if (recent.length > 0) flags.delete('DEPLOYED');
  return flags;
}

function verdict(inc, context) {
  const i = inc && typeof inc === 'object' ? inc : {};
  const level = Number.isFinite(Number(i.level)) ? Number(i.level) : 0;
  const ruleId = /^\d{1,10}$/.test(String(i.rule_id || '')) ? String(i.rule_id) : '?';
  const groups = list(i.rule_groups).map((g) => String(g).trim().toLowerCase());
  const mitreIds = list(i.mitre_ids).map((x) => String(x).trim().toUpperCase()).filter((x) => MITRE_ID.test(x));
  const tactics = new Set(list(i.mitre_tactics).map(norm));
  const out = (v, reasons) => ({ verdict: v, reasons: [`rule.id ${ruleId} at rule.level ${level}`, ...reasons], version: VERSION });
  const ids = mitreIds.length ? ` (rule.mitre.id ${mitreIds.join(',')})` : '';

  const tacticHits = SECURITY_TACTICS.filter((t) => tactics.has(t));
  if (tacticHits.length) return out('security_event', [`rule.mitre.tactic ${tacticHits.join(',')}${ids}`]);

  const secGroups = SECURITY_GROUPS.filter((g) => groups.includes(g));
  if (secGroups.length && level >= SECURITY_GROUP_MIN_LEVEL) {
    return out('security_event', [`rule.groups ${secGroups.join(',')} at rule.level >= ${SECURITY_GROUP_MIN_LEVEL}`]);
  }
  if (level >= SEVERE_LEVEL) return out('security_event', [`rule.level >= ${SEVERE_LEVEL} (Wazuh: severe attack)`]);

  const fixGroups = FIX_GROUPS.filter((g) => groups.includes(g));
  if (fixGroups.length) return out('fix_needed', [`rule.groups ${fixGroups.join(',')}`]);

  const flags = [...contextFlags(context)].sort();
  const securitySignal = mitreIds.length > 0 || tactics.size > 0 || secGroups.length > 0;
  if (flags.length && !securitySignal) {
    return out('noise', [`context.flags ${flags.join(',')}`, 'no security signal (no rule.mitre, no security rule.groups)']);
  }
  const reasons = [];
  if (flags.length) reasons.push(`context.flags ${flags.join(',')} ignored: rule carries a security signal${ids}`);
  reasons.push('no rule matched: default fix_needed (never noise when unsure)');
  return out('fix_needed', reasons);
}

module.exports = { verdict, contextFlags, VERSION, SECURITY_TACTICS, SECURITY_GROUPS, SECURITY_GROUP_MIN_LEVEL, SEVERE_LEVEL, FIX_GROUPS };
