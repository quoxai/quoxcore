'use strict';
/**
 * QUOXON incidents-tui (owner 2026-11-12: "/incident 1 assign vulcan or suggested agents"): the suggested
 * agent for a governance incident.
 *
 * No agent id is written here. An incident maps to delegation DOMAINS (lib/delegationRoster.js DOMAINS keys)
 * by the words in its title first (a CVE in the title is Wazuh work whatever the type), then by its
 * incident_type. The agent is the first holder of the first domain that has one in the roster
 * buildDelegationRoster() returns (ranked by how many of the domain's tools each specialist holds).
 * A suggestion is a hint shown on list/get; assigning is always a person's explicit call.
 */

// Words in the title -> domain key. Most specific first.
const TEXT_DOMAINS = [
  [/\bcve-\d|vulnerab|wazuh/i, 'wazuh'],
  [/\b(login|auth\w*|permission|certificate|brute|sshd?)\b/i, 'security'],
  [/\b(disk|memory|cpu|docker|container|process|service)\b/i, 'host'],
  [/\b(down|uptime|outage|unreachable)\b/i, 'uptime'],
  [/\b(network|dns|route|ping|vpn|interface)\b/i, 'networking'],
];

// incident_type -> domain keys, in order.
const TYPE_DOMAINS = {
  wazuh_alert: ['wazuh', 'security'],
  policy_violation: ['security'],
  identity_missing: ['security'],
  response_blocked: ['security'],
  evidence_mismatch: ['security'],
  anomaly_detected: ['monitoring', 'host'],
  threshold_breach: ['monitoring', 'host', 'uptime'],
  manual: [],
};

/** -> { agent, domain, candidates } | null. Never throws. */
function suggestAgentForIncident(incident, roster) {
  try {
    if (!incident || !Array.isArray(roster)) return null;
    const title = String(incident.title || '');
    const keys = [];
    for (const [re, key] of TEXT_DOMAINS) if (re.test(title) && !keys.includes(key)) keys.push(key);
    for (const key of TYPE_DOMAINS[incident.incident_type] || []) if (!keys.includes(key)) keys.push(key);
    for (const key of keys) {
      const row = roster.find((r) => r && r.key === key);
      const agents = row && Array.isArray(row.agents) ? row.agents.filter((a) => typeof a === 'string' && a) : [];
      if (agents.length) return { agent: agents[0], domain: key, candidates: agents };
    }
    return null;
  } catch {
    return null;
  }
}

/** Rows with suggested_agent / suggested_domain added (null when none). Other fields untouched. */
function withSuggestions(rows, roster) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((r) => {
    const s = suggestAgentForIncident(r, roster);
    return { ...r, suggested_agent: s ? s.agent : null, suggested_domain: s ? s.domain : null };
  });
}

/** The live roster (registry-derived), or null when it cannot be built. Never throws into a route. */
function liveRoster() {
  try {
    return require('./delegationRoster.js').buildDelegationRoster();
  } catch (err) {
    console.warn('[MON-GOV] delegation roster unavailable for incident suggestions:', err?.message || err);
    return null;
  }
}

module.exports = { suggestAgentForIncident, withSuggestions, liveRoster, TEXT_DOMAINS, TYPE_DOMAINS };
