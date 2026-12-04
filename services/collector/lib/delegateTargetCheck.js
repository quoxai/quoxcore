'use strict';
/**
 * quox#1545: is a delegate_to_agent target definitely NOT an agent? Then refuse before any nested turn.
 *
 * Live (ev_mw3ouqkm_f52be5): quox delegated to agent_id "compliance". No agent has that id (the compliance specialist
 * is auditus), yet the hand-off ran a 54 s nested turn whose tool call the gateway refused ("unknown agent in JWT
 * claim: compliance"). Refusing up front, naming the real specialist ids, lets the orchestrator retarget or run the
 * tool itself on the same turn.
 *
 * Refuses ONLY on a definite "no": not a core grant key, not a POWERS agent, not in the registry, not one of the org's
 * own agents, and not an org custom assistant. When anything cannot be told (no org, org agents unreadable, auth
 * lookup error) it returns null and the delegation proceeds as before; the gateway still fails closed downstream.
 */

const defaultDeps = {
  isStaticKnown: (id) => require('./agentIdResolver.js').isKnownAgent(id),
  reachExists: (id, orgId) => require('./agentTools.js').checkReachAgentExists(id, orgId),
  customOrgAgent: async (id, orgId) => {
    const r = await require('./agentIdResolver.js').isKnownCustomOrgAgent({ orgId, agentId: id });
    return { known: r === true, error: null };
  },
};
let deps = defaultDeps;

/** Registry specialists whose capability domains name the word, e.g. "compliance" -> auditus. At most 3. */
function suggestFor(word) {
  const w = String(word || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!w) return [];
  try {
    const { listAssistants, getAssistant } = require('./entityAssistantLoader');
    const hits = [];
    for (const id of listAssistants() || []) {
      const a = getAssistant(id);
      const domains = (a && a.capabilities && Array.isArray(a.capabilities.domains) ? a.capabilities.domains : []).map((d) => String(d).toLowerCase());
      if (domains.includes(w)) hits.push({ id: String(id), name: a && a.identity && a.identity.name, first: domains.indexOf(w) });
    }
    return hits.sort((x, y) => x.first - y.first || x.id.localeCompare(y.id)).slice(0, 3).map((h) => h.id);
  } catch { return []; }
}

async function unknownDelegateTargetRefusal({ targetId, orgId } = {}) {
  const id = String(targetId || '').trim();
  if (!id || !orgId) return null;
  try {
    if (deps.isStaticKnown(id)) return null;
    const reach = await deps.reachExists(id, orgId);
    if (!reach || reach.exists !== false) return null;
    const custom = await deps.customOrgAgent(id, orgId);
    if (!custom || custom.known || custom.error) return null;
  } catch { return null; }
  const suggestions = suggestFor(id);
  let named = '';
  try {
    const { getAssistant } = require('./entityAssistantLoader');
    named = suggestions.map((s) => { const n = getAssistant(s)?.identity?.name; return n && n.toLowerCase() !== s ? `${s} (${n})` : s; }).join(', ');
  } catch { named = suggestions.join(', '); }
  return {
    success: false,
    error_code: 'unknown_agent',
    agent_id: id,
    suggestions,
    error: `Not delegated: no agent has the id '${id}', so nothing ran.${named ? ` The ${id} specialist id is: ${named}.` : ''} Delegate with a registry agent id, or run the tool yourself if you hold it.`,
  };
}

/** Test seam: override the lookups (null restores the real ones). */
function __setDepsForTesting(d) { deps = d ? { ...defaultDeps, ...d } : defaultDeps; }

module.exports = { unknownDelegateTargetRefusal, suggestFor, __setDepsForTesting };
