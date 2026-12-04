'use strict';
/**
 * QUOXON chatgen-doctor / chatgen-config-profile-list: the person's own CLI snapshots (VULCAN-approved design).
 *
 * `quox doctor` and `quox config profile list` run on the person's own machine, so a conversation can never run them
 * (doctor and config stay never-groups for quox_cli). Instead, when a PERSON runs either on their own CLI login, the
 * CLI posts a small snapshot here, and `quox snapshots doctor|profiles` (a quox_cli read) reads it back with its age.
 *
 * Allowlist only, enforced HERE, never trusted from the client:
 *   doctor   : cli_version, checks [{ name, status, reason_code }]. Never raw output, details, ports, latencies,
 *              paths, hostnames, URLs or env.
 *   profiles : total, profiles [{ name, org_name, signed_in }]. Never tokens, URLs, emails, org or key ids.
 * Any secret-shaped key or token-shaped value anywhere in the body is refused outright (400 secret_refused); every
 * other unknown field is stripped. A value that fails its shape (a name that looks like a host or URL) is dropped.
 * One row per (org, user, kind): a new snapshot replaces the last. A read needs the same person in the same org, so
 * neither an org admin nor the same person from another org reaches it. purgeOrg/purgeUser remove rows on offboard.
 */

const { REDACTION_PATTERNS } = require('./secretRedaction.js');

const KINDS = ['doctor', 'profiles'];
const DOCTOR_STATUSES = new Set(['pass', 'warn', 'fail', 'skip']);
const REASON_CODES = new Set([
  'ok', 'not_set_up', 'token_expired', 'not_signed_in', 'cli_stale', 'wrong_url', 'http_error', 'unreachable',
  'check_error', 'not_enforced', 'unknown',
]);
const MAX_CHECKS = 40;
const LONG_RUN_RE = /[A-Za-z0-9]{24,}/;
const MAX_PROFILES = 50;

// Plain words only: a check name never carries a dot, slash or digit-dot run, so no host, path, URL or IP fits.
const CHECK_NAME_RE = /^[A-Za-z][A-Za-z ]{0,39}:?$/;
// Profile names: letters, digits, _ and -. A dotted name could be a hostname, so it is withheld, not stored.
const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,20})?$/;
const SECRET_KEY_RE = /(^|[_-])(password|passwd|secret|token|tokens|apikey|api_key|key|keys|key_id|private_key|client_secret|authorization|auth|cookie|credential|credentials|bearer|jwt|session|refresh)($|[_-])/i;
const TOKEN_VALUE_RES = [
  /\b(?:qmcp|qplg|qatt|qres)_[A-Za-z0-9_-]{8,}/,
  /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/,
];

function fail(code, message, status = 400) { const e = new Error(message || code); e.code = code; e.status = status; return e; }

function ensure(db) {
  // VULCAN 2026-11-16: org-scoped. A pre-scope (user_id, kind) table holds only disposable snapshots, so it is
  // dropped and recreated rather than guessed into an org.
  const cols = db.prepare("PRAGMA table_info(cli_snapshots)").all().map((c) => c.name);
  if (cols.length && !cols.includes('org_id')) db.exec('DROP TABLE cli_snapshots');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cli_snapshots (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      captured_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, user_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_cli_snapshots_user ON cli_snapshots(user_id);
  `);
}

function valueLooksSecret(v) {
  if (typeof v !== 'string' || v.length < 8) return false;
  if (TOKEN_VALUE_RES.some((re) => re.test(v))) return true;
  return REDACTION_PATTERNS.some(({ pattern }) => { pattern.lastIndex = 0; const hit = pattern.test(v); pattern.lastIndex = 0; return hit; });
}

/** The first secret-shaped key or value anywhere in the body, as a path, or null. */
function findSecret(v, path = 'body', depth = 0) {
  if (depth > 6) return null;
  if (typeof v === 'string') return valueLooksSecret(v) ? path : null;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length && i < 200; i++) { const p = findSecret(v[i], `${path}[${i}]`, depth + 1); if (p) return p; }
    return null;
  }
  if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      if (SECRET_KEY_RE.test(k)) return `${path}.${k}`;
      const p = findSecret(val, `${path}.${k}`, depth + 1);
      if (p) return p;
    }
  }
  return null;
}

function cleanText(s, max) {
  if (typeof s !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim();
  return t ? t.slice(0, max) : null;
}

// An org display name never carries a URL, an email, a path or an IP address.
function cleanOrgName(s) {
  const t = cleanText(s, 80);
  if (!t) return null;
  if (/:\/\/|@|\/|\\/.test(t) || /\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(t) || /\b[a-z0-9-]+\.(?:[a-z0-9-]+\.)*[a-z]{2,}\b/i.test(t)) return null;
  return t;
}

/**
 * Validate and reduce a posted body to the allowlist. Throws { code: 'secret_refused' | 'invalid_body' } (400).
 * -> { body, stripped } where stripped counts every field or entry that was not kept.
 */
function sanitize(kind, raw) {
  if (!KINDS.includes(kind)) throw fail('unknown_kind', `kind must be one of ${KINDS.join(', ')}`, 404);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('invalid_body', 'a JSON object is required');
  const secretAt = findSecret(raw);
  if (secretAt) throw fail('secret_refused', `refused: ${secretAt} is secret-shaped; a CLI snapshot never carries a token, key or credential`);
  let stripped = 0;
  if (kind === 'doctor') {
    stripped += Object.keys(raw).filter((k) => k !== 'cli_version' && k !== 'checks').length;
    if (!Array.isArray(raw.checks)) throw fail('invalid_body', 'checks must be a list');
    const checks = [];
    for (const c of raw.checks.slice(0, MAX_CHECKS)) {
      if (!c || typeof c !== 'object') { stripped++; continue; }
      stripped += Object.keys(c).filter((k) => !['name', 'status', 'reason_code'].includes(k)).length;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      const status = typeof c.status === 'string' ? c.status : '';
      if (!CHECK_NAME_RE.test(name) || !DOCTOR_STATUSES.has(status)) { stripped++; continue; }
      const reason = REASON_CODES.has(c.reason_code) ? c.reason_code : 'unknown';
      checks.push({ name, status, reason_code: reason });
    }
    stripped += Math.max(0, raw.checks.length - MAX_CHECKS);
    const cliVersion = typeof raw.cli_version === 'string' && VERSION_RE.test(raw.cli_version) ? raw.cli_version : null;
    return { body: { cli_version: cliVersion, checks }, stripped };
  }
  stripped += Object.keys(raw).filter((k) => k !== 'profiles').length;
  if (!Array.isArray(raw.profiles)) throw fail('invalid_body', 'profiles must be a list');
  const profiles = [];
  for (const p of raw.profiles.slice(0, MAX_PROFILES)) {
    if (!p || typeof p !== 'object') { stripped++; continue; }
    // VULCAN 2026-11-16: an unbroken run of 24+ letters/digits in a name is token-shaped, so the whole body is refused.
    for (const f of ['name', 'org_name']) {
      if (typeof p[f] === 'string' && LONG_RUN_RE.test(p[f])) throw fail('secret_refused', `refused: profiles.${f} has an unbroken run of 24 or more letters and digits, which is token-shaped`);
    }
    stripped += Object.keys(p).filter((k) => !['name', 'org_name', 'signed_in'].includes(k)).length;
    const name = typeof p.name === 'string' && PROFILE_NAME_RE.test(p.name) ? p.name : null;
    profiles.push({ name, name_withheld: name === null, org_name: cleanOrgName(p.org_name), signed_in: p.signed_in === true });
  }
  stripped += Math.max(0, raw.profiles.length - MAX_PROFILES);
  // total is every profile the CLI listed, so a count stays true even past the stored cap.
  return { body: { total: raw.profiles.length, profiles }, stripped };
}

function save(db, { orgId, userId, kind, body, now = Date.now() }) {
  if (!userId) throw fail('user_required', 'a signed-in person is required', 403);
  if (!orgId) throw fail('org_required', 'an organization is required', 403);
  db.prepare(`INSERT INTO cli_snapshots (org_id, user_id, kind, body, captured_at) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(org_id, user_id, kind) DO UPDATE SET body = excluded.body, captured_at = excluded.captured_at`)
    .run(String(orgId), String(userId), kind, JSON.stringify(body), now);
  return { captured_at: new Date(now).toISOString() };
}

function ageWords(sec) {
  if (sec < 60) return 'just now';
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago`;
}

const COMMAND_OF = { doctor: 'quox doctor', profiles: 'quox config profile list' };

/** The person's latest snapshot of this kind with its age, or null. */
function read(db, { orgId, userId, kind, now = Date.now() }) {
  if (!orgId || !userId || !KINDS.includes(kind)) return null;
  const row = db.prepare('SELECT body, captured_at FROM cli_snapshots WHERE org_id = ? AND user_id = ? AND kind = ?').get(String(orgId), String(userId), kind);
  if (!row) return null;
  const at = new Date(row.captured_at);
  const ageSeconds = Math.max(0, Math.floor((now - row.captured_at) / 1000));
  const hhmm = at.toISOString().slice(11, 16);
  const day = at.toISOString().slice(0, 10);
  return {
    kind,
    captured_at: at.toISOString(),
    age_seconds: ageSeconds,
    age: ageWords(ageSeconds),
    as_of: `as of your last ${COMMAND_OF[kind]} at ${hhmm} UTC on ${day} (${ageWords(ageSeconds)})`,
    ...JSON.parse(row.body),
  };
}

/** Org offboard/delete: every snapshot in the org. -> rows removed. */
function purgeOrg(db, orgId) {
  if (!orgId) return 0;
  return db.prepare('DELETE FROM cli_snapshots WHERE org_id = ?').run(String(orgId)).changes;
}

/** Person erasure (GDPR): the person's snapshots in every org. -> rows removed. */
function purgeUser(db, userId) {
  if (!userId) return 0;
  return db.prepare('DELETE FROM cli_snapshots WHERE user_id = ?').run(String(userId)).changes;
}

module.exports = { KINDS, REASON_CODES, ensure, sanitize, save, read, purgeOrg, purgeUser, findSecret };
