'use strict';
// DEVFLEET CX-2 (WORKER2 2026-10-19): the server ROLES registry. A role (brain; vault/evidence when they exist) maps
// to a URL, so an operator can point a service off-box without an env edit. resolveServiceUrl reads this registry
// before env (next slice). Persisted next to the collector's other state (AEE_DB_PATH dir, else /var/lib/quox =
// the persisted volume, so a rebuild keeps roles; tests point AEE_DB_PATH at a temp dir, so no new env var).
//
// Review-hardened (HYPERION 2026-10-19): a known-role allowlist (a typo must not store a dead role); a corrupt store
// is distinguished from "no roles" and NEVER overwritten (fail-closed on write, fall to env on read, and say so);
// writes are atomic (tmp + rename); reads are cached with an mtime re-stat so the per-request hot path is not a
// readFileSync every call; URLs refuse loopback/link-local/metadata/unspecified while normal LAN stays allowed.
const fs = require('fs');
const path = require('path');
const { orgMonitoringUrlRefusal } = require('./monitoringEgressPolicy.js');

// Known roles only. A role not here is refused (a typo like "brian" must fail loudly, not store a dead entry).
const KNOWN_ROLES = ['brain'];

function roleNameRefusal(role) {
  if (typeof role !== 'string' || !role) return 'role is required';
  if (!KNOWN_ROLES.includes(role)) return `unknown role "${role}"; known roles: ${KNOWN_ROLES.join(', ')}`;
  return null;
}
// http/https, a host, no embedded creds, and not loopback/link-local/metadata/unspecified (LAN stays allowed).
function roleUrlRefusal(rawUrl) {
  return orgMonitoringUrlRefusal(rawUrl);
}

function storePath() {
  const dir = process.env.AEE_DB_PATH ? path.dirname(process.env.AEE_DB_PATH) : '/var/lib/quox';
  return path.join(dir, 'server-roles.json');
}

// In-memory cache keyed by path+mtime. Re-stat at most every CACHE_TTL_MS for out-of-process edits; a write
// invalidates in-process immediately. state = { roles, corrupt, error } so callers can fail open AND report.
const CACHE_TTL_MS = 3000;
let _cache = null; // { path, mtimeMs, checkedAt, state }

let _lastWarnedCorrupt = null; // `${path}:${mtimeMs}` of the last corrupt file warned about (once per file, not per request)

function readState() {
  const p = storePath();
  const now = Date.now();
  // Fresh cache: return WITHOUT a stat, so the per-request hot path does no fs call at all within the TTL (nit a).
  if (_cache && _cache.path === p && (now - _cache.checkedAt) < CACHE_TTL_MS) return _cache.state;
  let st;
  try { st = fs.statSync(p); }
  catch (e) {
    if (e && e.code === 'ENOENT') { _cache = { path: p, mtimeMs: null, checkedAt: now, state: { roles: {}, corrupt: false, error: null } }; return _cache.state; }
    return { roles: {}, corrupt: true, error: `cannot stat ${p}: ${e.message}` };
  }
  // Stale by time but the file is unchanged: re-stamp the cache, no re-read.
  if (_cache && _cache.path === p && _cache.mtimeMs === st.mtimeMs) { _cache.checkedAt = now; return _cache.state; }
  let state;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const roles = (j && typeof j.roles === 'object' && j.roles) ? j.roles : {};
    state = { roles, corrupt: false, error: null };
  } catch (e) {
    // Corrupt/unreadable: NOT the same as "no roles". Resolve falls to env, listRoles reports it, writes refuse.
    state = { roles: {}, corrupt: true, error: `server-roles.json unreadable: ${e.message}` };
    const key = `${p}:${st.mtimeMs}`;
    if (_lastWarnedCorrupt !== key) { // once per distinct corrupt file, not per request
      try { console.warn(`[serverRoles] ${state.error}; ignoring the registry and falling back to env`); } catch {}
      _lastWarnedCorrupt = key;
    }
  }
  _cache = { path: p, mtimeMs: st.mtimeMs, checkedAt: now, state };
  return state;
}

// The registry URL for a role, or null. Fails open: a corrupt store returns null (resolve falls back to env).
function getRoleUrl(role) {
  if (roleNameRefusal(role)) return null;
  const s = readState();
  if (s.corrupt) return null;
  const r = s.roles[role];
  return r && typeof r.url === 'string' ? r.url : null;
}

// All roles (sorted), plus a corrupt flag/error so a caller and the CLI list can surface it.
function listRoles() {
  const s = readState();
  const roles = Object.keys(s.roles).sort().map((role) => ({ role, url: s.roles[role].url, updatedAt: s.roles[role].updatedAt || null }));
  return { roles, corrupt: s.corrupt, error: s.error };
}

function writeAtomic(roles) {
  const p = storePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ roles }, null, 2));
  fs.renameSync(tmp, p); // atomic on the same filesystem; a crash mid-write cannot leave half a JSON
  const st = fs.statSync(p);
  _cache = { path: p, mtimeMs: st.mtimeMs, checkedAt: Date.now(), state: { roles, corrupt: false, error: null } };
}

// Set a role -> url. {ok:false,error} (no write) on a bad name/url OR a corrupt store; else {ok:true,role,url}.
function setRole(role, url) {
  const nameBad = roleNameRefusal(role); if (nameBad) return { ok: false, error: nameBad };
  const urlBad = roleUrlRefusal(url); if (urlBad) return { ok: false, error: urlBad };
  const s = readState();
  if (s.corrupt) return { ok: false, error: `refusing to write over a corrupt store (${s.error}); fix or remove ${storePath()} first` };
  const roles = { ...s.roles, [role]: { url: String(url).trim(), updatedAt: new Date().toISOString() } };
  writeAtomic(roles);
  return { ok: true, role, url: roles[role].url };
}

// Remove a role. {ok:true,removed:bool}; {ok:false,error} on a bad name or a corrupt store (never clobber it).
function unsetRole(role) {
  const nameBad = roleNameRefusal(role); if (nameBad) return { ok: false, error: nameBad };
  const s = readState();
  if (s.corrupt) return { ok: false, error: `refusing to write over a corrupt store (${s.error}); fix or remove ${storePath()} first` };
  if (!(role in s.roles)) return { ok: true, removed: false };
  const roles = { ...s.roles }; delete roles[role];
  writeAtomic(roles);
  return { ok: true, removed: true };
}

// Test seam: drop the in-memory cache between cases.
function _resetCache() { _cache = null; }

module.exports = { KNOWN_ROLES, roleNameRefusal, roleUrlRefusal, getRoleUrl, listRoles, setRole, unsetRole, storePath, _resetCache };
