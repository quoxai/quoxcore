/**
 * WAZ P12: a PROPOSED Wazuh suppression rule for an incident ARGUS's verdict calls 'noise' (lib/wazuhTriageVerdict.js).
 * Pure: no I/O, no model. Nothing here, or anywhere in Quox, writes the rule to the Wazuh manager: there is no apply
 * path. A person reviews the rule, checks the id, and adds it to local_rules.xml themselves.
 *
 * proposeSuppression(incident, verdict) -> null | { rule_xml, scope, reasons, caveats, apply_hint, applied: false }
 *   incident  the shaped wazuh incident (rule_id, level, rule_groups, mitre_*, agent_name)
 *   verdict   the stored triage ({ verdict, reasons }) or a bare verdict string
 *
 * The rule is a level 0 child of the original rule (<if_sid>), narrowed to the one host the noise rests on: a noise
 * verdict means the HOST was in a maintenance window or had a successful Wazuh deploy (context MAINT / DEPLOYED), so
 * the host (the Wazuh agent name, matched exactly with an anchored, escaped pcre2 <hostname>) is the scope.
 *
 * Null (never a proposal), whatever the verdict says, when: the verdict is not noise; the rule is level >= 12; the
 * rule carries any MITRE id, technique or tactic; it carries a security group (authentication_failures, attack,
 * rootcheck) or a fix group (vulnerability-detector, sca); the rule id is not numeric; or there is no host to narrow
 * to (a rule-wide suppression is never proposed).
 *
 * The custom id is picked deterministically in Wazuh's custom range 100000-120000 from a hash of (rule id + host).
 * It can collide with a rule already in local_rules.xml; the caveats say so. Every value is XML-escaped.
 */

'use strict';

const crypto = require('crypto');
const { SECURITY_GROUPS, FIX_GROUPS } = require('./wazuhTriageVerdict.js');

const CUSTOM_ID_MIN = 100000;
const CUSTOM_ID_MAX = 120000;
const MAX_SUPPRESS_LEVEL = 11;
const MAX_HOST_LEN = 128;
// VULCAN review 2026-11-17: an agent name is attacker-influenced on enrolment, and a control character or newline survives
// XML escaping and breaks manager rule loading once pasted. Only Wazuh's agent-name charset is ever proposed.
const HOST_CHARSET = /^[A-Za-z0-9._-]+$/;
const BLOCKED_GROUPS = Object.freeze([...SECURITY_GROUPS, ...FIX_GROUPS]);

const list = (v) => (Array.isArray(v) ? v : []);
const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const pcreEscape = (s) => String(s).replace(/[\\^$.|?*+()[\]{}\s]/g, '\\$&');

function customRuleId(ruleId, hostname) {
  const h = crypto.createHash('sha256').update(`${ruleId}|hostname=${hostname}`).digest();
  return CUSTOM_ID_MIN + (h.readUInt32BE(0) % (CUSTOM_ID_MAX - CUSTOM_ID_MIN + 1));
}

function verdictOf(v) {
  if (typeof v === 'string') return { verdict: v, reasons: [] };
  if (v && typeof v === 'object') return { verdict: v.verdict, reasons: list(v.reasons).filter((r) => typeof r === 'string') };
  return { verdict: null, reasons: [] };
}

function proposeSuppression(incident, verdict) {
  if (!incident || typeof incident !== 'object') return null;
  const v = verdictOf(verdict);
  if (v.verdict !== 'noise') return null;

  const ruleId = String(incident.rule_id == null ? '' : incident.rule_id);
  if (!/^\d{1,10}$/.test(ruleId)) return null;
  const level = Number(incident.level);
  if (!Number.isFinite(level) || level > MAX_SUPPRESS_LEVEL) return null;
  if (list(incident.mitre_ids).length || list(incident.mitre_techniques).length || list(incident.mitre_tactics).length) return null;
  const groups = list(incident.rule_groups).map((g) => String(g).trim().toLowerCase());
  if (groups.some((g) => BLOCKED_GROUPS.includes(g))) return null;
  const host = typeof incident.agent_name === 'string' ? incident.agent_name.trim() : '';
  if (!host || host.length > MAX_HOST_LEN || !HOST_CHARSET.test(host)) return null;

  const id = customRuleId(ruleId, host);
  const rule_xml = [
    `<rule id="${id}" level="0">`,
    `  <if_sid>${ruleId}</if_sid>`,
    `  <hostname type="pcre2">${xmlEscape(`^${pcreEscape(host)}$`)}</hostname>`,
    `  <description>${xmlEscape(`Quox proposed (unreviewed): silence rule ${ruleId} on ${host}, ARGUS verdict noise`)}</description>`,
    '</rule>',
  ].join('\n');

  return {
    rule_xml,
    scope: { if_sid: ruleId, hostname: host, custom_rule_id: id },
    reasons: [
      ...v.reasons,
      `child of rule.id ${ruleId} (if_sid) at rule.level ${level}, narrowed to agent.name (hostname)`,
    ],
    caveats: [
      'Unreviewed proposal: never applied by Quox. Quox has no path that writes it to the Wazuh manager.',
      `Once added it would hide every future alert of rule ${ruleId} on ${host}, including ones outside planned work (the noise verdict rested on a maintenance window or deploy at that time). Remove it when the planned work ends.`,
      `Custom rule id ${id} is picked from a hash in ${CUSTOM_ID_MIN}-${CUSTOM_ID_MAX}; check it is not already used in local_rules.xml (a collision breaks rule loading), and pick another free id if it is.`,
      'The <hostname> match assumes the alert carries the agent name as its hostname; confirm with wazuh-logtest before relying on it.',
    ],
    apply_hint: `Quox never writes this rule. To apply it yourself: review it, check id ${id} is free, add it to /var/ossec/etc/rules/local_rules.xml inside a <group>, test with /var/ossec/bin/wazuh-logtest, then restart the Wazuh manager.`,
    applied: false,
  };
}

module.exports = { proposeSuppression, customRuleId, xmlEscape, CUSTOM_ID_MIN, CUSTOM_ID_MAX, MAX_SUPPRESS_LEVEL };
