'use strict';
/**
 * Q-ORCH GW-P0 item 3 (AssistantQ plan v6.2, owner sitting 2026-11-10 S2): the roster edge.
 *
 * A non-orchestrator entity assistant may delegate only to the agents in its hierarchy.canDelegateTo, and an EMPTY
 * roster denies. Enforcement sits behind the org setting DELEGATION_ROSTER_ENFORCE (Settings, default off): while it
 * is off an off-roster edge is only logged, as before. Pinned complete first by test/delegationRosterComplete.test.js.
 *
 * Chiefs (GW-P0 item 4): the chiefs are not entity assistants; their roster is derived from the chief team files
 * (lib/chiefRoster.js: every other agent of each chief team the chief sits in) and judged here by the same rule and
 * switch. An entity assistant of the same id wins. Pinned by test/delegationChiefRoster.test.js.
 *
 * Not judged here, on purpose:
 *  - the orchestrator hop (A20: bounded by the hat, the registry, the child's grant and the child's gate, never by
 *    quox's own thin grant);
 *  - parents that are neither entity assistants nor chiefs: org custom agents.
 */

const SETTING_KEY = 'DELEGATION_ROSTER_ENFORCE';

const defaultDeps = {
  getAssistant: (id) => require('./entityAssistantLoader').getAssistant(id),
  getChief: (id) => require('./chiefRoster').getChief(id),
  // configResolver never throws; an unreadable store resolves to the env default (off), the same as before this guard.
  isEnforced: (orgId) => require('./configResolver.js').getSetting(orgId || null, SETTING_KEY).on === true,
  // AQ-9H LADON Phase 6 slice 4: the scratch-only fixture member (lib/ladon/fixtureStall.js). Ladon only, gate only.
  fixtureStallAllowed: ({ parentId, orgId }) => require('./ladon/fixtureStall.js').mayDelegate({ parentId, orgId }),
};
const FIXTURE_STALL_ID = 'fixture-stall';
let deps = defaultDeps;

/**
 * @returns {null | {outside: true, enforced: boolean, reason: 'roster', parent: string, target: string, allowed: string[]}}
 *   null when the edge is allowed or not judged here.
 */
function rosterEdgeDecision({ parentId, targetId, orgId } = {}) {
  const parent = String(parentId || '').toLowerCase();
  const target = String(targetId || '').toLowerCase();
  if (!parent || !target) return null;
  let entity = null;
  try { entity = deps.getAssistant(parent); } catch { entity = null; }
  if (!entity) { try { entity = deps.getChief(parent); } catch { entity = null; } }
  const h = entity && entity.hierarchy;
  // The fixture member is judged before any other rule (the orchestrator included): Ladon may reach it only while the
  // fixture gate passes for this org; every other edge to it is refused, enforced whatever the roster setting says.
  if (target === FIXTURE_STALL_ID) {
    let ok = false;
    try { ok = deps.fixtureStallAllowed({ parentId: parent, orgId }) === true; } catch { ok = false; }
    if (ok) return null;
    const allowed = (h && Array.isArray(h.canDelegateTo) ? h.canDelegateTo : []).map((a) => String(a).toLowerCase());
    return { outside: true, enforced: true, reason: 'roster', parent, target, allowed };
  }
  if (!h || h.role === 'orchestrator') return null;
  const allowed = (Array.isArray(h.canDelegateTo) ? h.canDelegateTo : []).map((a) => String(a).toLowerCase());
  if (allowed.includes(target)) return null;
  let enforced = false;
  try { enforced = deps.isEnforced(orgId) === true; } catch { enforced = false; }
  return { outside: true, enforced, reason: 'roster', parent, target, allowed };
}

/** The tool result for a denied edge: plain words the parent model can act on. */
function rosterRefusal(decision) {
  const list = decision.allowed.length ? decision.allowed.join(', ') : 'no agents (its roster is empty)';
  return {
    success: false,
    error_code: 'delegation_denied',
    reason: 'roster',
    parent: decision.parent,
    target: decision.target,
    allowed: decision.allowed,
    error: `${decision.parent} may not hand work to ${decision.target}: it may only delegate to ${list}. Do the work with your own tools, or ask the orchestrator to route it.`,
  };
}

function _setDepsForTest(d) { deps = { ...defaultDeps, ...d }; }
function _resetDepsForTest() { deps = defaultDeps; }

module.exports = { SETTING_KEY, rosterEdgeDecision, rosterRefusal, _setDepsForTest, _resetDepsForTest };
