'use strict';

/**
 * QINTEL-R3 intelligence model store: one durable model per watch target (a competitor, supplier, market or other
 * thing the org keeps an eye on). What we track about it (variables and their observed states), what we believe
 * (hypotheses, with the evidence for and against and a falsifier) and what we expect (predictions, scored later).
 *
 * Its OWN SQLite file, intel.db, beside aee.db (opened like proposals.db and lucid-world.db). Every table carries
 * org_id NOT NULL and every query filters on it: another org's id is indistinguishable from one that does not exist
 * (404). The org and the actor always come from the authenticated ctx, never from the body.
 *
 * It is NOT a second evidence store. An evidence ref points at a row that already lives elsewhere, by kind:
 *   research_read  a governed web_read row (research_reads in aee.db, `quox research ask`)
 *   aee_envelope   an AEE envelope id (WARD-witnessed)
 *   note           a NotesQ note id (`quox investigate` notes, research notes)
 *   opportunity    a QuoxProposals opportunity id
 *   finding        a finding id (FND_...)
 *   url            a public http(s) page
 * server.js installs a ref check (setRefCheck) that confirms research_read, aee_envelope, opportunity and finding refs
 * exist IN THE CALLER'S ORG, and an async one (setAsyncRefCheck) for note refs, which the routes run first
 * (preverifyRefs); a note ref that was not preverified while the async check is installed is refused (503). A url ref
 * is accepted on format alone. The optional excerpt is the quoted source text, stored as
 * data only (lib/intel/digest.js keeps it out of any instruction text).
 *
 * Append-only, enforced by triggers as well as by code: intel_states, intel_hypothesis_evidence and
 * intel_hypothesis_events. A hypothesis's current status and confidence are the only mutable fields; every change is
 * an event row, so a reanalysis keeps the full history. Contradicting evidence steps confidence down one band (at
 * low it flips the hypothesis to contradicted); supporting evidence moves open to supported but never raises
 * confidence on its own: raising certainty is a reassessment with a reason. A prediction is resolved once.
 *
 * Undo is a WITHDRAWAL, never an edit or a delete (owner card 01M86TPTJZ779ARWJY4K3X775W): withdrawItem appends one
 * intel_withdrawals row (kind, row id, a required reason, who, when), itself append-only, one per row. Who may withdraw:
 * the actor that added the row, or a person whose LIVE org role is owner or admin (ctx.role, set by the route prelude
 * from the live membership lookup). Reads leave withdrawn items out by default (includeWithdrawn shows them, marked
 * with who, when and why); a withdrawn target hides its whole model, a withdrawn hypothesis hides its evidence.
 * Withdrawn evidence no longer counts in any count or in the certainty rule for later evidence. A hypothesis's STORED
 * status and confidence are an event chain and are never rewritten: when withdrawn evidence moved them (after the last
 * reassessment), the hypothesis is marked confidence_moved_by_withdrawn_evidence and the matching events
 * evidence_withdrawn, so a person can reassess it. Nothing is added to a withdrawn target, hypothesis or prediction.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// QINTEL-INTEL phase 1: `self` is the org itself (at most one live per org), so a comparison has an "us" row.
const TARGET_KINDS = Object.freeze(['competitor', 'supplier', 'market', 'other', 'self']);
const { VALUE_TYPES, parseTyped, typedValue } = require('./values.js');
const HYPOTHESIS_STATUSES = Object.freeze(['open', 'supported', 'contradicted', 'retired']);
const BANDS = Object.freeze(['low', 'medium', 'high']);
const STANCES = Object.freeze(['supports', 'contradicts']);
const OUTCOMES = Object.freeze(['right', 'wrong', 'cannot_determine']);
const REF_KINDS = Object.freeze(['research_read', 'aee_envelope', 'note', 'opportunity', 'finding', 'url']);
const WITHDRAW_KINDS = Object.freeze(['target', 'state', 'hypothesis', 'evidence', 'prediction']);
const MAX_REFS = 20;
const LIST_MAX = 500;

let _db = null;
let _audit = null;
let _refCheck = null;
let _asyncRefCheck = null;
const ASYNC_REF_KINDS = new Set(['note']);
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }
/** fn(orgId, kind, ref) -> true (exists in that org) | false (does not) | undefined (cannot check this kind). */
function setRefCheck(fn) { _refCheck = typeof fn === 'function' ? fn : null; }
/** fn(ctx, kind, ref) -> Promise<true | false | undefined>; throws when its store cannot be read. */
function setAsyncRefCheck(fn) { _asyncRefCheck = typeof fn === 'function' ? fn : null; }

// WARD is append-only and cannot be erased, so envelopes carry ids, kinds and actor only: never names, values,
// statements or excerpts.
function witness(ctx, intent, payload) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: ctx.actorKind === 'human' ? `user.${ctx.userId}` : `${ctx.actorKind}.${ctx.actorId || 'unknown'}`,
      to: 'audit.system',
      intent,
      corr: payload.target_id || payload.hypothesis_id || 'intel',
      org_id: ctx.orgId,
      payload: { org_id: ctx.orgId, actor_kind: ctx.actorKind, ...payload },
    });
  } catch (err) {
    console.warn('[Intel] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

class IntelError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.extra = extra || {};
  }
}

const appendOnly = (t) => `
  CREATE TRIGGER IF NOT EXISTS ${t}_no_update BEFORE UPDATE ON ${t}
    BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ${t}_no_delete BEFORE DELETE ON ${t}
    BEGIN SELECT RAISE(ABORT, '${t} is append-only'); END;`;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS intel_targets (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('competitor','supplier','market','other','self')),
    name TEXT NOT NULL,
    why_watched TEXT,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE TABLE IF NOT EXISTS intel_variables (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, target_id, name)
  );
  CREATE TABLE IF NOT EXISTS intel_states (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    variable_id TEXT NOT NULL,
    value TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    evidence_json TEXT NOT NULL,
    recorded_by_kind TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS intel_states_var ON intel_states (org_id, variable_id, observed_at);
  CREATE TABLE IF NOT EXISTS intel_hypotheses (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    statement TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','supported','contradicted','retired')),
    confidence TEXT NOT NULL CHECK (confidence IN ('low','medium','high')),
    falsifier TEXT,
    review_trigger TEXT,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE TRIGGER IF NOT EXISTS intel_hypotheses_fixed BEFORE UPDATE ON intel_hypotheses
    WHEN NEW.statement IS NOT OLD.statement OR NEW.org_id IS NOT OLD.org_id OR NEW.id IS NOT OLD.id
      OR NEW.target_id IS NOT OLD.target_id OR NEW.falsifier IS NOT OLD.falsifier
    BEGIN SELECT RAISE(ABORT, 'a hypothesis statement and falsifier are fixed; add a new hypothesis instead'); END;
  CREATE TRIGGER IF NOT EXISTS intel_hypotheses_no_delete BEFORE DELETE ON intel_hypotheses
    BEGIN SELECT RAISE(ABORT, 'intel_hypotheses rows are retired, never deleted'); END;
  CREATE TABLE IF NOT EXISTS intel_hypothesis_evidence (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    hypothesis_id TEXT NOT NULL,
    ref_kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    excerpt TEXT,
    stance TEXT NOT NULL CHECK (stance IN ('supports','contradicts')),
    added_by_kind TEXT NOT NULL,
    added_by TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS intel_hev_h ON intel_hypothesis_evidence (org_id, hypothesis_id, at);
  CREATE TABLE IF NOT EXISTS intel_hypothesis_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id TEXT NOT NULL,
    hypothesis_id TEXT NOT NULL,
    verb TEXT NOT NULL CHECK (verb IN ('create','evidence','reassess')),
    from_status TEXT,
    to_status TEXT NOT NULL,
    from_confidence TEXT,
    to_confidence TEXT NOT NULL,
    evidence_id TEXT,
    reason TEXT,
    actor_kind TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS intel_hevents_h ON intel_hypothesis_events (org_id, hypothesis_id, seq);
  CREATE TABLE IF NOT EXISTS intel_predictions (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    hypothesis_id TEXT,
    statement TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    outcome TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','right','wrong','cannot_determine')),
    resolved_reason TEXT,
    resolved_by_kind TEXT,
    resolved_by TEXT,
    resolved_at INTEGER,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE TRIGGER IF NOT EXISTS intel_predictions_resolved_once BEFORE UPDATE ON intel_predictions
    WHEN OLD.outcome <> 'pending'
    BEGIN SELECT RAISE(ABORT, 'intel_predictions: a resolved prediction is final (outcome, statement and due time cannot change)'); END;
  CREATE TRIGGER IF NOT EXISTS intel_predictions_fixed BEFORE UPDATE ON intel_predictions
    WHEN NEW.statement IS NOT OLD.statement OR NEW.due_at IS NOT OLD.due_at OR NEW.org_id IS NOT OLD.org_id
      OR NEW.id IS NOT OLD.id OR NEW.target_id IS NOT OLD.target_id OR NEW.hypothesis_id IS NOT OLD.hypothesis_id
    BEGIN SELECT RAISE(ABORT, 'intel_predictions: the statement and due time are fixed'); END;
  CREATE TRIGGER IF NOT EXISTS intel_predictions_no_delete BEFORE DELETE ON intel_predictions
    BEGIN SELECT RAISE(ABORT, 'intel_predictions is append-only'); END;
  CREATE TABLE IF NOT EXISTS intel_withdrawals (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('target','state','hypothesis','evidence','prediction')),
    row_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, kind, row_id)
  );
  CREATE TABLE IF NOT EXISTS intel_catalogue (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('number','money','text','bool')),
    unit TEXT,
    currency TEXT,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, name)
  );
  ${appendOnly('intel_catalogue')}
  CREATE TABLE IF NOT EXISTS intel_sources (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    url TEXT NOT NULL,
    variable TEXT NOT NULL,
    anchor TEXT,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS intel_sources_t ON intel_sources (org_id, target_id);
  CREATE TABLE IF NOT EXISTS intel_source_removals (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, source_id)
  );
  CREATE TABLE IF NOT EXISTS intel_snapshots (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    research_read_id TEXT NOT NULL,
    url TEXT NOT NULL,
    final_url TEXT,
    title TEXT,
    content_hash TEXT NOT NULL,
    content TEXT NOT NULL,
    truncated INTEGER NOT NULL,
    envelope_id TEXT,
    fetched_at TEXT NOT NULL,
    recorded_by_kind TEXT NOT NULL,
    recorded_by TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS intel_snapshots_s ON intel_snapshots (org_id, source_id, recorded_at);
  -- The saved page text, once per distinct version of a source's page (QINTEL-INTEL phase 3 retention cap). Deliberately
  -- NOT append-only: sources.js keeps only the newest MAX_COPIES_PER_SOURCE versions per source and deletes older text,
  -- witnessed as quox.intel.snapshot.prune. The intel_snapshots row (read id, content hash, when) is never touched.
  CREATE TABLE IF NOT EXISTS intel_snapshot_bodies (
    org_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    content TEXT NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, source_id, content_hash)
  );
  CREATE INDEX IF NOT EXISTS intel_snapshot_bodies_s ON intel_snapshot_bodies (org_id, source_id, last_seen_at);
  CREATE TABLE IF NOT EXISTS intel_changes (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    variable TEXT NOT NULL,
    source_id TEXT,
    snapshot_id TEXT,
    from_state_id TEXT NOT NULL,
    to_state_id TEXT NOT NULL,
    from_value TEXT NOT NULL,
    to_value TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS intel_changes_t ON intel_changes (org_id, target_id, at);
  ${appendOnly('intel_sources')}
  ${appendOnly('intel_source_removals')}
  ${appendOnly('intel_snapshots')}
  ${appendOnly('intel_changes')}
  ${appendOnly('intel_states')}
  ${appendOnly('intel_hypothesis_evidence')}
  ${appendOnly('intel_hypothesis_events')}
  ${appendOnly('intel_withdrawals')}
`;

/**
 * QINTEL-INTEL phase 1 migration: an intel.db made before the `self` kind has intel_targets with the old kind CHECK,
 * which SQLite cannot alter. The table (no triggers, no indexes beyond its key) is rebuilt once, every row copied as
 * is. Existing observations are untouched: a variable name with no catalogue entry reads as text.
 */
function migrateTargetKinds(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'intel_targets'").get();
  if (!row || /'self'/.test(row.sql)) return false;
  db.transaction(() => {
    db.exec('ALTER TABLE intel_targets RENAME TO intel_targets_pre_self');
    db.exec(SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS intel_targets'), SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS intel_variables')));
    db.exec('INSERT INTO intel_targets (org_id, id, kind, name, why_watched, created_by_kind, created_by, created_at) SELECT org_id, id, kind, name, why_watched, created_by_kind, created_by, created_at FROM intel_targets_pre_self ORDER BY rowid');
    db.exec('DROP TABLE intel_targets_pre_self');
  })();
  return true;
}

function ensure(db) {
  db.exec(SCHEMA);
  migrateTargetKinds(db);
  _db = db;
  return db;
}

function openIntelDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'intel.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new Database(file);
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  d.pragma('busy_timeout = 5000');
  return ensure(d);
}

function isReady() { return !!_db; }
/** Test seam: swap the open handle (null = not ready). */
function _setDbForTest(db) { _db = db || null; }
function handle() {
  if (!_db) throw new IntelError('storage_unavailable', 503, 'intel storage is not ready');
  return _db;
}

// ── input helpers ───────────────────────────────────────────────────────────
const newId = (prefix) => `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;

function requireCtx(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new IntelError('org_context_required', 400, 'an org is required');
  if (!ctx.actorKind) throw new IntelError('actor_required', 401, 'an actor is required');
}
const actorOf = (ctx) => String(ctx.actorKind === 'human' ? (ctx.userId || 'unknown') : (ctx.actorId || ctx.userId || 'unknown'));

function str(v, field, max, { required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new IntelError('invalid_input', 400, `${field} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new IntelError('invalid_input', 400, `${field} must be text`);
  const t = v.trim();
  if (required && !t) throw new IntelError('invalid_input', 400, `${field} is required`);
  if (t.length > max) throw new IntelError('invalid_input', 400, `${field} is longer than ${max} characters`);
  return t || null;
}
function oneOf(v, field, allowed) {
  if (!allowed.includes(v)) throw new IntelError('invalid_input', 400, `${field} must be one of ${allowed.join(', ')}`);
  return v;
}
function timeOf(v, field, fallback) {
  if (v === undefined || v === null || v === '') {
    if (fallback !== undefined) return fallback;
    throw new IntelError('invalid_input', 400, `${field} is required (an ISO time)`);
  }
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(ms)) throw new IntelError('invalid_input', 400, `${field} must be an ISO time, e.g. 2026-12-01T09:00:00Z`);
  return ms;
}

/** One evidence ref: { kind, ref }. Format first, then (when installed) the org-scoped existence check. */
function checkRef(ctx, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new IntelError('invalid_input', 400, 'each evidence ref is { kind, ref }');
  const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  if (!REF_KINDS.includes(kind)) throw new IntelError('invalid_input', 400, `evidence kind must be one of ${REF_KINDS.join(', ')}`);
  const ref = str(input.ref, 'evidence ref', 2048, { required: true });
  if (kind === 'url') {
    let u;
    try { u = new URL(ref); } catch { u = null; }
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) throw new IntelError('invalid_input', 400, 'a url evidence ref must be an http(s) url');
  } else if (ref.length > 512 || /\s/.test(ref)) {
    throw new IntelError('invalid_input', 400, `a ${kind} evidence ref is an id (no spaces, at most 512 characters)`);
  }
  if (_asyncRefCheck && ASYNC_REF_KINDS.has(kind)) {
    // Checked before the write (preverifyRefs); a ref that skipped it is never accepted on format alone.
    if (!(ctx.verifiedRefs instanceof Set) || !ctx.verifiedRefs.has(refKey(kind, ref))) {
      throw new IntelError('evidence_ref_unverifiable', 503, `could not check the ${kind} ref; nothing was written, try again`);
    }
  } else if (_refCheck) {
    let ok;
    try { ok = _refCheck(ctx.orgId, kind, ref); } catch (err) {
      throw new IntelError('evidence_ref_unverifiable', 503, `could not check the ${kind} ref; nothing was written, try again`);
    }
    if (ok === false) throw new IntelError('unknown_evidence_ref', 422, `no ${kind} ${ref} in this org`, { kind, ref });
  }
  return { kind, ref };
}
const refKey = (kind, ref) => `${kind}\u0000${ref}`;

/**
 * The async existence checks (note refs), run BEFORE a write by the caller (routes). Returns the Set of verified refs
 * to pass on the ctx as ctx.verifiedRefs. Unknown ref: 422; unreadable store: 503. Malformed input is left to the
 * write's own format checks (it throws there with the reason).
 */
async function preverifyRefs(ctx, list) {
  const verified = new Set();
  if (!_asyncRefCheck || !Array.isArray(list) || list.length > MAX_REFS) return verified;
  for (const input of list) {
    if (!input || typeof input !== 'object') continue;
    const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
    const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
    if (!ASYNC_REF_KINDS.has(kind) || !ref) continue;
    let ok;
    try { ok = await _asyncRefCheck(ctx, kind, ref); } catch (err) {
      throw new IntelError('evidence_ref_unverifiable', 503, `could not check the ${kind} ref; nothing was written, try again`);
    }
    if (ok === false) throw new IntelError('unknown_evidence_ref', 422, `no ${kind} ${ref} in this org`, { kind, ref });
    if (ok === true) verified.add(refKey(kind, ref));
  }
  return verified;
}
function checkRefs(ctx, list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new IntelError('invalid_input', 400, 'evidence must be a list of { kind, ref }');
  if (list.length > MAX_REFS) throw new IntelError('invalid_input', 400, `at most ${MAX_REFS} evidence refs`);
  return list.map((r) => checkRef(ctx, r));
}

// ── reads ───────────────────────────────────────────────────────────────────
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());

function targetRow(db, ctx, id) {
  const r = db.prepare('SELECT * FROM intel_targets WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  if (!r) throw new IntelError('not_found', 404, 'no such watch target');
  return r;
}
function hypothesisRow(db, ctx, id) {
  const r = db.prepare('SELECT * FROM intel_hypotheses WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  if (!r) throw new IntelError('not_found', 404, 'no such hypothesis');
  return r;
}
function predictionRow(db, ctx, id) {
  const r = db.prepare('SELECT * FROM intel_predictions WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  if (!r) throw new IntelError('not_found', 404, 'no such prediction');
  return r;
}

// A row is live unless a withdrawal names it. kind is always one of WITHDRAW_KINDS, written here, never input.
const liveSql = (alias, kind) => `NOT EXISTS (SELECT 1 FROM intel_withdrawals w WHERE w.org_id = ${alias}.org_id AND w.kind = '${kind}' AND w.row_id = ${alias}.id)`;
const withdrawalView = (w) => ({ id: w.id, by_kind: w.actor_kind, by: w.actor, at: iso(w.at), reason: w.reason });
function withdrawalOf(db, ctx, kind, rowId) {
  const w = db.prepare('SELECT * FROM intel_withdrawals WHERE org_id = ? AND kind = ? AND row_id = ?').get(ctx.orgId, kind, String(rowId || ''));
  return w ? withdrawalView(w) : null;
}
/** Every withdrawal under one target, keyed "kind:row_id". */
function withdrawalsFor(db, ctx, targetId) {
  const m = new Map();
  for (const w of db.prepare('SELECT * FROM intel_withdrawals WHERE org_id = ? AND target_id = ?').all(ctx.orgId, targetId)) m.set(`${w.kind}:${w.row_id}`, withdrawalView(w));
  return m;
}
const WITHDRAWN_WHAT = { target: 'watch target', state: 'observed state', hypothesis: 'hypothesis', evidence: 'piece of evidence', prediction: 'prediction' };
/** A write onto a withdrawn record (or one under a withdrawn target) is refused: nothing is added to a withdrawn item. */
function assertNotWithdrawn(db, ctx, kind, rowId) {
  if (withdrawalOf(db, ctx, kind, rowId)) {
    throw new IntelError('withdrawn', 409, `that ${WITHDRAWN_WHAT[kind]} was withdrawn, so nothing was added to it`, { kind });
  }
}

const targetView = (r) => ({
  id: r.id, kind: r.kind, name: r.name, why_watched: r.why_watched,
  created_by_kind: r.created_by_kind, created_by: r.created_by, created_at: iso(r.created_at),
});
const hypothesisView = (r) => ({
  id: r.id, target_id: r.target_id, statement: r.statement, status: r.status, confidence: r.confidence,
  falsifier: r.falsifier, review_trigger: r.review_trigger,
  created_by_kind: r.created_by_kind, created_by: r.created_by, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
});
const predictionView = (r) => ({
  id: r.id, target_id: r.target_id, hypothesis_id: r.hypothesis_id, statement: r.statement, due_at: iso(r.due_at),
  outcome: r.outcome, resolved_reason: r.resolved_reason, resolved_by_kind: r.resolved_by_kind, resolved_by: r.resolved_by,
  resolved_at: iso(r.resolved_at), created_by_kind: r.created_by_kind, created_by: r.created_by, created_at: iso(r.created_at),
});

/** The org's targets with counts. Withdrawn targets are left out unless includeWithdrawn (then marked withdrawn);
 *  withdrawn states, hypotheses, evidence and predictions never count. */
function listTargets(db, ctx, { kind, includeWithdrawn = false } = {}) {
  requireCtx(ctx);
  if (kind !== undefined) oneOf(kind, 'kind', TARGET_KINDS);
  const liveOnly = includeWithdrawn ? '' : ` AND ${liveSql('t', 'target')}`;
  const rows = kind
    ? db.prepare(`SELECT * FROM intel_targets t WHERE t.org_id = ? AND t.kind = ?${liveOnly} ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`).all(ctx.orgId, kind, LIST_MAX)
    : db.prepare(`SELECT * FROM intel_targets t WHERE t.org_id = ?${liveOnly} ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`).all(ctx.orgId, LIST_MAX);
  const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM intel_variables v WHERE v.org_id = @o AND v.target_id = @t
        AND EXISTS (SELECT 1 FROM intel_states s WHERE s.org_id = @o AND s.variable_id = v.id AND ${liveSql('s', 'state')})) AS variables,
      (SELECT COUNT(*) FROM intel_hypotheses h WHERE h.org_id = @o AND h.target_id = @t AND h.status <> 'retired' AND ${liveSql('h', 'hypothesis')}) AS hypotheses,
      (SELECT COUNT(*) FROM intel_hypotheses h WHERE h.org_id = @o AND h.target_id = @t AND h.status = 'contradicted' AND ${liveSql('h', 'hypothesis')}) AS contradicted_hypotheses,
      (SELECT COUNT(*) FROM intel_hypotheses h WHERE h.org_id = @o AND h.target_id = @t AND h.status <> 'retired' AND ${liveSql('h', 'hypothesis')}
        AND EXISTS (SELECT 1 FROM intel_hypothesis_evidence e WHERE e.org_id = @o AND e.hypothesis_id = h.id AND e.stance = 'contradicts' AND ${liveSql('e', 'evidence')})) AS hypotheses_with_counter_evidence,
      (SELECT COUNT(*) FROM intel_predictions p WHERE p.org_id = @o AND p.target_id = @t AND p.outcome = 'pending' AND ${liveSql('p', 'prediction')}) AS pending_predictions`);
  return rows.map((r) => {
    const out = { ...targetView(r), ...counts.get({ o: ctx.orgId, t: r.id }) };
    const w = includeWithdrawn ? withdrawalOf(db, ctx, 'target', r.id) : null;
    if (w) out.withdrawn = w;
    return out;
  });
}

/** The whole model of one target: variables with their state history (newest first), hypotheses with evidence and
 *  events (oldest first), predictions. 404 for another org's id. Withdrawn items are left out unless includeWithdrawn
 *  (then each carries withdrawn: { by_kind, by, at, reason }); a withdrawn target is 410 withdrawn unless
 *  includeWithdrawn. A variable's current value is always its newest live state. */
function getModel(db, ctx, targetId, { includeWithdrawn = false } = {}) {
  requireCtx(ctx);
  const t = targetRow(db, ctx, targetId);
  const W = withdrawalsFor(db, ctx, t.id);
  const wOf = (kind, id) => W.get(`${kind}:${id}`) || null;
  const mark = (obj, kind) => { const w = wOf(kind, obj.id); if (w) obj.withdrawn = w; return obj; };
  const keep = (kind) => (obj) => includeWithdrawn || !wOf(kind, obj.id);
  if (wOf('target', t.id) && !includeWithdrawn) {
    throw new IntelError('withdrawn', 410, 'that watch target was withdrawn; ask to include withdrawn items to see it');
  }
  const variables = db.prepare('SELECT * FROM intel_variables WHERE org_id = ? AND target_id = ? ORDER BY name').all(ctx.orgId, t.id).map((v) => {
    const states = db.prepare('SELECT * FROM intel_states WHERE org_id = ? AND variable_id = ? ORDER BY observed_at DESC, recorded_at DESC, rowid DESC').all(ctx.orgId, v.id)
      .map((s) => ({ id: s.id, value: s.value, observed_at: iso(s.observed_at), evidence: JSON.parse(s.evidence_json), recorded_by_kind: s.recorded_by_kind, recorded_by: s.recorded_by, recorded_at: iso(s.recorded_at) }))
      .filter(keep('state')).map((s) => mark(s, 'state'));
    const current = states.find((s) => !s.withdrawn);
    return { id: v.id, name: v.name, current: current ? current.value : null, states };
  }).filter((v) => v.states.length);
  const hypotheses = db.prepare('SELECT * FROM intel_hypotheses WHERE org_id = ? AND target_id = ? ORDER BY created_at, rowid').all(ctx.orgId, t.id)
    .map((h) => ({ id: h.id, row: h })).filter(keep('hypothesis')).map(({ row: h }) => {
      const evidence = db.prepare('SELECT * FROM intel_hypothesis_evidence WHERE org_id = ? AND hypothesis_id = ? ORDER BY at, rowid').all(ctx.orgId, h.id)
        .map((e) => ({ id: e.id, kind: e.ref_kind, ref: e.ref_id, excerpt: e.excerpt, stance: e.stance, added_by_kind: e.added_by_kind, added_by: e.added_by, at: iso(e.at) }))
        .filter(keep('evidence')).map((e) => mark(e, 'evidence'));
      let lastReassess = 0;
      const events = db.prepare('SELECT * FROM intel_hypothesis_events WHERE org_id = ? AND hypothesis_id = ? ORDER BY seq').all(ctx.orgId, h.id)
        .map((e) => {
          if (e.verb === 'reassess') lastReassess = e.seq;
          const out = { seq: e.seq, verb: e.verb, from_status: e.from_status, to_status: e.to_status, from_confidence: e.from_confidence, to_confidence: e.to_confidence, evidence_id: e.evidence_id, reason: e.reason, actor_kind: e.actor_kind, actor_id: e.actor_id, at: iso(e.at) };
          if (e.evidence_id && wOf('evidence', e.evidence_id)) out.evidence_withdrawn = true;
          return out;
        });
      const out = { ...hypothesisView(h), evidence, events };
      // The stored status and confidence are an event chain, never rewritten: say when withdrawn evidence moved them
      // after the last reassessment, so a person knows to reassess.
      if (events.some((e) => e.evidence_withdrawn && e.seq > lastReassess && (e.from_status !== e.to_status || e.from_confidence !== e.to_confidence))) {
        out.confidence_moved_by_withdrawn_evidence = true;
      }
      return mark(out, 'hypothesis');
    });
  const predictions = db.prepare('SELECT * FROM intel_predictions WHERE org_id = ? AND target_id = ? ORDER BY due_at, rowid').all(ctx.orgId, t.id).map(predictionView)
    .filter(keep('prediction')).map((p) => mark(p, 'prediction'));
  return { target: mark(targetView(t), 'target'), variables, hypotheses, predictions };
}

// ── writes ──────────────────────────────────────────────────────────────────
function createTarget(db, ctx, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const kind = oneOf(typeof body.kind === 'string' ? body.kind.trim() : body.kind, 'kind', TARGET_KINDS);
  const name = str(body.name, 'name', 200, { required: true });
  const why = str(body.why_watched, 'why_watched', 2000);
  const id = newId('tgt');
  db.transaction(() => {
    if (kind === 'self') {
      const mine = db.prepare(`SELECT id FROM intel_targets t WHERE t.org_id = ? AND t.kind = 'self' AND ${liveSql('t', 'target')}`).get(ctx.orgId);
      if (mine) throw new IntelError('self_exists', 409, `your org already has its own row (${mine.id}); there is one self target per org`, { target_id: mine.id });
    }
    db.prepare('INSERT INTO intel_targets (org_id, id, kind, name, why_watched, created_by_kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, id, kind, name, why, ctx.actorKind, actorOf(ctx), now);
  }).immediate();
  witness(ctx, 'quox.intel.target.create', { target_id: id, kind });
  return targetView(targetRow(db, ctx, id));
}

/** Append one observed state of a named variable (created on first use). Never edits an earlier state. */
function observe(db, ctx, targetId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const t = targetRow(db, ctx, targetId);
  assertNotWithdrawn(db, ctx, 'target', t.id);
  const name = str(body.variable, 'variable', 120, { required: true });
  let value = str(body.value, 'value', 4000, { required: true });
  // A catalogued variable keeps its type: the value is parsed and stored in canonical form, or refused.
  const def = catalogueRow(db, ctx, name);
  if (def && def.type !== 'text') {
    const p = parseTyped(def.type, value, { currency: def.currency });
    if (!p.ok) throw new IntelError('invalid_value', 400, `${name} is a ${def.type} variable: ${p.reason}`, { variable: name, type: def.type });
    value = p.value;
  }
  const observedAt = timeOf(body.observed_at, 'observed_at', now);
  const refs = checkRefs(ctx, body.evidence);
  const actor = actorOf(ctx);
  const stateId = newId('st');
  let variableId;
  db.transaction(() => {
    const v = db.prepare('SELECT id FROM intel_variables WHERE org_id = ? AND target_id = ? AND name = ?').get(ctx.orgId, t.id, name);
    variableId = v ? v.id : newId('var');
    if (!v) {
      db.prepare('INSERT INTO intel_variables (org_id, id, target_id, name, created_by_kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.orgId, variableId, t.id, name, ctx.actorKind, actor, now);
    }
    db.prepare('INSERT INTO intel_states (org_id, id, target_id, variable_id, value, observed_at, evidence_json, recorded_by_kind, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, stateId, t.id, variableId, value, observedAt, JSON.stringify(refs), ctx.actorKind, actor, now);
  }).immediate();
  witness(ctx, 'quox.intel.state.observe', { target_id: t.id, variable_id: variableId, state_id: stateId, evidence_refs: refs.length });
  return { id: stateId, target_id: t.id, variable_id: variableId, variable: name, value, observed_at: iso(observedAt), evidence: refs };
}

function appendEvent(db, ctx, h, verb, to, { evidenceId = null, reason = null, now }) {
  db.prepare(`INSERT INTO intel_hypothesis_events (org_id, hypothesis_id, verb, from_status, to_status, from_confidence, to_confidence, evidence_id, reason, actor_kind, actor_id, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(ctx.orgId, h.id, verb, h ? h.status : null, to.status, h ? h.confidence : null, to.confidence, evidenceId, reason, ctx.actorKind, actorOf(ctx), now);
}

function addHypothesis(db, ctx, targetId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const t = targetRow(db, ctx, targetId);
  assertNotWithdrawn(db, ctx, 'target', t.id);
  const statement = str(body.statement, 'statement', 2000, { required: true });
  const confidence = oneOf(body.confidence === undefined ? 'low' : body.confidence, 'confidence', BANDS);
  const falsifier = str(body.falsifier, 'falsifier', 2000);
  const reviewTrigger = str(body.review_trigger, 'review_trigger', 500);
  const id = newId('hyp');
  db.transaction(() => {
    db.prepare(`INSERT INTO intel_hypotheses (org_id, id, target_id, statement, status, confidence, falsifier, review_trigger, created_by_kind, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)`)
      .run(ctx.orgId, id, t.id, statement, confidence, falsifier, reviewTrigger, ctx.actorKind, actorOf(ctx), now, now);
    db.prepare(`INSERT INTO intel_hypothesis_events (org_id, hypothesis_id, verb, from_status, to_status, from_confidence, to_confidence, evidence_id, reason, actor_kind, actor_id, at)
      VALUES (?, ?, 'create', NULL, 'open', NULL, ?, NULL, NULL, ?, ?, ?)`)
      .run(ctx.orgId, id, confidence, ctx.actorKind, actorOf(ctx), now);
  }).immediate();
  witness(ctx, 'quox.intel.hypothesis.create', { target_id: t.id, hypothesis_id: id, confidence });
  return hypothesisView(hypothesisRow(db, ctx, id));
}

/** The status and confidence after one more piece of evidence. Pure: the only place the rule lives. */
function afterEvidence(h, stance, counts) {
  if (h.status === 'retired') return { status: h.status, confidence: h.confidence };
  if (stance === 'contradicts') {
    const i = BANDS.indexOf(h.confidence);
    if (i > 0) return { status: h.status, confidence: BANDS[i - 1] };
    return { status: h.status === 'contradicted' ? h.status : 'contradicted', confidence: 'low' };
  }
  if (h.status === 'open' && counts.supports > counts.contradicts) return { status: 'supported', confidence: h.confidence };
  return { status: h.status, confidence: h.confidence };
}

/** Append evidence for or against a hypothesis and apply the certainty rule. Prior evidence is never touched. */
function addEvidence(db, ctx, hypothesisId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const h0 = hypothesisRow(db, ctx, hypothesisId);
  assertNotWithdrawn(db, ctx, 'target', h0.target_id);
  assertNotWithdrawn(db, ctx, 'hypothesis', h0.id);
  const stance = oneOf(body.stance, 'stance', STANCES);
  const ref = checkRef(ctx, { kind: body.kind, ref: body.ref });
  const excerpt = str(body.excerpt, 'excerpt', 4000);
  const id = newId('hev');
  let next;
  db.transaction(() => {
    const h = hypothesisRow(db, ctx, h0.id);
    db.prepare('INSERT INTO intel_hypothesis_evidence (org_id, id, hypothesis_id, ref_kind, ref_id, excerpt, stance, added_by_kind, added_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, id, h.id, ref.kind, ref.ref, excerpt, stance, ctx.actorKind, actorOf(ctx), now);
    // Withdrawn evidence does not count in the certainty rule.
    const counts = db.prepare(`SELECT SUM(e.stance = 'supports') AS supports, SUM(e.stance = 'contradicts') AS contradicts
      FROM intel_hypothesis_evidence e WHERE e.org_id = ? AND e.hypothesis_id = ? AND ${liveSql('e', 'evidence')}`).get(ctx.orgId, h.id);
    next = afterEvidence(h, stance, { supports: counts.supports || 0, contradicts: counts.contradicts || 0 });
    db.prepare('UPDATE intel_hypotheses SET status = ?, confidence = ?, updated_at = ? WHERE org_id = ? AND id = ?').run(next.status, next.confidence, now, ctx.orgId, h.id);
    appendEvent(db, ctx, h, 'evidence', next, { evidenceId: id, now });
  }).immediate();
  witness(ctx, 'quox.intel.hypothesis.evidence', { target_id: h0.target_id, hypothesis_id: h0.id, evidence_id: id, stance, ref_kind: ref.kind, status: next.status, confidence: next.confidence });
  return { evidence: { id, kind: ref.kind, ref: ref.ref, stance, excerpt }, hypothesis: hypothesisView(hypothesisRow(db, ctx, h0.id)) };
}

/** A reanalysis: set status and or confidence with a reason. Evidence, states and earlier events are kept. */
function reassessHypothesis(db, ctx, hypothesisId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const h0 = hypothesisRow(db, ctx, hypothesisId);
  assertNotWithdrawn(db, ctx, 'target', h0.target_id);
  assertNotWithdrawn(db, ctx, 'hypothesis', h0.id);
  const reason = str(body.reason, 'reason', 2000, { required: true });
  const status = body.status === undefined ? undefined : oneOf(body.status, 'status', HYPOTHESIS_STATUSES);
  const confidence = body.confidence === undefined ? undefined : oneOf(body.confidence, 'confidence', BANDS);
  if (status === undefined && confidence === undefined) throw new IntelError('invalid_input', 400, 'reassess needs a status or a confidence');
  db.transaction(() => {
    const h = hypothesisRow(db, ctx, h0.id);
    const next = { status: status || h.status, confidence: confidence || h.confidence };
    db.prepare('UPDATE intel_hypotheses SET status = ?, confidence = ?, updated_at = ? WHERE org_id = ? AND id = ?').run(next.status, next.confidence, now, ctx.orgId, h.id);
    appendEvent(db, ctx, h, 'reassess', next, { reason, now });
  }).immediate();
  const out = hypothesisView(hypothesisRow(db, ctx, h0.id));
  witness(ctx, 'quox.intel.hypothesis.reassess', { target_id: h0.target_id, hypothesis_id: h0.id, status: out.status, confidence: out.confidence });
  return out;
}

function addPrediction(db, ctx, targetId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const t = targetRow(db, ctx, targetId);
  assertNotWithdrawn(db, ctx, 'target', t.id);
  const statement = str(body.statement, 'statement', 2000, { required: true });
  const dueAt = timeOf(body.due_at, 'due_at');
  let hypothesisId = null;
  if (body.hypothesis_id !== undefined && body.hypothesis_id !== null && body.hypothesis_id !== '') {
    const h = hypothesisRow(db, ctx, body.hypothesis_id);
    if (h.target_id !== t.id) throw new IntelError('invalid_input', 400, 'that hypothesis is about another target');
    assertNotWithdrawn(db, ctx, 'hypothesis', h.id);
    hypothesisId = h.id;
  }
  const id = newId('prd');
  db.prepare(`INSERT INTO intel_predictions (org_id, id, target_id, hypothesis_id, statement, due_at, outcome, created_by_kind, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(ctx.orgId, id, t.id, hypothesisId, statement, dueAt, ctx.actorKind, actorOf(ctx), now);
  witness(ctx, 'quox.intel.prediction.create', { target_id: t.id, prediction_id: id });
  return predictionView(predictionRow(db, ctx, id));
}

function resolvePrediction(db, ctx, predictionId, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const p = predictionRow(db, ctx, predictionId);
  assertNotWithdrawn(db, ctx, 'target', p.target_id);
  assertNotWithdrawn(db, ctx, 'prediction', p.id);
  const outcome = oneOf(body.outcome, 'outcome', OUTCOMES);
  const reason = str(body.reason, 'reason', 2000, { required: true });
  if (p.outcome !== 'pending') throw new IntelError('already_resolved', 409, `this prediction is already resolved (${p.outcome})`, { outcome: p.outcome });
  const info = db.prepare(`UPDATE intel_predictions SET outcome = ?, resolved_reason = ?, resolved_by_kind = ?, resolved_by = ?, resolved_at = ?
    WHERE org_id = ? AND id = ? AND outcome = 'pending'`).run(outcome, reason, ctx.actorKind, actorOf(ctx), now, ctx.orgId, p.id);
  if (info.changes !== 1) throw new IntelError('already_resolved', 409, 'this prediction is already resolved');
  witness(ctx, 'quox.intel.prediction.resolve', { target_id: p.target_id, prediction_id: p.id, outcome });
  return predictionView(predictionRow(db, ctx, p.id));
}

// ── variable catalogue and comparison (QINTEL-INTEL phase 1) ───────────────
// One catalogue per org: a variable name means the same thing on every target, with a type (number, money, text,
// bool), an optional unit and, for money, a currency. Append-only like the states: a definition is never edited.
const CURRENCY_RE = /^[A-Z]{3}$/;
const COMPARE_MAX_VARS = 50;
function catalogueRow(db, ctx, name) {
  return db.prepare('SELECT * FROM intel_catalogue WHERE org_id = ? AND name = ?').get(ctx.orgId, String(name || '')) || null;
}
const catalogueView = (r) => ({
  id: r.id, name: r.name, type: r.type, unit: r.unit, currency: r.currency,
  created_by_kind: r.created_by_kind, created_by: r.created_by, created_at: iso(r.created_at),
});

function listCatalogue(db, ctx) {
  requireCtx(ctx);
  return db.prepare('SELECT * FROM intel_catalogue WHERE org_id = ? ORDER BY created_at, rowid LIMIT ?').all(ctx.orgId, LIST_MAX).map(catalogueView);
}

/** Define a variable in the org's catalogue. A name already defined is 409; a name whose live observations do not
 *  parse as the new type is 409 with the count (nothing is rewritten). */
function defineVariable(db, ctx, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const body = input || {};
  const name = str(body.name, 'name', 120, { required: true });
  const type = oneOf(typeof body.type === 'string' ? body.type.trim() : body.type, 'type', VALUE_TYPES);
  const unit = str(body.unit, 'unit', 40);
  const cur = str(body.currency, 'currency', 3);
  const currency = cur ? cur.toUpperCase() : null;
  if (currency && !CURRENCY_RE.test(currency)) throw new IntelError('invalid_input', 400, 'currency is a three-letter ISO code, e.g. USD');
  if (type === 'money' && !currency) throw new IntelError('invalid_input', 400, 'a money variable needs a currency (a three-letter ISO code, e.g. USD)');
  if (currency && type !== 'money') throw new IntelError('invalid_input', 400, 'only a money variable has a currency');
  const id = newId('cv');
  db.transaction(() => {
    const had = catalogueRow(db, ctx, name);
    if (had) throw new IntelError('already_defined', 409, `${name} is already defined as ${had.type}; a definition is never edited`, { variable: name, type: had.type });
    if (type !== 'text') {
      const values = db.prepare(`SELECT s.value FROM intel_states s JOIN intel_variables v ON v.org_id = s.org_id AND v.id = s.variable_id
        WHERE s.org_id = ? AND v.name = ? AND ${liveSql('s', 'state')}`).all(ctx.orgId, name);
      const bad = values.filter((r) => !parseTyped(type, r.value, { currency }).ok).length;
      if (bad) throw new IntelError('incompatible_values', 409, `${bad} recorded value(s) of ${name} are not ${type} values; withdraw or keep them as text`, { variable: name, count: bad });
    }
    db.prepare('INSERT INTO intel_catalogue (org_id, id, name, type, unit, currency, created_by_kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, id, name, type, unit, currency, ctx.actorKind, actorOf(ctx), now);
  }).immediate();
  witness(ctx, 'quox.intel.variable.define', { catalogue_id: id, type });
  return catalogueView(db.prepare('SELECT * FROM intel_catalogue WHERE org_id = ? AND id = ?').get(ctx.orgId, id));
}

/**
 * The comparison matrix: rows are live targets (the org's own `self` row first, always included), columns are
 * variables, each cell the newest live observation with its typed value, raw text, last-seen time and sources.
 * kind narrows the other rows; vars picks and orders the columns (an unknown name is 400). For number and money
 * columns a cell carries delta_vs_self when the self row has a value.
 */
function compare(db, ctx, { kind, vars } = {}) {
  requireCtx(ctx);
  if (kind !== undefined) oneOf(kind, 'kind', TARGET_KINDS);
  let wanted = null;
  if (vars !== undefined && vars !== null) {
    if (!Array.isArray(vars)) throw new IntelError('invalid_input', 400, 'vars is a list of variable names');
    wanted = [...new Set(vars.map((v) => str(v, 'variable', 120)).filter(Boolean))];
    if (wanted.length > COMPARE_MAX_VARS) throw new IntelError('invalid_input', 400, `at most ${COMPARE_MAX_VARS} variables`);
    if (!wanted.length) wanted = null;
  }
  const live = liveSql('t', 'target');
  const targets = (kind
    ? db.prepare(`SELECT * FROM intel_targets t WHERE t.org_id = ? AND (t.kind = ? OR t.kind = 'self') AND ${live} LIMIT ?`).all(ctx.orgId, kind, LIST_MAX)
    : db.prepare(`SELECT * FROM intel_targets t WHERE t.org_id = ? AND ${live} LIMIT ?`).all(ctx.orgId, LIST_MAX))
    .sort((a, b) => (a.kind === 'self') !== (b.kind === 'self') ? (a.kind === 'self' ? -1 : 1)
      : a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.created_at - b.created_at);
  const ids = new Set(targets.map((t) => t.id));
  const latest = new Map();
  const observedNames = new Set();
  for (const s of db.prepare(`SELECT s.*, v.name AS variable FROM intel_states s JOIN intel_variables v ON v.org_id = s.org_id AND v.id = s.variable_id
      WHERE s.org_id = ? AND ${liveSql('s', 'state')} ORDER BY s.observed_at DESC, s.recorded_at DESC, s.rowid DESC`).all(ctx.orgId)) {
    if (!ids.has(s.target_id)) continue;
    observedNames.add(s.variable);
    const k = `${s.target_id}\u0000${s.variable}`;
    if (!latest.has(k)) latest.set(k, s);
  }
  const catalogue = new Map(listCatalogue(db, ctx).map((c) => [c.name, c]));
  let names;
  if (wanted) {
    const unknown = wanted.filter((n) => !catalogue.has(n) && !observedNames.has(n));
    if (unknown.length) throw new IntelError('unknown_variable', 400, `no variable named ${unknown.join(', ')} is defined or observed in this org`, { variables: unknown });
    names = wanted;
  } else {
    names = [...catalogue.keys(), ...[...observedNames].filter((n) => !catalogue.has(n)).sort()];
  }
  const variables = names.map((n) => {
    const c = catalogue.get(n);
    return c ? { name: n, type: c.type, unit: c.unit, currency: c.currency, defined: true } : { name: n, type: 'text', unit: null, currency: null, defined: false };
  });
  const cellOf = (t, v) => {
    const s = latest.get(`${t.id}\u0000${v.name}`);
    if (!s) return null;
    return {
      value: typedValue(v.type, s.value, { currency: v.currency }), raw: s.value,
      observed_at: iso(s.observed_at), recorded_at: iso(s.recorded_at), state_id: s.id, sources: JSON.parse(s.evidence_json),
    };
  };
  const self = targets.find((t) => t.kind === 'self') || null;
  const rows = targets.map((t) => {
    const cells = {};
    for (const v of variables) cells[v.name] = cellOf(t, v);
    return { target: { id: t.id, kind: t.kind, name: t.name }, cells };
  });
  if (self) {
    const selfCells = rows[0].cells;
    for (const r of rows.slice(1)) {
      for (const v of variables) {
        if (v.type !== 'number' && v.type !== 'money') continue;
        const c = r.cells[v.name]; const sc = selfCells[v.name];
        if (c && sc && typeof c.value === 'number' && typeof sc.value === 'number') c.delta_vs_self = Number((c.value - sc.value).toFixed(6));
      }
    }
  }
  return { as_of: new Date().toISOString(), kind: kind || 'all', self_target_id: self ? self.id : null, variables, rows };
}

// ── withdraw (undo an add) ─────────────────────────────────────────────────
const WITHDRAW_TABLES = Object.freeze({
  target: { table: 'intel_targets', byKind: 'created_by_kind', by: 'created_by' },
  state: { table: 'intel_states', byKind: 'recorded_by_kind', by: 'recorded_by' },
  hypothesis: { table: 'intel_hypotheses', byKind: 'created_by_kind', by: 'created_by' },
  evidence: { table: 'intel_hypothesis_evidence', byKind: 'added_by_kind', by: 'added_by' },
  prediction: { table: 'intel_predictions', byKind: 'created_by_kind', by: 'created_by' },
});
const addedBy = (ctx, row, spec) => row[spec.byKind] === ctx.actorKind && row[spec.by] === actorOf(ctx);
const isPersonAdmin = (ctx) => ctx.actorKind === 'human' && !!ctx.userId && ['owner', 'admin'].includes(String(ctx.role || '').toLowerCase());

/**
 * Withdraw one record: append an intel_withdrawals row; the record itself is never updated or deleted. Another org's id
 * is not_found (404). Only the actor that added the row, or a person whose live role is owner or admin, may withdraw it
 * (403 not_your_record); ownOnly (chat) allows only the actor that added it. A second withdrawal is 409 already_withdrawn.
 */
function withdrawItem(db, ctx, kind, rowId, input, { now = Date.now(), ownOnly = false } = {}) {
  requireCtx(ctx);
  oneOf(kind, 'kind', WITHDRAW_KINDS);
  const spec = WITHDRAW_TABLES[kind];
  const row = db.prepare(`SELECT * FROM ${spec.table} WHERE org_id = ? AND id = ?`).get(ctx.orgId, String(rowId || ''));
  if (!row) throw new IntelError('not_found', 404, `no such ${WITHDRAWN_WHAT[kind]}`);
  const body = input || {};
  const reason = str(body.reason, 'reason', 2000, { required: true });
  const own = addedBy(ctx, row, spec);
  if (!own && ownOnly) {
    throw new IntelError('not_your_record', 403, `this ${WITHDRAWN_WHAT[kind]} was added by someone else; only they, or an org owner or admin, can withdraw it`);
  }
  if (!own && !isPersonAdmin(ctx)) {
    throw new IntelError('not_your_record', 403, `only the person or agent that added this ${WITHDRAWN_WHAT[kind]}, or an org owner or admin, can withdraw it`);
  }
  const targetId = kind === 'target' ? row.id
    : kind === 'evidence' ? hypothesisRow(db, ctx, row.hypothesis_id).target_id
      : row.target_id;
  const id = newId('wd');
  try {
    db.transaction(() => {
      if (withdrawalOf(db, ctx, kind, row.id)) throw new IntelError('already_withdrawn', 409, `this ${WITHDRAWN_WHAT[kind]} is already withdrawn`);
      db.prepare('INSERT INTO intel_withdrawals (org_id, id, kind, row_id, target_id, reason, actor_kind, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.orgId, id, kind, row.id, targetId, reason, ctx.actorKind, actorOf(ctx), now);
    }).immediate();
  } catch (err) {
    if (err instanceof IntelError) throw err;
    if (err && /UNIQUE/.test(String(err.message))) throw new IntelError('already_withdrawn', 409, `this ${WITHDRAWN_WHAT[kind]} is already withdrawn`);
    throw err;
  }
  witness(ctx, `quox.intel.${kind}.withdraw`, { target_id: targetId, withdrawal_id: id, kind, row_id: row.id, own });
  return {
    id, kind, row_id: row.id, target_id: targetId, reason,
    withdrawn_by_kind: ctx.actorKind, withdrawn_by: actorOf(ctx), withdrawn_at: iso(now),
  };
}

module.exports = {
  TARGET_KINDS, HYPOTHESIS_STATUSES, BANDS, STANCES, OUTCOMES, REF_KINDS, WITHDRAW_KINDS, withdrawItem,
  IntelError, ensure, openIntelDb, isReady, handle, setAudit, setRefCheck, setAsyncRefCheck, preverifyRefs, _setDbForTest,
  listTargets, getModel, createTarget, observe, addHypothesis, addEvidence, reassessHypothesis, addPrediction, resolvePrediction,
  afterEvidence, VALUE_TYPES, defineVariable, listCatalogue, compare, migrateTargetKinds,
  // QINTEL-INTEL phase 2 (lib/intel/sources.js): the same input, scoping and witness helpers, never a second copy.
  _h: { requireCtx, str, oneOf, newId, witness, liveSql, targetRow, assertNotWithdrawn, actorOf, iso, catalogueRow, isPersonAdmin },
};
