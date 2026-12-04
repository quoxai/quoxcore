'use strict';
/**
 * QLLAMA P4: host push tokens. A push token lets ONE local inference host (a vault credential id from
 * lib/inferenceHosts.js) push its qllama telemetry to POST /api/v1/llama/telemetry. The token alone names the
 * org and the host; nothing in the pushed body can.
 *
 * Lifecycle (no plaintext is ever stored, logged or kept in an approval result):
 *   1. llama_token_create files an approval card (lib/qllamaTokenTools.js, withApprovalGate);
 *   2. on a human approval the resume calls authorize(): a row with NO token yet, bound to the approval id and
 *      the person who asked (requested_by), claimable for CLAIM_WINDOW_MS;
 *   3. that person calls claim() (POST /api/v1/llama/tokens/claim): the token is generated there, its sha256 is
 *      stored, and the plaintext goes back in that one answer only. A second claim gets nothing.
 *
 * Token format: qlt.<id>.<43 chars base64url of 32 random bytes>. verify() loads the row by <id> and compares the
 * sha256 of the whole presented token to the stored hash with crypto.timingSafeEqual.
 *
 * Schema: llama_push_tokens on the collector aeeDb, created here (CREATE IF NOT EXISTS, the gpuNodesStore /
 * kumaAlerts pattern). org_id is the first column; every read and write except verify() (which has only the
 * token) is keyed by org_id.
 */

const crypto = require('node:crypto');

const CLAIM_WINDOW_MS = 60 * 60 * 1000;
const LAST_USED_WRITE_MS = 60 * 1000;
const ID_RE = /^lpt_[0-9a-f]{16}$/;
const TOKEN_RE = /^qlt\.(lpt_[0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const LABEL_MAX = 80;

function ensurePushTokenSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS llama_push_tokens (
      org_id        TEXT NOT NULL,
      id            TEXT NOT NULL PRIMARY KEY,
      host_id       TEXT NOT NULL,
      label         TEXT,
      approval_id   TEXT NOT NULL UNIQUE,
      requested_by  TEXT,
      approved_by   TEXT,
      token_hash    TEXT,
      created_at    INTEGER NOT NULL,
      claim_by      INTEGER NOT NULL,
      claimed_at    INTEGER,
      last_used_at  INTEGER,
      revoked_at    INTEGER,
      revoked_by    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_llama_push_tokens_org_host ON llama_push_tokens (org_id, host_id);
  `);
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function stateOf(row, now) {
  if (row.revoked_at) return 'revoked';
  if (row.token_hash) return 'active';
  return now > row.claim_by ? 'claim_expired' : 'awaiting_claim';
}

function view(row, now) {
  return {
    id: row.id,
    host_id: row.host_id,
    label: row.label || null,
    state: stateOf(row, now),
    requested_by: row.requested_by || null,
    approved_by: row.approved_by || null,
    created_at: row.created_at,
    claim_by: row.token_hash ? null : row.claim_by,
    claimed_at: row.claimed_at || null,
    last_used_at: row.last_used_at || null,
    revoked_at: row.revoked_at || null,
  };
}

function requireOrg(orgId) {
  if (!orgId || typeof orgId !== 'string') throw new Error('org_id_required');
}

/**
 * @param {object} deps
 * @param {import('better-sqlite3').Database} deps.db
 * @param {() => number} [deps.now]
 * @param {(n: number) => Buffer} [deps.randomBytes]
 */
function createPushTokenStore({ db, now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('createPushTokenStore needs a db');
  ensurePushTokenSchema(db);
  const lastTouch = new Map();

  const byApproval = db.prepare('SELECT * FROM llama_push_tokens WHERE org_id = ? AND approval_id = ?');
  const byId = db.prepare('SELECT * FROM llama_push_tokens WHERE id = ?');
  const byOrgId = db.prepare('SELECT * FROM llama_push_tokens WHERE org_id = ? AND id = ?');

  /** Approved card -> a claimable row with no token. Idempotent per approval id. */
  function authorize({ orgId, hostId, label, approvalId, requestedBy, approvedBy }) {
    requireOrg(orgId);
    if (!hostId || typeof hostId !== 'string') throw new Error('host_id_required');
    if (!approvalId || typeof approvalId !== 'string') throw new Error('approval_id_required');
    const existing = byApproval.get(orgId, approvalId);
    if (existing) return view(existing, now());
    const t = now();
    const id = `lpt_${randomBytes(8).toString('hex')}`;
    db.prepare(`INSERT INTO llama_push_tokens (org_id, id, host_id, label, approval_id, requested_by, approved_by, created_at, claim_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(orgId, id, hostId, typeof label === 'string' && label.trim() ? label.trim().slice(0, LABEL_MAX) : null,
      approvalId, requestedBy || null, approvedBy || null, t, t + CLAIM_WINDOW_MS);
    return view(byId.get(id), t);
  }

  /** The requester's one-time retrieval: generates the token, stores its hash, returns the plaintext once. */
  function claim({ orgId, approvalId, userId }) {
    if (!orgId || !approvalId || !userId) return { ok: false, error: 'not_found' };
    const row = byApproval.get(orgId, String(approvalId));
    // Another org, another person and an unknown approval all read the same.
    if (!row || !row.requested_by || row.requested_by !== String(userId)) return { ok: false, error: 'not_found' };
    if (row.revoked_at) return { ok: false, error: 'revoked' };
    if (row.token_hash) return { ok: false, error: 'already_claimed' };
    const t = now();
    if (t > row.claim_by) return { ok: false, error: 'claim_expired' };
    const token = `qlt.${row.id}.${randomBytes(32).toString('base64url')}`;
    const r = db.prepare(`UPDATE llama_push_tokens SET token_hash = ?, claimed_at = ?
      WHERE org_id = ? AND id = ? AND token_hash IS NULL AND revoked_at IS NULL`).run(sha256(token), t, orgId, row.id);
    if (r.changes !== 1) return { ok: false, error: 'already_claimed' };
    return { ok: true, token_id: row.id, host_id: row.host_id, label: row.label || null, token };
  }

  const DUMMY = Buffer.alloc(32);
  /** Bearer -> { orgId, hostId, tokenId } or null. Constant-time hash compare. */
  function verify(presented) {
    if (typeof presented !== 'string') return null;
    const m = TOKEN_RE.exec(presented);
    if (!m) return null;
    const row = byId.get(m[1]);
    const got = crypto.createHash('sha256').update(presented).digest();
    const want = row && row.token_hash ? Buffer.from(row.token_hash, 'hex') : DUMMY;
    const same = want.length === got.length && crypto.timingSafeEqual(want, got);
    if (!row || !row.token_hash || row.revoked_at || !same) return null;
    return { orgId: row.org_id, hostId: row.host_id, tokenId: row.id };
  }

  /** Record last use, at most once a minute per token (the push is every few seconds). */
  function touch(tokenId) {
    const t = now();
    const prev = lastTouch.get(tokenId);
    if (prev !== undefined && t - prev < LAST_USED_WRITE_MS) return false;
    lastTouch.set(tokenId, t);
    if (lastTouch.size > 10000) lastTouch.clear();
    db.prepare('UPDATE llama_push_tokens SET last_used_at = ? WHERE id = ?').run(t, tokenId);
    return true;
  }

  function list(orgId, { hostId } = {}) {
    requireOrg(orgId);
    const rows = hostId
      ? db.prepare('SELECT * FROM llama_push_tokens WHERE org_id = ? AND host_id = ? ORDER BY created_at DESC').all(orgId, String(hostId))
      : db.prepare('SELECT * FROM llama_push_tokens WHERE org_id = ? ORDER BY created_at DESC').all(orgId);
    const t = now();
    return rows.map((r) => view(r, t));
  }

  function get(orgId, id) {
    requireOrg(orgId);
    const row = byOrgId.get(orgId, String(id || ''));
    return row ? view(row, now()) : null;
  }

  function revoke(orgId, id, by) {
    requireOrg(orgId);
    if (!ID_RE.test(String(id || ''))) return { ok: false, error: 'not_found' };
    const row = byOrgId.get(orgId, id);
    if (!row) return { ok: false, error: 'not_found' };
    if (row.revoked_at) return { ok: false, error: 'already_revoked' };
    db.prepare('UPDATE llama_push_tokens SET revoked_at = ?, revoked_by = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL').run(now(), by || null, orgId, id);
    return { ok: true, token: view(byOrgId.get(orgId, id), now()) };
  }

  return { authorize, claim, verify, touch, list, get, revoke };
}

module.exports = { createPushTokenStore, ensurePushTokenSchema, CLAIM_WINDOW_MS, TOKEN_RE, ID_RE };
