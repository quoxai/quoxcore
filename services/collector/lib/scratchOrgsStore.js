'use strict';
// AQ-9H LADON-P1B (plan v6.2 A9, owner decision S9): the SCRATCH ORG registry. An org is "scratch" only
// when a platform (instance) admin has marked it here. Before this module nothing server-side marked an org
// scratch: the proof engine knew its scratch org (quox-proof-scratch, profile objeng-scratch) by slug in
// client tooling only. Fixture mail and calendar providers (lib/fixtureProviderGate.js) load only for an
// org in this registry AND only while the instance setting FIXTURE_PROVIDERS is on.
//
// Shape and hardening mirror lib/serverRolesStore.js: persisted next to the collector's other state
// (AEE_DB_PATH dir, else /var/lib/quox, so a rebuild keeps it; tests point AEE_DB_PATH at a temp dir);
// atomic writes (tmp + rename); a corrupt file is distinguished from "empty" and never overwritten. One
// difference, on purpose: a corrupt registry fails CLOSED (isScratchOrg is false for every org), because
// the thing it unlocks is fake mail, and a broken file must never widen who gets it.
const fs = require('fs');
const path = require('path');

// org ids on this platform are ULIDs or slugs; anything else is refused before it is stored.
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function orgIdRefusal(orgId) {
  if (typeof orgId !== 'string' || !orgId) return 'orgId is required';
  if (!ORG_ID_RE.test(orgId)) return 'orgId must be 1-64 characters of A-Z, a-z, 0-9, _ or -';
  return null;
}

function storePath() {
  const dir = process.env.AEE_DB_PATH ? path.dirname(process.env.AEE_DB_PATH) : '/var/lib/quox';
  return path.join(dir, 'scratch-orgs.json');
}

const CACHE_TTL_MS = 3000;
let _cache = null; // { path, mtimeMs, checkedAt, state }

function readState() {
  const p = storePath();
  const now = Date.now();
  if (_cache && _cache.path === p && (now - _cache.checkedAt) < CACHE_TTL_MS) return _cache.state;
  let st;
  try { st = fs.statSync(p); } catch (e) {
    if (e && e.code === 'ENOENT') {
      _cache = { path: p, mtimeMs: null, checkedAt: now, state: { orgs: {}, corrupt: false, error: null } };
      return _cache.state;
    }
    return { orgs: {}, corrupt: true, error: `cannot stat ${p}: ${e.message}` };
  }
  if (_cache && _cache.path === p && _cache.mtimeMs === st.mtimeMs) { _cache.checkedAt = now; return _cache.state; }
  let state;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const orgs = (j && typeof j.orgs === 'object' && j.orgs && !Array.isArray(j.orgs)) ? j.orgs : {};
    state = { orgs, corrupt: false, error: null };
  } catch (e) {
    state = { orgs: {}, corrupt: true, error: `scratch-orgs.json unreadable: ${e.message}` };
    try { console.warn(`[scratchOrgs] ${state.error}; treating NO org as scratch until it is fixed`); } catch { /* ignore */ }
  }
  _cache = { path: p, mtimeMs: st.mtimeMs, checkedAt: now, state };
  return state;
}

/** True only when a platform admin marked this org scratch and the registry is readable. Fails closed. */
function isScratchOrg(orgId) {
  if (orgIdRefusal(orgId)) return false;
  const s = readState();
  if (s.corrupt) return false;
  return Object.prototype.hasOwnProperty.call(s.orgs, orgId);
}

/** Every marked org (sorted), plus corrupt/error so a list surface can say the registry is broken. */
function listScratchOrgs() {
  const s = readState();
  const orgs = Object.keys(s.orgs).sort().map((orgId) => ({
    orgId,
    markedBy: s.orgs[orgId].markedBy || null,
    markedAt: s.orgs[orgId].markedAt || null,
    note: s.orgs[orgId].note || null,
  }));
  return { orgs, corrupt: s.corrupt, error: s.error };
}

function writeAtomic(orgs) {
  const p = storePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ orgs }, null, 2));
  fs.renameSync(tmp, p);
  const st = fs.statSync(p);
  _cache = { path: p, mtimeMs: st.mtimeMs, checkedAt: Date.now(), state: { orgs, corrupt: false, error: null } };
}

/** Mark an org scratch. {ok:false,error} on a bad id or a corrupt registry (never written over). */
function markScratch(orgId, { by = null, note = null } = {}) {
  const bad = orgIdRefusal(orgId); if (bad) return { ok: false, error: bad };
  const s = readState();
  if (s.corrupt) return { ok: false, error: `refusing to write over a corrupt registry (${s.error}); fix or remove ${storePath()} first` };
  const cleanNote = typeof note === 'string' ? note.slice(0, 200) : null;
  const orgs = { ...s.orgs, [orgId]: { markedBy: by || null, markedAt: new Date().toISOString(), note: cleanNote } };
  writeAtomic(orgs);
  return { ok: true, orgId, marked: true };
}

/** Remove the scratch mark. {ok:true,removed:bool}; {ok:false,error} on a bad id or a corrupt registry. */
function unmarkScratch(orgId) {
  const bad = orgIdRefusal(orgId); if (bad) return { ok: false, error: bad };
  const s = readState();
  if (s.corrupt) return { ok: false, error: `refusing to write over a corrupt registry (${s.error}); fix or remove ${storePath()} first` };
  if (!Object.prototype.hasOwnProperty.call(s.orgs, orgId)) return { ok: true, orgId, removed: false };
  const orgs = { ...s.orgs }; delete orgs[orgId];
  writeAtomic(orgs);
  return { ok: true, orgId, removed: true };
}

function _resetCache() { _cache = null; }

module.exports = { isScratchOrg, listScratchOrgs, markScratch, unmarkScratch, orgIdRefusal, storePath, _resetCache };
