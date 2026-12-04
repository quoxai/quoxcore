'use strict';

/**
 * Commitments store (AQ-9H LADON Phase 1a, plan v6.2 section 3.1.1, owner decision D3).
 *
 * A commitment is a PROMISE with a counterparty and the VERBATIM source line it came from.
 * Its own SQLite file, commitments.db, beside aee.db (never volt.db, never Action-Q, which
 * holds to-dos). Pattern: the LUCID World Model store (own file, proposed vs confirmed,
 * history rows, witness without content).
 *
 * Rules this module enforces:
 *   - Every row carries org_id AND principal_user_id; every read and write filters on both.
 *     The scope always comes from the caller's authenticated ctx (api.js, tools.js), never
 *     from the input body: an input naming an org, a principal, a status or a verification
 *     flag is refused (400).
 *   - source_ref and a non-empty source_quote are REQUIRED to add; source_hash is computed
 *     here at capture (sha256 of what|source_ref|source_quote) and survives redaction.
 *   - The counterparty is a ContactsQ id or NULL, never a raw email address or number.
 *   - A write failure throws (no P8-style non-fatal insert); the caller fails the request.
 *   - Status changes go through transitions.js applyTransition ONLY. This module's
 *     _setStatus is the single UPDATE of `status`, and only transitions.js calls it.
 *   - done and dropped are terminal, enforced by a trigger in the DB itself.
 *   - Every change appends a commitment_history row (who, actor kind, op, body).
 *
 * Evidence: setAudit(storeAuditEnvelope) at boot. One AEE envelope per change, intents
 * quox.commitments.{created,proposed,confirmed,at_risk,reopened,done,dropped,escalated,
 * redacted,migrated}, corr = commitment_id, payload ids/hashes/states only, NEVER the
 * quote, the `what` or the counterparty label (WARD is append-only and global). Evidence
 * failure never fails the write: the row and its history are already durable.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { redactText, redactDeep } = require('./redactText.js');

const DIRECTIONS = ['i_owe', 'owed_to_me', 'agent_promise'];
const HUMAN_DIRECTIONS = ['i_owe', 'owed_to_me'];
const STATUSES = ['proposed', 'open', 'at_risk', 'done', 'dropped', 'escalated'];
const TERMINAL = ['done', 'dropped'];
// 3.1.1 lists explicit_user and p8_migrated. p8_wrapper is the one addition: a NEW
// agent_promise row written by the kept P8 tool commitment_create after the cutover
// (neither an explicit user capture nor a migrated row). Phase 8 adds its own modes.
const CAPTURE_MODES = ['explicit_user', 'p8_migrated', 'p8_wrapper'];
const SOURCE_KINDS = ['chat', 'voice', 'email', 'meeting', 'note', 'agent_turn'];
const DUE_BASES = ['stated', 'inferred', 'none'];
const ACTOR_KINDS = ['human', 'agent', 'service'];

const MAX_WHAT = 500;
const MAX_QUOTE = 4000;
const MAX_LABEL = 120;
const MAX_REF = 300;

// Fields an add input may carry. Anything else that names scope, state or authority is refused.
const FORBIDDEN_INPUT = ['org_id', 'orgId', 'principal_user_id', 'principal', 'user_id', 'userId', 'status',
  'quote_verified', 'confirmed_by', 'confirmed_at', 'created_by', 'created_by_kind', 'capture_mode', 'source_hash',
  'commitment_id', 'redacted_at', 'closed_at', 'artifact_id', 'visibility'];

let _handle = null;
let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }

class CommitmentError extends Error {
  constructor(code, status, message) { super(message || code); this.code = code; this.status = status; }
}
const bad = (code, message) => new CommitmentError(code, 400, message || code);

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS commitments (
    commitment_id        TEXT PRIMARY KEY,
    org_id               TEXT NOT NULL,
    principal_user_id    TEXT NOT NULL,
    visibility           TEXT NOT NULL DEFAULT 'user' CHECK (visibility IN ('user','org')),
    direction            TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','agent_promise')),
    counterparty_contact_id TEXT,
    counterparty_label   TEXT,
    what                 TEXT NOT NULL,
    due_at               TEXT,
    due_tz               TEXT,
    due_basis            TEXT NOT NULL DEFAULT 'none' CHECK (due_basis IN ('stated','inferred','none')),
    status               TEXT NOT NULL CHECK (status IN ('proposed','open','at_risk','done','dropped','escalated')),
    capture_mode         TEXT NOT NULL CHECK (capture_mode IN ('explicit_user','p8_migrated','p8_wrapper')),
    source_kind          TEXT NOT NULL CHECK (source_kind IN ('chat','voice','email','meeting','note','agent_turn')),
    source_ref           TEXT NOT NULL CHECK (length(source_ref) > 0),
    source_quote         TEXT,
    source_hash          TEXT NOT NULL CHECK (length(source_hash) = 64),
    quote_verified       INTEGER NOT NULL DEFAULT 0 CHECK (quote_verified IN (0,1)),
    expected_evidence    TEXT,
    linked_action_id     TEXT,
    linked_watch_id      TEXT,
    linked_event_key     TEXT,
    created_by           TEXT NOT NULL,
    created_by_kind      TEXT NOT NULL CHECK (created_by_kind IN ('human','agent','service')),
    confirmed_by         TEXT,
    confirmed_at         TEXT,
    closed_at            TEXT,
    closed_evidence_ref  TEXT,
    close_note           TEXT,
    artifact_id          TEXT,
    redacted_at          TEXT,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS commitments_principal ON commitments (org_id, principal_user_id, status, due_at);
  CREATE INDEX IF NOT EXISTS commitments_counterparty ON commitments (org_id, counterparty_contact_id);
  CREATE TABLE IF NOT EXISTS commitment_history (
    commitment_id TEXT NOT NULL,
    seq           INTEGER NOT NULL,
    actor         TEXT NOT NULL,
    actor_kind    TEXT NOT NULL,
    op            TEXT NOT NULL,
    body_json     TEXT NOT NULL,
    at            TEXT NOT NULL,
    PRIMARY KEY (commitment_id, seq)
  );
  -- No transition out of done or dropped (P8's DB-enforced guard, kept).
  CREATE TRIGGER IF NOT EXISTS commitments_terminal_guard
    BEFORE UPDATE OF status ON commitments
    WHEN OLD.status IN ('done','dropped') AND NEW.status != OLD.status
    BEGIN SELECT RAISE(ABORT, 'commitment is terminal'); END;
`;

function ensure(db) {
  db.exec(SCHEMA);
  _handle = db;
  return db;
}

/** Open commitments.db beside aee.db (same idiom as lucid-world.db). */
function openCommitmentsDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'commitments.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new Database(file);
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  return ensure(d);
}

/** Use an already-open handle WITHOUT running the schema (a read-only dry run). */
function useHandleReadOnly(db) { _handle = db; return db; }

/** Test seam: use this handle (e.g. new Database(':memory:')). */
function _useTestDb(db) { return ensure(db); }
function _db() { return _db_or_throw(); }
function _db_or_throw() {
  if (!_handle) throw new CommitmentError('store_unavailable', 503, 'the commitments store is not open');
  return _handle;
}

function newId() {
  // Time-sortable id (ms timestamp base36) + 80 random bits; no new dependency.
  return `cmt_${Date.now().toString(36).padStart(9, '0')}${crypto.randomBytes(10).toString('hex')}`;
}
const nowIso = (ms) => new Date(ms === undefined ? Date.now() : ms).toISOString();

function sourceHash(what, sourceRef, sourceQuote) {
  return crypto.createHash('sha256').update(`${what}|${sourceRef}|${sourceQuote}`, 'utf8').digest('hex');
}

// ── scope ────────────────────────────────────────────────────────────────────
// { orgId, principalUserId, actor?: { id, kind } }. Built by api.js / tools.js from the
// authenticated request or the trusted ctx, never from the input body.
function requireScope(scope) {
  if (!scope || typeof scope.orgId !== 'string' || !scope.orgId) throw bad('org_context_required', 'an authenticated org is required');
  if (typeof scope.principalUserId !== 'string' || !scope.principalUserId) throw bad('principal_required', 'a principal user is required');
  return scope;
}
function requireActor(scope) {
  const a = scope.actor;
  if (!a || typeof a.id !== 'string' || !a.id || !ACTOR_KINDS.includes(a.kind)) throw new CommitmentError('actor_required', 401, 'an authenticated actor is required');
  return a;
}

// ── validation ───────────────────────────────────────────────────────────────
const EMAIL_RE = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/;
const PHONE_RE = /^\+?[\d\s().-]{6,}$/;
function str(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }
function optStr(v, max, field) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') throw bad('invalid_field', `${field} must be a string`);
  if (v.length > max) throw bad('invalid_field', `${field} is longer than ${max}`);
  return v;
}
function normDue(v) {
  if (v == null || v === '') return null;
  // A day with no time ("by Friday" -> 2026-11-13) is due at the END of that day, not its first second:
  // otherwise a promise made on the day it is due reads as overdue the moment it is recorded.
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(v).trim())) {
    const day = Date.parse(`${String(v).trim()}T23:59:59.999Z`);
    if (!Number.isFinite(day)) throw bad('invalid_due', 'due_at is not a parseable date');
    return new Date(day).toISOString();
  }
  const t = Date.parse(String(v));
  if (!Number.isFinite(t)) throw bad('invalid_due', 'due_at is not a parseable date');
  return new Date(t).toISOString();
}

/** Validate an add input. Returns the normalised fields; throws 400 on anything off-contract. */
function validateAddInput(input, { allowAgentPromise = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('invalid_input', 'input must be an object');
  for (const k of FORBIDDEN_INPUT) {
    if (Object.prototype.hasOwnProperty.call(input, k)) throw bad('field_not_accepted', `${k} is set by the server, never by the caller`);
  }
  const directions = allowAgentPromise ? DIRECTIONS : HUMAN_DIRECTIONS;
  if (!directions.includes(input.direction)) throw bad('invalid_direction', `direction must be one of ${directions.join('|')}`);
  const what = str(input.what).trim();
  if (!what) throw bad('what_required', 'what is required');
  if (what.length > MAX_WHAT) throw bad('invalid_field', `what is longer than ${MAX_WHAT}`);
  const sourceRef = str(input.source_ref).trim();
  if (!sourceRef) throw bad('source_ref_required', 'source_ref is required: no commitment without its source');
  if (sourceRef.length > MAX_REF) throw bad('invalid_field', `source_ref is longer than ${MAX_REF}`);
  const quote = typeof input.source_quote === 'string' ? input.source_quote : '';
  if (!quote.trim()) throw bad('source_quote_required', 'source_quote (the verbatim line) is required');
  if (quote.length > MAX_QUOTE) throw bad('invalid_field', `source_quote is longer than ${MAX_QUOTE}`);
  const sourceKind = input.source_kind == null ? 'chat' : input.source_kind;
  if (!SOURCE_KINDS.includes(sourceKind)) throw bad('invalid_source_kind', `source_kind must be one of ${SOURCE_KINDS.join('|')}`);
  const contactId = optStr(input.counterparty_contact_id, MAX_REF, 'counterparty_contact_id');
  if (contactId && (EMAIL_RE.test(contactId) || PHONE_RE.test(contactId))) {
    throw bad('counterparty_not_a_contact_id', 'counterparty_contact_id must be a ContactsQ id, never a raw address or number');
  }
  const label = optStr(input.counterparty_label, MAX_LABEL, 'counterparty_label');
  if (label && EMAIL_RE.test(label)) throw bad('counterparty_label_has_address', 'counterparty_label is a display name, never an address');
  const dueAt = normDue(input.due_at);
  const dueBasis = input.due_basis == null ? (dueAt ? 'stated' : 'none') : input.due_basis;
  if (!DUE_BASES.includes(dueBasis)) throw bad('invalid_due_basis', `due_basis must be one of ${DUE_BASES.join('|')}`);
  return {
    direction: input.direction,
    what,
    source_ref: sourceRef,
    source_quote: quote,
    source_kind: sourceKind,
    counterparty_contact_id: contactId,
    counterparty_label: label,
    due_at: dueAt,
    due_tz: optStr(input.due_tz, 64, 'due_tz'),
    due_basis: dueBasis,
    expected_evidence: optStr(input.expected_evidence, MAX_REF, 'expected_evidence'),
    linked_action_id: optStr(input.linked_action_id, MAX_REF, 'linked_action_id'),
    linked_watch_id: optStr(input.linked_watch_id, MAX_REF, 'linked_watch_id'),
    linked_event_key: optStr(input.linked_event_key, MAX_REF, 'linked_event_key'),
  };
}

// ── history + witness ────────────────────────────────────────────────────────
function appendHistory(db, commitmentId, actor, op, body, at) {
  const seq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM commitment_history WHERE commitment_id = ?').get(commitmentId).s;
  db.prepare('INSERT INTO commitment_history (commitment_id, seq, actor, actor_kind, op, body_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(commitmentId, seq, actor.id, actor.kind, op, JSON.stringify(body || {}), at);
}

function witness(intent, row, actor, extra = {}) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: actor.kind === 'human' ? `user.${actor.id}` : (String(actor.id).includes('.') ? actor.id : `${actor.kind}.${actor.id}`),
      to: 'audit.system',
      intent: `quox.commitments.${intent}`,
      corr: row.commitment_id,
      reply_to: null,
      org_id: row.org_id,
      // ids, hashes, counts and states ONLY: never the quote, `what` or the counterparty label.
      payload: {
        commitment_id: row.commitment_id,
        org_id: row.org_id,
        principal_user_id: row.principal_user_id,
        direction: row.direction,
        source_kind: row.source_kind,
        source_ref: row.source_ref,
        source_hash: row.source_hash,
        status: row.status,
        actor_kind: actor.kind,
        ...extra,
      },
    });
  } catch (err) {
    console.warn('[commitments] audit envelope emit failed (non-fatal; the row is durable):', err && err.message);
  }
}

// ── writes ───────────────────────────────────────────────────────────────────
/**
 * Insert one commitment. INTERNAL: callers are addCommitment (human), capture.js (agent)
 * and the P8 wrapper / migration. `fields` is already validated; `meta` carries the
 * server-decided status, capture mode, verification and provenance.
 */
function _insert(scope, fields, meta) {
  requireScope(scope);
  const actor = requireActor(scope);
  const db = _db_or_throw();
  if (!STATUSES.includes(meta.status)) throw bad('invalid_status');
  if (!CAPTURE_MODES.includes(meta.capture_mode)) throw bad('invalid_capture_mode');
  const at = nowIso(meta.now);
  const row = {
    commitment_id: meta.commitment_id || newId(),
    org_id: scope.orgId,
    principal_user_id: scope.principalUserId,
    visibility: 'user',
    ...fields,
    status: meta.status,
    capture_mode: meta.capture_mode,
    source_hash: sourceHash(fields.what, fields.source_ref, fields.source_quote),
    quote_verified: meta.quote_verified ? 1 : 0,
    created_by: meta.created_by || actor.id,
    created_by_kind: actor.kind,
    confirmed_by: meta.confirmed_by || null,
    confirmed_at: meta.confirmed_by ? (meta.confirmed_at || at) : null,
    closed_at: meta.closed_at || null,
    closed_evidence_ref: meta.closed_evidence_ref || null,
    close_note: meta.close_note || null,
    artifact_id: meta.artifact_id || null,
    redacted_at: null,
    created_at: meta.created_at || at,
    updated_at: at,
  };
  const cols = Object.keys(row);
  db.transaction(() => {
    db.prepare(`INSERT INTO commitments (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`).run(row);
    appendHistory(db, row.commitment_id, actor, meta.op || 'create', {
      status: row.status, capture_mode: row.capture_mode, quote_verified: row.quote_verified,
      source_hash: row.source_hash, ...(meta.history || {}),
    }, at);
  })();
  witness(meta.intent || (row.status === 'proposed' ? 'proposed' : 'created'), row, actor, meta.witnessExtra || {});
  return getCommitment(scope, row.commitment_id);
}

/**
 * Human add (CLI `quox commitments add`, dashboard). Lands `open`, confirmed by the
 * principal. Only a human who IS the principal may call this; api.js enforces the
 * human principal before it gets here, this re-checks.
 */
function addCommitment(scope, input) {
  requireScope(scope);
  const actor = requireActor(scope);
  if (actor.kind !== 'human') throw new CommitmentError('human_required', 403, 'only a person can add a commitment directly; an agent proposes');
  if (actor.id !== scope.principalUserId) throw new CommitmentError('not_principal', 403, 'a person adds commitments for themselves only');
  const fields = validateAddInput(input);
  return _insert(scope, fields, { status: 'open', capture_mode: 'explicit_user', quote_verified: false, confirmed_by: actor.id });
}

/**
 * The single UPDATE of `status`. Called by transitions.js applyTransition only (the one
 * executor). Conditional on the expected current status so a concurrent change cannot be
 * overwritten; returns the new row or null when the row moved underneath.
 */
function _setStatus(scope, commitmentId, fromStatus, patch, actor, historyBody, intent) {
  requireScope(scope);
  const db = _db_or_throw();
  const at = nowIso(patch.now);
  const sets = { status: patch.status, updated_at: at };
  for (const k of ['confirmed_by', 'confirmed_at', 'closed_at', 'closed_evidence_ref', 'close_note']) {
    if (patch[k] !== undefined) sets[k] = patch[k];
  }
  let changed = 0;
  db.transaction(() => {
    const assign = Object.keys(sets).map((k) => `${k} = @${k}`).join(', ');
    changed = db.prepare(`UPDATE commitments SET ${assign}
      WHERE commitment_id = @id AND org_id = @org AND principal_user_id = @principal AND status = @from`)
      .run({ ...sets, id: commitmentId, org: scope.orgId, principal: scope.principalUserId, from: fromStatus }).changes;
    if (changed) appendHistory(db, commitmentId, actor, 'transition', { from: fromStatus, to: patch.status, ...historyBody }, at);
  })();
  if (!changed) return null;
  const row = getCommitment(scope, commitmentId);
  witness(intent, row, actor, { from: fromStatus });
  return row;
}

// ── reads (always org + principal) ───────────────────────────────────────────
function getCommitment(scope, commitmentId) {
  requireScope(scope);
  if (!commitmentId) return null;
  return _db_or_throw().prepare('SELECT * FROM commitments WHERE commitment_id = ? AND org_id = ? AND principal_user_id = ?')
    .get(String(commitmentId), scope.orgId, scope.principalUserId) || null;
}

function getHistory(scope, commitmentId) {
  if (!getCommitment(scope, commitmentId)) return [];
  return _db_or_throw().prepare('SELECT * FROM commitment_history WHERE commitment_id = ? ORDER BY seq ASC').all(String(commitmentId));
}

/**
 * List the principal's commitments. filters: status (one or an array), direction,
 * dueBefore (ISO), counterpartyContactId, includeClosed (default false: done/dropped hidden
 * unless asked or a status filter names them), limit.
 */
function listCommitments(scope, { status, direction, dueBefore, counterpartyContactId, includeClosed = false, limit = 200 } = {}) {
  requireScope(scope);
  const where = ['org_id = @org', 'principal_user_id = @principal'];
  const params = { org: scope.orgId, principal: scope.principalUserId, limit: Math.min(Math.max(1, limit | 0), 500) };
  const statuses = status == null ? null : (Array.isArray(status) ? status : [status]);
  if (statuses) {
    const ok = statuses.filter((s) => STATUSES.includes(s));
    if (!ok.length) return [];
    where.push(`status IN (${ok.map((s, i) => `@s${i}`).join(', ')})`);
    ok.forEach((s, i) => { params[`s${i}`] = s; });
  } else if (!includeClosed) {
    where.push("status NOT IN ('done','dropped')");
  }
  if (direction != null) {
    if (!DIRECTIONS.includes(direction)) return [];
    where.push('direction = @direction'); params.direction = direction;
  }
  if (dueBefore) {
    where.push('due_at IS NOT NULL AND due_at < @dueBefore'); params.dueBefore = normDue(dueBefore);
  }
  if (counterpartyContactId) { where.push('counterparty_contact_id = @cp'); params.cp = String(counterpartyContactId); }
  return _db_or_throw().prepare(`SELECT * FROM commitments WHERE ${where.join(' AND ')}
    ORDER BY due_at IS NULL, due_at ASC, created_at ASC LIMIT @limit`).all(params);
}

/**
 * Export the principal's OWN commitments (`quox commitments export [--since]`): every status,
 * closed ones included, each with its history rows. since (ISO or date) keeps rows whose
 * updated_at is at or after it. Org + principal always; capped.
 */
function exportCommitments(scope, { since, limit = 5000 } = {}) {
  requireScope(scope);
  const db = _db_or_throw();
  const params = { org: scope.orgId, principal: scope.principalUserId, limit: Math.min(Math.max(1, limit | 0), 5000) };
  let sinceIso = null;
  if (since != null && since !== '') {
    const t = Date.parse(String(since));
    if (!Number.isFinite(t)) throw bad('invalid_since', 'since is not a parseable date');
    sinceIso = new Date(t).toISOString(); params.since = sinceIso;
  }
  const rows = db.prepare(`SELECT * FROM commitments WHERE org_id = @org AND principal_user_id = @principal
    ${sinceIso ? 'AND updated_at >= @since' : ''} ORDER BY created_at ASC LIMIT @limit`).all(params);
  const hist = db.prepare('SELECT * FROM commitment_history WHERE commitment_id = ? ORDER BY seq ASC');
  return { since: sinceIso, commitments: rows.map((r) => ({ ...r, history: hist.all(r.commitment_id) })) };
}

/** Org-level counts by status: no content, no principal. The x-org-id service view. */
function countByStatus(orgId) {
  if (!orgId) return {};
  const out = {};
  for (const r of _db_or_throw().prepare('SELECT status, COUNT(*) AS n FROM commitments WHERE org_id = ? GROUP BY status').all(String(orgId))) out[r.status] = r.n;
  return out;
}

/**
 * The principal's live counts for `quox ladon status` (AQ-9H LADON Phase 2): open, at_risk,
 * overdue (open or at_risk with a due date before now), proposed (waiting for the person to
 * confirm), and the live (open or at_risk) rows by direction. Counts only, never content.
 */
function countsForPrincipal(scope, { now = Date.now() } = {}) {
  requireScope(scope);
  const row = _db_or_throw().prepare(`SELECT
      SUM(status = 'open') AS open,
      SUM(status = 'at_risk') AS at_risk,
      SUM(status IN ('open','at_risk') AND due_at IS NOT NULL AND due_at < @now) AS overdue,
      SUM(status = 'proposed') AS proposed,
      SUM(status IN ('open','at_risk') AND direction = 'owed_to_me') AS owed_to_me,
      SUM(status IN ('open','at_risk') AND direction = 'i_owe') AS i_owe,
      SUM(status IN ('open','at_risk') AND direction = 'agent_promise') AS agent_promise
    FROM commitments WHERE org_id = @org AND principal_user_id = @principal`)
    .get({ org: scope.orgId, principal: scope.principalUserId, now: new Date(now).toISOString() }) || {};
  const out = {};
  for (const k of ['open', 'at_risk', 'overdue', 'proposed', 'owed_to_me', 'i_owe', 'agent_promise']) out[k] = Number(row[k]) || 0;
  return out;
}

// ── retention ────────────────────────────────────────────────────────────────
const SYSTEM_ACTOR = { id: 'service.commitments-retention', kind: 'service' };

function redactRows(rows, reason, at, clearLabel) {
  const db = _db_or_throw();
  let n = 0;
  db.transaction(() => {
    for (const r of rows) {
      const ch = db.prepare(`UPDATE commitments SET source_quote = NULL, redacted_at = @at, updated_at = @at
        ${clearLabel ? ', counterparty_label = NULL' : ''} WHERE commitment_id = @id AND org_id = @org`)
        .run({ at, id: r.commitment_id, org: r.org_id }).changes;
      if (ch) { appendHistory(db, r.commitment_id, SYSTEM_ACTOR, 'redact', { reason }, at); n += 1; }
    }
  })();
  for (const r of rows) witness('redacted', { ...r, status: r.status }, SYSTEM_ACTOR, { reason });
  return n;
}

/**
 * A7: the verbatim quote is kept for the life of an OPEN commitment and redacted to its
 * hash `days` after close or drop. The scheduled loop that calls this is deferred with the
 * `ladon.quote_retention_days` setting (3.1.5); this is the one implementation it will call.
 */
function redactClosedQuotes({ now = Date.now(), days = 90 } = {}) {
  const cutoff = nowIso(now - days * 86400000);
  const rows = _db_or_throw().prepare(`SELECT commitment_id, org_id, principal_user_id, direction, source_kind, source_ref, source_hash, status
    FROM commitments WHERE status IN ('done','dropped') AND source_quote IS NOT NULL AND closed_at IS NOT NULL AND closed_at < ?`).all(cutoff);
  return redactRows(rows, 'retention', nowIso(now), false);
}

/**
 * A7: redacted immediately when ContactsQ erases the counterparty. Org-scoped. The quote and
 * the label snapshot go; the hash, ids and state stay. Called by lib/contactsq/erasure.js
 * eraseContact on a full erase (the human endpoint and the retention reaper both go there)
 * and by its follow-up tick when this store was down at erase time.
 *
 * contactIds: the erased contact plus every contact merged into it (ContactsQ decides the set).
 * matches(kind, normalised) / maxWords (redactText.js): when given, `what`, `close_note`,
 * `closed_evidence_ref` and every string in the rows' history body_json that names the person
 * is rewritten to the neutral token. The redact history row records which fields changed
 * (field names and counts only), and the witness carries no content.
 */
function redactForErasedContact(orgId, contactIds, { now = Date.now(), matches = null, maxWords = 3 } = {}) {
  const ids = [...new Set((Array.isArray(contactIds) ? contactIds : [contactIds]).filter(Boolean).map(String))];
  if (!orgId || !ids.length) return 0;
  const db = _db_or_throw();
  const rows = db.prepare(`SELECT * FROM commitments WHERE org_id = ? AND counterparty_contact_id IN (${ids.map(() => '?').join(', ')})`)
    .all(String(orgId), ...ids);
  const at = nowIso(now);
  const text = (v) => (matches ? redactText(v, matches, maxWords) : { text: v, changed: false });
  const done = [];
  db.transaction(() => {
    for (const r of rows) {
      const fields = [];
      const sets = {};
      for (const f of ['what', 'close_note', 'closed_evidence_ref']) {
        const x = text(r[f]);
        if (x.changed) { sets[f] = x.text; fields.push(f); }
      }
      let histRows = 0;
      if (matches) {
        for (const h of db.prepare('SELECT seq, body_json FROM commitment_history WHERE commitment_id = ?').all(r.commitment_id)) {
          let body;
          try { body = JSON.parse(h.body_json); } catch { continue; }
          const x = redactDeep(body, matches, maxWords);
          if (!x.changed) continue;
          db.prepare('UPDATE commitment_history SET body_json = ? WHERE commitment_id = ? AND seq = ?').run(JSON.stringify(x.value), r.commitment_id, h.seq);
          histRows += 1;
        }
      }
      if (r.source_quote == null && r.counterparty_label == null && !fields.length && !histRows) continue;
      db.prepare(`UPDATE commitments SET source_quote = NULL, counterparty_label = NULL, redacted_at = @at, updated_at = @at
        ${Object.keys(sets).map((k) => `, ${k} = @${k}`).join('')} WHERE commitment_id = @id AND org_id = @org`)
        .run({ ...sets, at, id: r.commitment_id, org: r.org_id });
      const body = { reason: 'contact_erased', ...(fields.length ? { fields } : {}), ...(histRows ? { history_rows_redacted: histRows } : {}) };
      appendHistory(db, r.commitment_id, SYSTEM_ACTOR, 'redact', body, at);
      done.push({ r, extra: fields.length ? { reason: 'contact_erased', fields } : { reason: 'contact_erased' } });
    }
  })();
  for (const d of done) witness('redacted', d.r, SYSTEM_ACTOR, d.extra);
  return done.length;
}

module.exports = {
  DIRECTIONS, HUMAN_DIRECTIONS, STATUSES, TERMINAL, CAPTURE_MODES, SOURCE_KINDS, DUE_BASES,
  CommitmentError,
  ensure, openCommitmentsDb, useHandleReadOnly, setAudit, _useTestDb, _db,
  sourceHash, validateAddInput, requireScope,
  addCommitment, _insert, _setStatus,
  getCommitment, getHistory, listCommitments, exportCommitments, countByStatus, countsForPrincipal,
  redactClosedQuotes, redactForErasedContact,
};
