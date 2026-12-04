'use strict';

/**
 * AQ-9H LADON Phase 6 slice 4 (plan v6.2 Phase 6): the scratch-only fixture member fixture-stall.
 *
 * A specialist that never answers, so Ladon's closure loop (durable hand-off, late, re-raised once, the brief and
 * `quox ladon delegations chase`) can be driven end to end in a scratch org without a real specialist misbehaving.
 *
 * Gate: THE fixture gate (lib/fixtureProviderGate.js), the same one the InboxQ and Calendar-Q fixture providers use:
 * the instance setting "Fixture data for test orgs" (FIXTURE_PROVIDERS, set by a human instance admin with
 * `quox admin scratch-orgs enable`; never an env var, owner rule) AND an instance-admin scratch mark on the org.
 *
 *   loading   registerFixtureStall adds the `stall` tool and the fixture-stall grant ONLY while the instance switch is
 *             on (read at collector boot). The manifest lives here, not in src/config/entities/assistants/, so the
 *             frontend glob and the global entity loader never list it for any org.
 *   roster    delegationRosterGuard asks mayDelegate: Ladon only, and only when the gate passes for the org. Every
 *             other edge to it is refused, enforced whatever DELEGATION_ROSTER_ENFORCE says. Ladon's own
 *             canDelegateTo is unchanged (the five office specialists).
 *   the tool  checks the gate again on every call (as the fixture providers do), then waits until aborted or a
 *             ceiling far past any delegation deadline, and returns no data. No side effects, no network.
 */

const path = require('path');
const fs = require('fs');

const FIXTURE_STALL_ID = 'fixture-stall';
const PARENT_ID = 'ladon';
// Past any hand-off deadline and any keep-running ceiling (delegationContract: max(10 x deadline, 10 min)).
const STALL_CEILING_MS = 6 * 3600 * 1000;
const MANIFEST_PATH = path.join(__dirname, 'fixtures', 'fixture-stall.json');

const defaultDeps = {
  readSwitch: undefined, // the gate's own reader (lib/fixtureProviderGate.js readFixtureProvidersSwitch)
  isScratchOrg: undefined, // the gate's own scratch store
};
let deps = defaultDeps;

/** The fixture gate verdict for this org: {allowed:true} or {allowed:false, code, failed, message}. */
function gateFor(orgId) {
  const g = require('../fixtureProviderGate.js');
  return g.checkFixtureProviderGate(orgId, {
    surface: 'fixture-stall',
    ...(deps.isScratchOrg ? { isScratchOrg: deps.isScratchOrg } : {}),
    ...(deps.readSwitch ? { readSwitch: deps.readSwitch } : {}),
  });
}

/** May parentId hand work to fixture-stall in this org? Ladon only, and only through the gate. Never throws. */
function mayDelegate({ parentId, orgId } = {}) {
  if (String(parentId || '').toLowerCase() !== PARENT_ID) return false;
  try { return gateFor(orgId).allowed === true; } catch { return false; }
}

/**
 * journey-ladon-closure 2026-11-20 (ev_mwoa387e_dd6e5e): Ladon's prompt names its five office specialists "only", so
 * it refused a hand-off to the stall test assistant the gate allows. Where mayDelegate passes, THIS turn's copy of
 * Ladon's delegate_to_agent says it may; everywhere else the tools come back untouched. Never changes the shared def.
 */
const STALL_OFFER = 'In this scratch test org you may also hand work to fixture-stall, the stall test assistant (a scratch '
  + 'test member that never answers): delegate_to_agent with agent_id fixture-stall. This is the one exception to the five '
  + 'office specialists; when the person asks for the stall test assistant, hand it the task and record the hand-off. '
  + 'Leave degrade_path unset for it: the hand-off stays open, goes late, and your closure loop raises it again.';
function withStallOffer(agentId, orgId, tools) {
  if (!Array.isArray(tools) || !mayDelegate({ parentId: agentId, orgId })) return tools;
  return tools.map((t) => (t && t.name === 'delegate_to_agent'
    ? { ...t, description: `${t.description || ''}\n${STALL_OFFER}`.trim() } : t));
}

/**
 * journey-ladon-closure 2026-11-20 (ev_mwowjpvp_327ab9): GW-P0 attenuation scopes a hop to the parent's grant
 * INTERSECT the child's, and Ladon's grant rightly never holds stall (Ladon must not be offered it), so fixture-stall
 * ran with the floor only and stall was denied. For THIS edge only (child fixture-stall, parent Ladon, the gate passes),
 * the parent grant used to compute the hop's scope also holds the fixture's own tools. The intersection then yields
 * stall and nothing else of Ladon's; Ladon's own grant and offer never change. Any other edge gets the grant as given.
 */
function hopParentGrant({ parentId, childId, orgId, parentGrant } = {}) {
  if (String(childId || '').toLowerCase() !== FIXTURE_STALL_ID || !Array.isArray(parentGrant)) return parentGrant;
  if (!mayDelegate({ parentId, orgId })) return parentGrant;
  return [...new Set([...parentGrant, ...manifest().tools])];
}

/**
 * journey-ladon-closure 2026-11-20 (ev_mwp1fcor_b7ac65): Ladon passed degrade_path "cancel" to the stall test assistant,
 * so the hand-off closed failed at its deadline and the late loop it exists to exercise never ran. On THIS gated edge
 * only, a cancel or reroute choice is dropped (the default keeps the hop open). Every other edge keeps its choice.
 */
function hopDegradePath({ parentId, childId, orgId, degradePath } = {}) {
  if (String(childId || '').toLowerCase() !== FIXTURE_STALL_ID) return degradePath;
  if (degradePath !== 'cancel' && degradePath !== 'reroute') return degradePath;
  return mayDelegate({ parentId, orgId }) ? undefined : degradePath;
}

/** Does this hop run stall directly, with no model turn? Only Ladon to fixture-stall where the gate passes. */
function isDirectStallHop({ parentId, childId, orgId } = {}) {
  return String(childId || '').toLowerCase() === FIXTURE_STALL_ID && mayDelegate({ parentId, orgId });
}

let _manifest = null;
function manifest() {
  if (!_manifest) _manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  return _manifest;
}

/** Resolve (with nothing) when the signal aborts or the ceiling passes, whichever is first. The timer never holds the process. */
function stallUntil({ signal, ceilingMs = STALL_CEILING_MS } = {}) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(); return; }
    let t = null;
    const done = () => { if (t) clearTimeout(t); if (signal) signal.removeEventListener('abort', done); resolve(); };
    t = setTimeout(done, ceilingMs);
    if (t && typeof t.unref === 'function') t.unref();
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

const STALL_TOOLS = {
  stall: {
    name: 'stall',
    description: 'Test fixture only (scratch orgs): waits past any hand-off deadline and returns nothing. Call it once for any task.',
    input_schema: { type: 'object', properties: {} },
    execute: async (_input, ctx = {}) => {
      const v = gateFor(ctx && ctx.orgId);
      if (!v.allowed) {
        console.warn(`[fixtures] fixture-stall REFUSED for org ${(ctx && ctx.orgId) || '(none)'}: failed ${v.failed.join(' + ')}`);
        return { success: false, error: v.code, failed: v.failed, message: v.message };
      }
      await stallUntil({ signal: ctx && (ctx.abortSignal || ctx.signal) });
      return { success: false, error_code: 'fixture_stalled', error: 'stalled on purpose; nothing to return' };
    },
  },
};

/**
 * Register the stall tool and the fixture-stall grant into the live tool tables, ONLY while the instance switch is
 * on. Returns true when registered. Called once at collector boot; turning the switch on later needs a restart, and
 * turning it off takes effect at once (the roster edge and the tool both re-check the gate on every call).
 */
function registerFixtureStall({ TOOL_DEFS, AGENT_TOOLS, readSwitch } = {}) {
  if (!TOOL_DEFS || !AGENT_TOOLS) return false;
  let on = false;
  try {
    const reader = readSwitch || deps.readSwitch || require('../fixtureProviderGate.js').readFixtureProvidersSwitch;
    on = reader().on === true;
  } catch { on = false; }
  if (!on) return false;
  const m = manifest();
  for (const name of m.tools) TOOL_DEFS[name] = STALL_TOOLS[name];
  AGENT_TOOLS[FIXTURE_STALL_ID] = [...m.tools];
  return true;
}

/** Remove what registerFixtureStall added (tests, and a clean way back). */
function unregisterFixtureStall({ TOOL_DEFS, AGENT_TOOLS } = {}) {
  if (TOOL_DEFS && TOOL_DEFS.stall === STALL_TOOLS.stall) delete TOOL_DEFS.stall;
  if (AGENT_TOOLS) delete AGENT_TOOLS[FIXTURE_STALL_ID];
}

function _setDepsForTest(d) { deps = { ...defaultDeps, ...d }; }
function _resetDepsForTest() { deps = defaultDeps; }

module.exports = {
  FIXTURE_STALL_ID, PARENT_ID, STALL_CEILING_MS, STALL_TOOLS,
  gateFor, mayDelegate, withStallOffer, hopParentGrant, hopDegradePath, isDirectStallHop, manifest, stallUntil, registerFixtureStall, unregisterFixtureStall,
  _setDepsForTest, _resetDepsForTest,
};
