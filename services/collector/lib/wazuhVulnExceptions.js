'use strict';

/**
 * Wazuh vulnerability exceptions (VULCAN, owner card 01K7BMHDG0BKFJWY57K73VH48X option c).
 *
 * A GOVERNED false-positive suppression for the Wazuh vulnerability detector. Case that asked for it: Wazuh's CTI feed
 * flags linux-image-6.8.0-149-generic 6.8.0-149.149 as affected by CVE-2026-89969 ("Package default status") while
 * Canonical lists 6.8.0-149.149 as the fix, so every rescan re-raised per-host incidents.
 *
 * Containment is structural:
 *   - exact match only on (org, cve, package name, package version). There is no CVE-wide, package-wide or wildcard
 *     exception: an empty, whitespace-bearing or wildcard ('*', '?') name or version is refused, and a different version
 *     of the same package (e.g. 6.8.0-110) is never matched and raises as before;
 *   - expires_at is REQUIRED and capped at MAX_DAYS (90) from creation; expired or revoked rows never match;
 *   - create and revoke are a human org admin/owner with a live step-up PIN (scope 'override', always enforced); the
 *     route below enforces both, never this store;
 *   - the org is the authenticated principal's, never a body value; another org's id reads as not found.
 *
 * Evidence: create and revoke each emit a witnessed AEE envelope carrying the full record
 * (governance.wazuh.vuln_exception.created / .revoked). A suppressed alert increments hit_count / last_hit_at and emits
 * ONE governance.wazuh.vuln_exception.skipped envelope per (exception, host) per UTC day at most (the day ledger
 * wazuh_vuln_exception_skips is the dedupe), so a rescan storm never becomes an envelope storm.
 */

const crypto = require('crypto');

const MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const REASON_MIN = 20;
const REASON_MAX = 2000;
const FIELD_MAX = 200;
const CVE_RE = /^CVE-\d{4}-\d{4,7}$/;
// A package name or version: printable, no whitespace, no wildcard. Debian, RPM and other ecosystems use . + - _ : ~
const EXACT_RE = /^[A-Za-z0-9][A-Za-z0-9.+_:~@/-]*$/;
const WILDCARD_RE = /[*?%]/;

let _db = null;
let _emit = () => {};
let _now = () => Date.now();

function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS wazuh_vuln_exceptions (
      id              TEXT PRIMARY KEY,
      org_id          TEXT NOT NULL,
      cve             TEXT NOT NULL,
      package_name    TEXT NOT NULL,
      package_version TEXT NOT NULL,
      reason          TEXT NOT NULL,
      created_by      TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      expires_at      TEXT NOT NULL,
      revoked_at      TEXT,
      revoked_by      TEXT,
      hit_count       INTEGER NOT NULL DEFAULT 0,
      last_hit_at     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_wazuh_vuln_exceptions_match ON wazuh_vuln_exceptions(org_id, cve, package_name, package_version);

    CREATE TABLE IF NOT EXISTS wazuh_vuln_exception_skips (
      exception_id TEXT NOT NULL,
      org_id       TEXT NOT NULL,
      agent_id     TEXT NOT NULL,
      day          TEXT NOT NULL,
      PRIMARY KEY (exception_id, agent_id, day)
    );
  `);
  // Guarded idempotent column adds (same shape as the neighbours): a table made by an earlier build gets any column
  // added since. Every column here is in the CREATE above, so on a fresh table this loop adds nothing.
  const have = new Set(db.prepare('PRAGMA table_info(wazuh_vuln_exceptions)').all().map((c) => c.name));
  if (!have.has('hit_count')) db.exec('ALTER TABLE wazuh_vuln_exceptions ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 0');
  if (!have.has('last_hit_at')) db.exec('ALTER TABLE wazuh_vuln_exceptions ADD COLUMN last_hit_at TEXT');
  if (!have.has('revoked_by')) db.exec('ALTER TABLE wazuh_vuln_exceptions ADD COLUMN revoked_by TEXT');
  _db = db;
}

function requireDb() {
  if (!_db) { const e = new Error('wazuh vuln exception store not initialised'); e.code = 'store_unavailable'; throw e; }
  return _db;
}

function setEmitter(fn) { _emit = typeof fn === 'function' ? fn : () => {}; }
function setClock(fn) { _now = typeof fn === 'function' ? fn : () => Date.now(); }
function isReady() { return !!_db; }

// Crockford base32 ULID (48-bit ms time + 80 random bits); no ulid dependency in the collector.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(ms = _now()) {
  let t = ''; let n = ms;
  for (let i = 0; i < 10; i++) { t = B32[n % 32] + t; n = Math.floor(n / 32); }
  const rnd = crypto.randomBytes(16);
  let r = '';
  for (let i = 0; i < 16; i++) r += B32[rnd[i] % 32];
  return t + r;
}

function emit(intent, orgId, from, payload) {
  try {
    return _emit({
      v: '1', ts: new Date(_now()).toISOString(), type: 'event', from, to: 'audit.wazuh', intent,
      corr: `WVX_${intent.split('.').pop().toUpperCase()}_${payload.exception_id || payload.id}_${_now()}`, reply_to: null,
      payload: { org_id: orgId, ...payload }, priority: 'normal', org_id: orgId,
    });
  } catch (err) {
    console.error('[wazuh-vuln-exceptions] envelope emit failed:', err && err.message);
    return null;
  }
}

function shape(r) {
  if (!r) return null;
  const now = _now();
  const expired = Date.parse(r.expires_at) <= now;
  return {
    id: r.id, org_id: r.org_id, cve: r.cve, package_name: r.package_name, package_version: r.package_version,
    reason: r.reason, created_by: r.created_by, created_at: r.created_at, expires_at: r.expires_at,
    revoked_at: r.revoked_at || null, revoked_by: r.revoked_by || null,
    hit_count: Number(r.hit_count) || 0, last_hit_at: r.last_hit_at || null,
    active: !r.revoked_at && !expired,
    status: r.revoked_at ? 'revoked' : (expired ? 'expired' : 'active'),
  };
}

const bad = (message) => ({ ok: false, error: 'invalid_input', message });

/** An exact package name or version, or null. Refuses empty, whitespace, wildcards and over-long values. */
function exactValue(v) {
  if (typeof v !== 'string') return null;
  if (!v || v !== v.trim() || /\s/.test(v)) return null;
  if (v.length > FIELD_MAX || WILDCARD_RE.test(v) || !EXACT_RE.test(v)) return null;
  return v;
}

/**
 * Validate a create request. expiresInDays (1..MAX_DAYS, whole) or expiresAt (ISO, in the future) is REQUIRED; a later
 * expiry is capped at MAX_DAYS from now (capped:true says so). Returns { ok, value } or { ok:false, error, message }.
 */
function validate({ cve, packageName, packageVersion, reason, expiresInDays, expiresAt } = {}) {
  const c = typeof cve === 'string' ? cve.trim().toUpperCase() : '';
  if (!CVE_RE.test(c)) return bad('cve must be one CVE id like CVE-2026-89969 (no wildcard, no CVE-wide exception)');
  const name = exactValue(packageName);
  if (!name) return bad('package_name must be one exact package name (no spaces, no wildcard such as *)');
  const version = exactValue(packageVersion);
  if (!version) return bad('package_version must be one exact version string as Wazuh reports it (no spaces, no wildcard such as *)');
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length < REASON_MIN) return bad(`reason must say why this is a false positive, at least ${REASON_MIN} characters`);
  if (why.length > REASON_MAX) return bad(`reason must be at most ${REASON_MAX} characters`);
  const now = _now();
  const cap = now + MAX_DAYS * DAY_MS;
  let exp;
  if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
    const d = Number(expiresInDays);
    if (!Number.isInteger(d) || d < 1) return bad(`expires_in_days must be a whole number of days, 1 to ${MAX_DAYS}`);
    exp = now + d * DAY_MS;
  } else if (typeof expiresAt === 'string' && expiresAt) {
    exp = Date.parse(expiresAt);
    if (!Number.isFinite(exp)) return bad('expires_at must be an ISO time');
    if (exp <= now) return bad('expires_at must be in the future');
  } else {
    return bad(`an expiry is required: expires_in_days (1 to ${MAX_DAYS}) or expires_at`);
  }
  const capped = exp > cap;
  if (capped) exp = cap;
  return { ok: true, value: { cve: c, packageName: name, packageVersion: version, reason: why, expiresAt: new Date(exp).toISOString(), capped } };
}

/**
 * Create one exception. createdBy is the human user id (the route passes req.user.id). Returns
 * { ok:true, exception, capped } | { ok:false, error:'invalid_input'|'duplicate', message, existing? }.
 */
function createException(orgId, input = {}, { createdBy, actor } = {}) {
  const db = requireDb();
  if (typeof orgId !== 'string' || !orgId) return bad('organisation required');
  if (typeof createdBy !== 'string' || !createdBy) return bad('created_by (a person) is required');
  const v = validate(input);
  if (!v.ok) return v;
  const { cve, packageName, packageVersion, reason, expiresAt, capped } = v.value;
  const dup = findActive(orgId, cve, packageName, packageVersion);
  if (dup) return { ok: false, error: 'duplicate', message: `an active exception already covers ${cve} on ${packageName} ${packageVersion}`, existing: dup };
  const id = `WVX_${ulid()}`;
  const at = new Date(_now()).toISOString();
  db.prepare(`INSERT INTO wazuh_vuln_exceptions (id, org_id, cve, package_name, package_version, reason, created_by, created_at, expires_at, hit_count)
    VALUES (?,?,?,?,?,?,?,?,?,0)`).run(id, orgId, cve, packageName, packageVersion, reason, createdBy, at, expiresAt);
  const exception = getException(orgId, id);
  const env = emit('governance.wazuh.vuln_exception.created', orgId, `human.${actor || createdBy}`, { exception_id: id, exception, capped });
  return { ok: true, exception, capped, envelope: env || null };
}

function getException(orgId, id) {
  if (typeof id !== 'string' || !id) return null;
  return shape(requireDb().prepare('SELECT * FROM wazuh_vuln_exceptions WHERE org_id = ? AND id = ?').get(orgId, id));
}

/** This org's exceptions, newest first. includeInactive=false hides revoked and expired rows. */
function listExceptions(orgId, { includeInactive = true } = {}) {
  const rows = requireDb().prepare('SELECT * FROM wazuh_vuln_exceptions WHERE org_id = ? ORDER BY created_at DESC, id DESC LIMIT 500').all(orgId).map(shape);
  return includeInactive ? rows : rows.filter((r) => r.active);
}

/** Returns { ok:true, exception } | { ok:false, error:'not_found'|'already_revoked' }. Another org's id is not_found. */
function revokeException(orgId, id, { revokedBy, actor } = {}) {
  const db = requireDb();
  const cur = getException(orgId, id);
  if (!cur) return { ok: false, error: 'not_found' };
  if (cur.revoked_at) return { ok: false, error: 'already_revoked', exception: cur };
  const at = new Date(_now()).toISOString();
  const r = db.prepare('UPDATE wazuh_vuln_exceptions SET revoked_at = ?, revoked_by = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL').run(at, revokedBy || null, orgId, id);
  if (r.changes !== 1) return { ok: false, error: 'already_revoked', exception: getException(orgId, id) };
  const exception = getException(orgId, id);
  const env = emit('governance.wazuh.vuln_exception.revoked', orgId, `human.${actor || revokedBy || 'unknown'}`, { exception_id: id, exception });
  return { ok: true, exception, envelope: env || null };
}

/**
 * The ONE active (not revoked, not expired) exception for this exact (org, cve, package name, package version), or null.
 * Byte-exact on name and version: no trimming, no case folding, no prefix match.
 */
function findActive(orgId, cve, packageName, packageVersion) {
  if (!orgId || !cve || !packageName || !packageVersion) return null;
  const rows = requireDb().prepare(`SELECT * FROM wazuh_vuln_exceptions WHERE org_id = ? AND cve = ? AND package_name = ? AND package_version = ?
    AND revoked_at IS NULL ORDER BY created_at DESC`).all(orgId, String(cve).toUpperCase(), String(packageName), String(packageVersion));
  const now = _now();
  const r = rows.find((x) => Date.parse(x.expires_at) > now);
  return r ? shape(r) : null;
}

/**
 * An alert this exception suppressed: hit_count + 1, last_hit_at = now, and ONE witnessed skip envelope per
 * (exception, host) per UTC day. Returns { witnessed } (true when this call emitted the day's envelope). Never throws.
 */
function recordHit(orgId, exception, { agentId, agentName, ruleId, hookId } = {}) {
  try {
    const db = requireDb();
    const at = new Date(_now()).toISOString();
    db.prepare('UPDATE wazuh_vuln_exceptions SET hit_count = hit_count + 1, last_hit_at = ? WHERE org_id = ? AND id = ?').run(at, orgId, exception.id);
    const agent = String(agentId || '000');
    const day = at.slice(0, 10);
    const first = db.prepare('INSERT OR IGNORE INTO wazuh_vuln_exception_skips (exception_id, org_id, agent_id, day) VALUES (?,?,?,?)').run(exception.id, orgId, agent, day).changes === 1;
    if (!first) return { witnessed: false };
    const cur = getException(orgId, exception.id) || exception;
    emit('governance.wazuh.vuln_exception.skipped', orgId, `hook.wazuh.${hookId || 'unknown'}`, {
      exception_id: exception.id, cve: cur.cve, package_name: cur.package_name, package_version: cur.package_version,
      agent_id: agent, agent_name: agentName || null, rule_id: ruleId || null, day, hit_count: cur.hit_count, expires_at: cur.expires_at,
    });
    return { witnessed: true };
  } catch (err) {
    console.error('[wazuh-vuln-exceptions] hit record failed:', err && err.message);
    return { witnessed: false };
  }
}

/**
 * GET / (org member: ?all=1 includes revoked + expired), POST / (human org admin/owner + step-up PIN),
 * POST /:id/revoke (human org admin/owner + step-up PIN). Mounted behind requireServiceOrUserAuth + requireWazuhOrg.
 * The org is ALWAYS the token's; never a body value.
 */
function createWazuhVulnExceptionsRouter(deps = {}) {
  const express = require('express');
  const router = express.Router();
  const { requireWazuhOrg, wazuhOrgOf } = require('../routes/wazuhGuards.js');
  const requireHumanAdmin = deps.requireHumanAdmin || require('../utils/httpAuth.js').requireHumanAdmin;
  const requireGovernanceStepUp = deps.requireGovernanceStepUp || require('./governanceStepUp.js').requireGovernanceStepUp;
  const actorOf = (req) => { const u = req.user || {}; return u.email || u.id || null; };
  const guarded = (fn) => (req, res) => {
    try { return fn(req, res); } catch (err) {
      console.error('[wazuh-vuln-exceptions] route failed:', err && err.message);
      return res.status(503).json({ error: 'exception store unavailable', error_code: 'store_unavailable' });
    }
  };
  const humanAdmin = (req, res, next) => {
    if (!requireHumanAdmin(req, res, 'Only a person who is an org admin or owner can create or revoke a Wazuh vulnerability exception')) return undefined;
    if (!(req.user && typeof req.user.id === 'string' && req.user.id)) return res.status(403).json({ error: 'a signed-in person is required', error_code: 'human_required' });
    return next();
  };

  router.get('/', requireWazuhOrg, guarded((req, res) => {
    const all = ['1', 'true', 'yes'].includes(String(req.query.all || '').toLowerCase());
    return res.json({ exceptions: listExceptions(wazuhOrgOf(req), { includeInactive: all }), max_days: MAX_DAYS });
  }));

  // ARGUS review: an exception whose version string differs from what Wazuh reports matches nothing, silently. On create
  // the route counts the CURRENT vulnerability-state rows that exactly match and returns would_match (never refuses on 0;
  // a count that cannot be read is null with the reason, never 0). deps.countMatching(orgId, {cve, packageName,
  // packageVersion}) -> { count }; server.js wires lib/wazuhReads.js countVulnerabilityMatches.
  const countMatching = typeof deps.countMatching === 'function' ? deps.countMatching : null;
  const COUNT_TIMEOUT_MS = 15000;
  router.post('/', requireWazuhOrg, humanAdmin, (req, res) => {
    let r;
    try {
      if (!requireGovernanceStepUp(req, res, 'Creating a Wazuh vulnerability exception')) return undefined;
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      r = createException(wazuhOrgOf(req), {
        cve: b.cve, packageName: b.package_name, packageVersion: b.package_version, reason: b.reason,
        expiresInDays: b.expires_in_days, expiresAt: b.expires_at,
      }, { createdBy: req.user.id, actor: actorOf(req) });
    } catch (err) {
      console.error('[wazuh-vuln-exceptions] route failed:', err && err.message);
      return res.status(503).json({ error: 'exception store unavailable', error_code: 'store_unavailable' });
    }
    if (!r.ok && r.error === 'duplicate') return res.status(409).json({ error: r.message, error_code: 'duplicate', exception: r.existing });
    if (!r.ok) return res.status(400).json({ error: r.message, error_code: r.error });
    const e = r.exception;
    const counted = !countMatching ? Promise.reject(new Error('the vulnerability inventory count is not wired on this collector'))
      : Promise.race([
        Promise.resolve().then(() => countMatching(e.org_id, { cve: e.cve, packageName: e.package_name, packageVersion: e.package_version })),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer from the vulnerability inventory within ${COUNT_TIMEOUT_MS / 1000}s`)), COUNT_TIMEOUT_MS).unref()),
      ]);
    return counted.then(
      (c) => (c && Number.isInteger(c.count) && c.count >= 0 ? { would_match: c.count } : { would_match: null, would_match_error: 'the inventory count was not a number' }),
      (err) => ({ would_match: null, would_match_error: String((err && err.message) || err).slice(0, 300) }),
    ).then((wm) => res.status(201).json({ exception: e, capped: r.capped, max_days: MAX_DAYS, ...wm }));
  });

  router.post('/:id/revoke', requireWazuhOrg, humanAdmin, guarded((req, res) => {
    if (!requireGovernanceStepUp(req, res, 'Revoking a Wazuh vulnerability exception')) return undefined;
    const r = revokeException(wazuhOrgOf(req), req.params.id, { revokedBy: req.user.id, actor: actorOf(req) });
    if (!r.ok && r.error === 'not_found') return res.status(404).json({ error: 'exception not found', error_code: 'not_found' });
    if (!r.ok) return res.status(409).json({ error: 'exception already revoked', error_code: 'already_revoked', exception: r.exception });
    return res.json({ exception: r.exception });
  }));

  return router;
}

module.exports = {
  MAX_DAYS, REASON_MIN, ensure, setEmitter, setClock, isReady, validate, createException, getException, listExceptions,
  revokeException, findActive, recordHit, createWazuhVulnExceptionsRouter,
};
