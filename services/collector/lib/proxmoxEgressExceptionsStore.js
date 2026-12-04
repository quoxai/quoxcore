'use strict';
// HYPERION-NEXT P12 (owner rule: no env-only switches): the per-org infra egress EXCEPTIONS as an instance-admin
// SETTING. Before this the only source was env PROXMOX_ORG_INFRA_EXCEPTIONS, so every exception needed an owner env
// edit and a recreate. The env stays the bootstrap SEED; the org Proxmox egress policy
// (services/shared/proxmoxOrgEgress.cjs) reads the UNION of the env seed and this store.
//
// Instance level, never org editable: written only by the human-instance-admin routes in
// lib/proxmoxEgressExceptionRoutes.js (`quox admin egress exceptions add|remove`). Rows:
// { org_id, host_port, added_by, added_at, reason }.
//
// Shape and hardening mirror lib/scratchOrgsStore.js: a JSON file next to the collector's other state (AEE_DB_PATH
// dir, else /var/lib/quox, so a rebuild keeps it); atomic writes (tmp + rename); a corrupt file is distinguished
// from "empty" and never overwritten. A corrupt or unreadable store FAILS CLOSED: exceptionsForOrg throws, so the
// policy treats the store as granting nothing, and the failure is logged and counted (stats()).
const fs = require('fs');
const path = require('path');
const { parseHostPort } = require('./proxmoxEgressPolicy.js');

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REASON_MAX = 300;

function orgIdRefusal(orgId) {
  if (typeof orgId !== 'string' || !orgId) return 'org id is required';
  if (!ORG_ID_RE.test(orgId)) return 'org id must be 1-64 characters of A-Z, a-z, 0-9, _ or -';
  return null;
}

function storePath() {
  const dir = process.env.AEE_DB_PATH ? path.dirname(process.env.AEE_DB_PATH) : '/var/lib/quox';
  return path.join(dir, 'proxmox-org-infra-exceptions.json');
}

const CACHE_TTL_MS = 3000;
let _cache = null; // { path, mtimeMs, checkedAt, state }
const _stats = { readErrors: 0, lastError: null };

function noteError(msg) {
  _stats.readErrors += 1;
  _stats.lastError = msg;
  try { console.error(`[proxmoxEgressExceptions] ${msg}; the store grants NO exception until it is fixed (fail closed)`); } catch { /* ignore */ }
}

function validRow(r) {
  return r && typeof r === 'object' && typeof r.org_id === 'string' && !orgIdRefusal(r.org_id)
    && typeof r.host_port === 'string' && parseHostPort(r.host_port) && parseHostPort(r.host_port).key === r.host_port;
}

function readState() {
  const p = storePath();
  const now = Date.now();
  if (_cache && _cache.path === p && (now - _cache.checkedAt) < CACHE_TTL_MS) return _cache.state;
  let st;
  try { st = fs.statSync(p); } catch (e) {
    if (e && e.code === 'ENOENT') {
      _cache = { path: p, mtimeMs: null, checkedAt: now, state: { rows: [], corrupt: false, error: null } };
      return _cache.state;
    }
    const error = `cannot stat ${p}: ${e.message}`;
    noteError(error);
    return { rows: [], corrupt: true, error };
  }
  if (_cache && _cache.path === p && _cache.mtimeMs === st.mtimeMs) { _cache.checkedAt = now; return _cache.state; }
  let state;
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!j || !Array.isArray(j.exceptions) || !j.exceptions.every(validRow)) throw new Error('not a list of { org_id, host_port } rows');
    state = { rows: j.exceptions, corrupt: false, error: null };
  } catch (e) {
    state = { rows: [], corrupt: true, error: `${path.basename(p)} unreadable: ${e.message}` };
    noteError(state.error);
  }
  _cache = { path: p, mtimeMs: st.mtimeMs, checkedAt: now, state };
  return state;
}

/** Every stored row (sorted by org then host:port), plus corrupt/error so a list surface can say the store is broken. */
function listExceptions() {
  const s = readState();
  const rows = [...s.rows].sort((a, b) => (a.org_id.localeCompare(b.org_id) || a.host_port.localeCompare(b.host_port)))
    .map((r) => ({ org_id: r.org_id, host_port: r.host_port, added_by: r.added_by || null, added_at: r.added_at || null, reason: r.reason || null }));
  return { rows, corrupt: s.corrupt, error: s.error };
}

/** The stored host:port keys for one org. THROWS when the store is corrupt or unreadable (the policy fails closed). */
function exceptionsForOrg(orgId) {
  if (orgIdRefusal(orgId)) return [];
  const s = readState();
  if (s.corrupt) throw new Error(`the egress exceptions store is unreadable (${s.error})`);
  return s.rows.filter((r) => r.org_id === orgId).map((r) => r.host_port);
}

function writeAtomic(rows) {
  const p = storePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ exceptions: rows }, null, 2));
  fs.renameSync(tmp, p);
  const st = fs.statSync(p);
  _cache = { path: p, mtimeMs: st.mtimeMs, checkedAt: Date.now(), state: { rows, corrupt: false, error: null } };
}

/**
 * Add one exception. -> { ok: true, row, added: bool } (added false = it was already stored, nothing changed) |
 * { ok: false, error }. Never writes over a corrupt store.
 */
function addException({ orgId, hostPort, by = null, reason = '' } = {}) {
  const bad = orgIdRefusal(orgId); if (bad) return { ok: false, error: bad };
  const hp = parseHostPort(hostPort);
  if (!hp) return { ok: false, error: 'host:port must be an IP address or hostname and a port from 1 to 65535 (IPv6 in brackets, e.g. [2001:db8::5]:8006)' };
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (!why) return { ok: false, error: 'a reason is required' };
  const s = readState();
  if (s.corrupt) return { ok: false, error: `refusing to write over a corrupt store (${s.error}); fix or remove ${storePath()} first` };
  const existing = s.rows.find((r) => r.org_id === orgId && r.host_port === hp.key);
  if (existing) return { ok: true, row: existing, added: false };
  const row = { org_id: orgId, host_port: hp.key, added_by: by || null, added_at: new Date().toISOString(), reason: why.slice(0, REASON_MAX) };
  writeAtomic([...s.rows, row]);
  return { ok: true, row, added: true };
}

/** Remove one stored exception. -> { ok: true, removed: bool, row? } | { ok: false, error }. */
function removeException({ orgId, hostPort } = {}) {
  const bad = orgIdRefusal(orgId); if (bad) return { ok: false, error: bad };
  const hp = parseHostPort(hostPort);
  if (!hp) return { ok: false, error: 'host:port must be an IP address or hostname and a port from 1 to 65535' };
  const s = readState();
  if (s.corrupt) return { ok: false, error: `refusing to write over a corrupt store (${s.error}); fix or remove ${storePath()} first` };
  const row = s.rows.find((r) => r.org_id === orgId && r.host_port === hp.key);
  if (!row) return { ok: true, removed: false };
  writeAtomic(s.rows.filter((r) => r !== row));
  return { ok: true, removed: true, row };
}

/** Read-failure accounting (distinct from "no rows"): how many times the store could not be read, and the last reason. */
function stats() { return { readErrors: _stats.readErrors, lastError: _stats.lastError }; }

function _resetForTest() { _cache = null; _stats.readErrors = 0; _stats.lastError = null; }

module.exports = { listExceptions, exceptionsForOrg, addException, removeException, orgIdRefusal, storePath, stats, _resetForTest };
