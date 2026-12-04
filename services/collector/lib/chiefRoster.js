'use strict';
/**
 * Q-ORCH GW-P0 item 4 (AssistantQ plan v6.2): delegation rosters for the chiefs.
 *
 * The chiefs (C-suite personas of the Chief Team packs) are not entity assistants, so they carry no
 * hierarchy.canDelegateTo of their own. Their roster is derived from the chief team files
 * (src/config/teams/chief-*.json, copied into the collector image at /app/src/config): a chief may hand work to every
 * other agent of each chief team it sits in, the team orchestrator and the members alike. A chief in no team has no
 * entry here. lib/delegationRosterGuard.js reads this as a sibling of the entity assistant resolver, so chiefs are
 * judged by the same guard behind the same switch (DELEGATION_ROSTER_ENFORCE).
 *
 * Read from the files the image ships (static, versioned with the code); cached only after a complete load.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_TEAM_DIRS = [
  path.join(__dirname, '../../../src/config/teams'), // repo layout
  path.join(__dirname, '../src/config/teams'), // container layout (/app/lib -> /app/src/config)
];
let TEAM_DIRS = DEFAULT_TEAM_DIRS;

let cache = null;

function readTeams() {
  for (const dir of TEAM_DIRS) {
    let files;
    try { files = fs.readdirSync(dir).filter((f) => /^chief-.*\.json$/.test(f)); } catch { continue; }
    const teams = [];
    let failed = false;
    for (const f of files) {
      try {
        teams.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
      } catch (err) {
        failed = true;
        console.error(`[ChiefRoster] unreadable team file ${f}: ${err.message}; chiefs only it names get an empty roster`);
      }
    }
    return { teams, failed };
  }
  console.error(`[ChiefRoster] no chief team directory found (tried ${TEAM_DIRS.join(', ')}); every chief gets an empty roster`);
  return { teams: [], failed: true };
}

function build() {
  const { teams, failed } = readTeams();
  const rosters = new Map(); // chief id -> Set of agent ids
  const teamIds = [];
  for (const t of teams) {
    if (!t || !t.id) continue;
    teamIds.push(t.id);
    const ids = [t.orchestrator && t.orchestrator.agentId, ...(Array.isArray(t.members) ? t.members.map((m) => m && m.agentId) : [])]
      .filter(Boolean).map((a) => String(a).toLowerCase());
    for (const id of ids) {
      if (!rosters.has(id)) rosters.set(id, new Set());
      for (const other of ids) if (other !== id) rosters.get(id).add(other);
    }
  }
  return { teamIds, rosters, failed };
}

// The chiefs granted a kit (lib/agentTools.js CHIEF_AGENT_TOOLS). Read lazily: agentTools requires the guard lazily too.
// Stand-in for CHIEF_AGENT_IDS when lib/agentTools.js cannot be read, so a chief is never left unjudged. Pinned equal
// to CHIEF_AGENT_IDS by test/delegationChiefRoster.test.js.
const STATIC_CHIEF_IDS = Object.freeze([
  'ceo', 'ceo-americas', 'ceo-apac', 'ceo-emea', 'cxo', 'cto', 'cto-ai', 'cto-infra', 'cto-platform', 'cio',
  'cdo-data', 'cdo-digital', 'vp-engineering', 'ciso', 'ciso-americas', 'ciso-apac', 'ciso-emea', 'cso', 'coo',
  'coo-americas', 'coo-apac', 'coo-emea', 'cao', 'vp-operations', 'cfo', 'cfo-americas', 'cfo-apac', 'cfo-emea',
  'vp-finance', 'cmo', 'cmo-americas', 'cmo-apac', 'cmo-emea', 'cco-comms', 'cco-customer', 'vp-marketing',
  'vp-sales', 'clo', 'clo-compliance', 'clo-corporate', 'clo-ip', 'cco-compliance', 'cpo-product', 'cpo-people',
  'cpo-procurement', 'vp-product', 'cro-revenue', 'cro-risk', 'cgo', 'chro', 'cko',
]);

const defaultKitLoader = () => require('./agentTools.js').CHIEF_AGENT_IDS;
let kitLoader = defaultKitLoader;
function grantedChiefIds() {
  let ids = null;
  try { ids = kitLoader(); } catch (err) {
    console.error(`[ChiefRoster] chief kit list unreadable (${err.message}); using the static chief list (fail closed)`);
  }
  return Array.isArray(ids) && ids.length ? ids : STATIC_CHIEF_IDS;
}

/**
 * Cached only when the load is complete: the directory was found, every file parsed, and every granted chief has a
 * roster. Anything less is rebuilt on the next call, so a transient failure never sticks for the process lifetime.
 */
function load() {
  if (cache) return cache;
  const built = build();
  const complete = !built.failed && grantedChiefIds().every((id) => built.rosters.has(String(id).toLowerCase()));
  if (complete) cache = built;
  return built;
}

/** @returns {null | {id: string, hierarchy: {role: 'chief', canDelegateTo: string[]}}} */
function getChief(id) {
  const key = String(id || '').toLowerCase();
  if (!key) return null;
  let set = load().rosters.get(key);
  if (!set) {
    // Fail CLOSED: a granted chief whose team did not load is judged with an EMPTY roster (denied when enforced),
    // never left unjudged. An id that is not a granted chief is not a chief: nothing to judge here.
    if (!grantedChiefIds().some((g) => String(g).toLowerCase() === key)) return null;
    set = new Set();
  }
  return { id: key, hierarchy: { role: 'chief', canDelegateTo: [...set].sort() } };
}

function listChiefIds() { return [...load().rosters.keys()].sort(); }
function listChiefTeams() { return [...load().teamIds]; }
function _resetForTest() { cache = null; TEAM_DIRS = DEFAULT_TEAM_DIRS; kitLoader = defaultKitLoader; }
/** Replaces how the granted chief ids are read (lib/agentTools.js CHIEF_AGENT_IDS). */
function _setKitLoaderForTest(fn) { kitLoader = fn; }
/** Points the loader at other directories; does NOT clear the cache (so a test can prove a failed load is not cached). */
function _setTeamDirsForTest(dirs) { TEAM_DIRS = dirs; }

module.exports = { STATIC_CHIEF_IDS, getChief, listChiefIds, listChiefTeams, _resetForTest, _setTeamDirsForTest, _setKitLoaderForTest };
