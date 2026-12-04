'use strict';

/**
 * QUOXPROPOSALS store (P0). Opportunities, proposals, their append-only revisions, decision
 * receipts, decision and create idempotency and the dispatch outbox.
 *
 * Its OWN SQLite file, proposals.db, beside aee.db (opened like the LUCID World Model store).
 * Every table carries org_id NOT NULL and every query filters on it: a proposal in another org
 * is indistinguishable from one that does not exist (404).
 *
 * Producers (agents, services, people) supply CONTENT only: never approval state, identity or
 * grants. The org and the actor always come from the authenticated ctx, never from the body.
 * Receipts are written by lib/proposals/decision.js decide() and nothing else; receipts and
 * revisions are append-only, enforced by triggers as well as by code.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const STATES = Object.freeze(['pending', 'approved', 'rejected', 'superseded', 'expired']);
// P5: states a pending proposal can SHOW without being stored (computed for display and filtering):
// deferred while now < deferred_until, changes_requested until the producer adds a revision.
const EFFECTIVE_STATES = Object.freeze([...STATES, 'deferred', 'changes_requested']);
const RISKS = Object.freeze(['low', 'medium', 'high', 'critical']);
const SOURCE_TYPES = Object.freeze(['opportunity', 'finding']);
// QINTEL-R2: the opportunity lifecycle. P0's 'opportunity' status is migrated to 'qualified' and still accepted as a
// list filter alias (OPP_STATUS_ALIASES); it is never stored again.
const OPP_STATUSES = Object.freeze(['discovered', 'qualifying', 'qualified', 'investigate', 'deferred', 'rejected', 'merged', 'promoted', 'archived']);
const OPP_STATUS_ALIASES = Object.freeze({ opportunity: 'qualified' });
const MAX_JSON_BYTES = 64 * 1024;
const MAX_SOURCES = 50;

let _db = null;
// Witness hook: server.js passes storeAuditEnvelope (AEE envelope, WARD-witnessed at the choke
// point). WARD is append-only, so envelopes carry ids, hashes and actor kind only: never the
// proposal's content, the action body or a decision comment.
let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }
function witness(ctx, intent, payload) {
  if (!_audit) return;
  try {
    const from = ctx.actorKind === 'human' ? `user.${ctx.userId}` : `${ctx.actorKind}.${ctx.actorId || 'unknown'}`;
    _audit({
      type: 'event',
      from,
      to: 'audit.system',
      intent,
      corr: payload.proposal_id || payload.opportunity_id || 'proposals',
      org_id: ctx.orgId,
      payload: { org_id: ctx.orgId, actor_kind: ctx.actorKind, ...payload },
    });
  } catch (err) {
    // Evidence failure never fails the write: the store rows are already durable.
    console.warn('[Proposals] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

class ProposalError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.extra = extra || {};
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS opportunities (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    source_ref TEXT,
    summary TEXT NOT NULL,
    evidence_json TEXT,
    status TEXT NOT NULL DEFAULT 'discovered' CHECK (status IN ('discovered','qualifying','qualified','investigate','deferred','rejected','merged','promoted','archived')),
    producer_key TEXT,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    assessment_json TEXT,
    merged_into TEXT,
    defer_until INTEGER,
    updated_at INTEGER,
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, producer_key)
  );
  -- QINTEL-R2: the opportunity's history, append-only (triggers below). Every create, score and status verb is a row.
  CREATE TABLE IF NOT EXISTS opportunity_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    opportunity_id TEXT NOT NULL,
    org_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human','agent','service')),
    verb TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT,
    payload_json TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS opportunity_events_o ON opportunity_events (org_id, opportunity_id, id);
  CREATE TRIGGER IF NOT EXISTS opportunity_events_no_update BEFORE UPDATE ON opportunity_events
    BEGIN SELECT RAISE(ABORT, 'opportunity_events is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS opportunity_events_no_delete BEFORE DELETE ON opportunity_events
    BEGIN SELECT RAISE(ABORT, 'opportunity_events is append-only'); END;
  CREATE TABLE IF NOT EXISTS proposals (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    current_revision INTEGER NOT NULL,
    current_round INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','approved','rejected','superseded','expired')),
    producer_key TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deferred_until INTEGER,
    assigned_to TEXT,
    changes_requested_round INTEGER,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS proposals_state ON proposals (org_id, state, updated_at);
  CREATE TABLE IF NOT EXISTS proposal_sources (
    org_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('opportunity','finding')),
    source_ref TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proposal_sources_p ON proposal_sources (org_id, proposal_id);
  CREATE TABLE IF NOT EXISTS proposal_revisions (
    org_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    content_json TEXT NOT NULL,
    action_json TEXT NOT NULL,
    action_hash TEXT NOT NULL,
    risk TEXT NOT NULL CHECK (risk IN ('low','medium','high','critical')),
    expires_at INTEGER,
    created_by_kind TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, proposal_id, revision)
  );
  CREATE TABLE IF NOT EXISTS decision_receipts (
    org_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    round INTEGER NOT NULL,
    verb TEXT NOT NULL CHECK (verb IN ('approve','reject','defer','delegate','modify')),
    action_hash TEXT NOT NULL,
    decided_by TEXT NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type = 'human'),
    role TEXT NOT NULL,
    step_up INTEGER NOT NULL DEFAULT 0,
    reason_code TEXT,
    comment TEXT,
    decided_at INTEGER NOT NULL,
    defer_until INTEGER,
    delegate_to TEXT,
    exception TEXT,
    PRIMARY KEY (org_id, receipt_id)
  );
  CREATE TABLE IF NOT EXISTS decision_idempotency (
    org_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, actor_id, idem_key)
  );
  -- QINTEL-R1 (VULCAN on d57265bc7): a subject-bound step-up token spent on a solo-owner decision. One jti, one
  -- decision: a replay hits the primary key. Append-only, written in the decide() transaction with the receipt.
  CREATE TABLE IF NOT EXISTS decision_step_ups (
    org_id TEXT NOT NULL,
    jti TEXT NOT NULL,
    subject TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    used_by TEXT NOT NULL,
    used_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, jti)
  );
  CREATE TRIGGER IF NOT EXISTS decision_step_ups_no_update BEFORE UPDATE ON decision_step_ups
    BEGIN SELECT RAISE(ABORT, 'decision_step_ups is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS decision_step_ups_no_delete BEFORE DELETE ON decision_step_ups
    BEGIN SELECT RAISE(ABORT, 'decision_step_ups is append-only'); END;
  CREATE TABLE IF NOT EXISTS proposal_idempotency (
    org_id TEXT NOT NULL,
    producer_kind TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, producer_kind, producer_id, idem_key)
  );
  CREATE TABLE IF NOT EXISTS dispatch_outbox (
    org_id TEXT NOT NULL,
    operation_id TEXT PRIMARY KEY,
    receipt_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending','claimed','acked','failed','retired')),
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_until INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    next_attempt_at INTEGER,
    terminal INTEGER NOT NULL DEFAULT 0,
    retired_at INTEGER,
    retired_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS dispatch_outbox_status ON dispatch_outbox (status, claimed_until);
  CREATE TABLE IF NOT EXISTS handoff_results (
    org_id TEXT NOT NULL,
    operation_id TEXT PRIMARY KEY,
    proposal_id TEXT NOT NULL,
    roadmap_id TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    ref TEXT,
    outcome TEXT,
    verified_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS handoff_results_p ON handoff_results (org_id, proposal_id);
  -- quox#1841: the chat filing caps (proposals_draft, proposals_from_seo) as durable claims, so a collector restart
  -- keeps the per-turn and per-org hourly caps. One row per NEW filing; a replay or a refused filing releases its row.
  CREATE TABLE IF NOT EXISTS proposal_filing_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tool TEXT NOT NULL,
    org_id TEXT NOT NULL,
    turn_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS proposal_filing_claims_org ON proposal_filing_claims (tool, org_id, created_at);
  CREATE INDEX IF NOT EXISTS proposal_filing_claims_turn ON proposal_filing_claims (tool, turn_key, created_at);
  -- P4: one inbox card per (proposal, revision, round), queued in the SAME transaction as the revision it
  -- announces, filed and later closed by lib/proposals/inboxCards.js. Navigation only: the card links to the
  -- decision page and carries no decide action.
  CREATE TABLE IF NOT EXISTS proposal_inbox_cards (
    org_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    round INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','minting','filed','failed','retired','closed')),
    inbox_item_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    claimed_until INTEGER,
    last_error TEXT,
    closed_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, proposal_id, revision, round)
  );
  CREATE INDEX IF NOT EXISTS proposal_inbox_cards_status ON proposal_inbox_cards (status, next_attempt_at);
  CREATE TRIGGER IF NOT EXISTS decision_receipts_no_update BEFORE UPDATE ON decision_receipts
    BEGIN SELECT RAISE(ABORT, 'decision_receipts is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS decision_receipts_no_delete BEFORE DELETE ON decision_receipts
    BEGIN SELECT RAISE(ABORT, 'decision_receipts is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS proposal_revisions_no_update BEFORE UPDATE ON proposal_revisions
    BEGIN SELECT RAISE(ABORT, 'proposal_revisions is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS proposal_revisions_no_delete BEFORE DELETE ON proposal_revisions
    BEGIN SELECT RAISE(ABORT, 'proposal_revisions is append-only'); END;
`;

// P1: dispatch_outbox gained retry columns and a 'retired' status. SQLite cannot alter a CHECK,
// so a table created by P0 (its CHECK has no 'retired') is rebuilt in place, the standard SQLite
// dance (as lib/inboxq/store.js widenMessagesUidToNullable does): create the new shape under a
// temp name, copy every row with an explicit column list, drop, rename, recreate the index, all
// in one transaction. Existing rows keep their values; the new columns start NULL / 0. Guarded by
// the stored CREATE TABLE text, so it is a one-time no-op on every later boot.
const OUTBOX_P0_COLUMNS = 'org_id, operation_id, receipt_id, status, attempts, claimed_until, last_error, created_at, updated_at';
function migrateDispatchOutbox(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'dispatch_outbox'").get();
  if (!row || /'retired'/.test(row.sql)) return;
  const table = SCHEMA.match(/CREATE TABLE IF NOT EXISTS dispatch_outbox \([\s\S]*?\n  \);/)[0]
    .replace('CREATE TABLE IF NOT EXISTS dispatch_outbox', 'CREATE TABLE dispatch_outbox_p1');
  db.transaction(() => {
    db.exec(table);
    db.exec(`INSERT INTO dispatch_outbox_p1 (${OUTBOX_P0_COLUMNS}) SELECT ${OUTBOX_P0_COLUMNS} FROM dispatch_outbox`);
    db.exec('DROP TABLE dispatch_outbox');
    db.exec('ALTER TABLE dispatch_outbox_p1 RENAME TO dispatch_outbox');
    db.exec('CREATE INDEX IF NOT EXISTS dispatch_outbox_status ON dispatch_outbox (status, claimed_until)');
  }).immediate();
}

// P5: the status verbs (defer, delegate, modify) write receipts too, so decision_receipts takes three more
// verbs, records defer_until / delegate_to, and its one-receipt-per-round rule narrows to the TERMINAL
// verbs (a partial unique index): several status receipts may share a round, approve or reject still
// happens once. A P0 table (its CHECK has no 'defer') is rebuilt in place the same way as the outbox:
// new shape under a temp name, every row copied with an explicit column list, drop, rename, then the
// append-only triggers and the index recreated, all in one transaction. DROP TABLE does not fire the
// delete trigger. Guarded by the stored CREATE TABLE text, so later boots are a no-op.
const RECEIPTS_P0_COLUMNS = 'org_id, receipt_id, proposal_id, revision, round, verb, action_hash, decided_by, actor_type, role, step_up, reason_code, comment, decided_at';
const RECEIPT_TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS decision_receipts_no_update BEFORE UPDATE ON decision_receipts
    BEGIN SELECT RAISE(ABORT, 'decision_receipts is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS decision_receipts_no_delete BEFORE DELETE ON decision_receipts
    BEGIN SELECT RAISE(ABORT, 'decision_receipts is append-only'); END;
`;
const RECEIPT_ONE_DECISION_INDEX = "CREATE UNIQUE INDEX IF NOT EXISTS decision_receipts_one_decision ON decision_receipts (org_id, proposal_id, revision, round) WHERE verb IN ('approve','reject')";
function migrateDecisionReceipts(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision_receipts'").get();
  if (row && !/'defer'/.test(row.sql)) {
    const table = SCHEMA.match(/CREATE TABLE IF NOT EXISTS decision_receipts \([\s\S]*?\n  \);/)[0]
      .replace('CREATE TABLE IF NOT EXISTS decision_receipts', 'CREATE TABLE decision_receipts_p5');
    db.transaction(() => {
      // Re-check inside the IMMEDIATE transaction: another connection may have migrated between the read
      // above and taking the write lock (VULCAN LOW 2026-11-14).
      const again = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision_receipts'").get();
      if (!again || /'defer'/.test(again.sql)) return;
      db.exec(table);
      db.exec(`INSERT INTO decision_receipts_p5 (${RECEIPTS_P0_COLUMNS}) SELECT ${RECEIPTS_P0_COLUMNS} FROM decision_receipts ORDER BY rowid`);
      db.exec('DROP TABLE decision_receipts');
      db.exec('ALTER TABLE decision_receipts_p5 RENAME TO decision_receipts');
      db.exec(RECEIPT_TRIGGERS);
      db.exec(RECEIPT_ONE_DECISION_INDEX);
    }).immediate();
  }
  db.exec(RECEIPT_ONE_DECISION_INDEX);
}

// P5: additive proposal columns (deferred_until, assigned_to, changes_requested_round). New columns only.
const PROPOSAL_P5_COLUMNS = Object.freeze([['deferred_until', 'INTEGER'], ['assigned_to', 'TEXT'], ['changes_requested_round', 'INTEGER']]);
function migrateProposalColumns(db) {
  const have = new Set(db.prepare('PRAGMA table_info(proposals)').all().map((c) => c.name));
  for (const [name, type] of PROPOSAL_P5_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE proposals ADD COLUMN ${name} ${type}`);
  }
}

// QINTEL-R1: a receipt names a governed exception to the self-decision rule ('solo_owner_on_behalf'), or null.
// Additive, nullable, LAST column, added once if missing: existing receipts and their column order are untouched.
function migrateReceiptException(db) {
  const cols = db.prepare('PRAGMA table_info(decision_receipts)').all().map((c) => c.name);
  if (cols.length && !cols.includes('exception')) db.exec('ALTER TABLE decision_receipts ADD COLUMN exception TEXT');
}

// QINTEL-Q6: a revision an agent filed for a person (chat's proposals_draft) records that person as on_behalf_of,
// so they cannot decide it alone (decision.js self-decision rule). Additive, nullable, added once if missing.
function migrateRevisionOnBehalfOf(db) {
  const cols = db.prepare('PRAGMA table_info(proposal_revisions)').all().map((c) => c.name);
  if (cols.length && !cols.includes('on_behalf_of')) db.exec('ALTER TABLE proposal_revisions ADD COLUMN on_behalf_of TEXT');
}

// QINTEL-R2: the opportunities CHECK gains the lifecycle statuses and the table gains assessment_json, merged_into,
// defer_until and updated_at. A P0 table (its CHECK has no 'qualified') is rebuilt in place the same way as the outbox
// and the receipts: new shape under a temp name, every row copied with an explicit column list ('opportunity' mapped
// to 'qualified'), drop, rename, all in one IMMEDIATE transaction re-checked under the write lock. Guarded by the
// stored CREATE TABLE text, so later boots are a no-op.
const OPP_P0_COLUMNS = 'org_id, id, source_ref, summary, evidence_json, status, producer_key, created_by_kind, created_by, created_at';
const OPP_P0_SELECT = "org_id, id, source_ref, summary, evidence_json, CASE status WHEN 'opportunity' THEN 'qualified' ELSE status END, producer_key, created_by_kind, created_by, created_at";
function migrateOpportunities(db) {
  const stored = () => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'opportunities'").get();
  const row = stored();
  if (!row || /'qualified'/.test(row.sql)) return;
  const table = SCHEMA.match(/CREATE TABLE IF NOT EXISTS opportunities \([\s\S]*?\n  \);/)[0]
    .replace('CREATE TABLE IF NOT EXISTS opportunities', 'CREATE TABLE opportunities_r2');
  db.transaction(() => {
    const again = stored();
    if (!again || /'qualified'/.test(again.sql)) return;
    db.exec(table);
    db.exec(`INSERT INTO opportunities_r2 (${OPP_P0_COLUMNS}) SELECT ${OPP_P0_SELECT} FROM opportunities ORDER BY rowid`);
    db.exec('DROP TABLE opportunities');
    db.exec('ALTER TABLE opportunities_r2 RENAME TO opportunities');
  }).immediate();
}

/** Create the tables on a connection without making it the default (a second connection in a race). */
// P4 follow-up: cards are queued when a revision is written, so a proposal already pending when P4 shipped had none.
// Queue its card at the current revision and round. Idempotent (the primary key absorbs a re-run), never touches an
// existing card, and an expired one is closed locally by the next inbox-card tick without being filed.
function backfillInboxCards(db) {
  const now = Date.now();
  db.prepare(`INSERT INTO proposal_inbox_cards (org_id, proposal_id, revision, round, status, attempts, created_at, updated_at)
    SELECT p.org_id, p.id, p.current_revision, p.current_round, 'pending', 0, ?, ? FROM proposals p
    WHERE p.state = 'pending'
    ON CONFLICT (org_id, proposal_id, revision, round) DO NOTHING`).run(now, now);
}

function migrate(db) { db.exec(SCHEMA); migrateOpportunities(db); migrateDispatchOutbox(db); migrateProposalColumns(db); migrateDecisionReceipts(db); migrateReceiptException(db); migrateRevisionOnBehalfOf(db); backfillInboxCards(db); return db; }

/** Create the tables and make this connection the one the routes use. */
function ensure(db) { migrate(db); _db = db; return db; }

function openProposalsDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'proposals.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new Database(file);
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  d.pragma('busy_timeout = 5000');
  return ensure(d);
}

function isReady() { return !!_db; }
function handle() {
  if (!_db) throw new ProposalError('storage_unavailable', 503, 'proposals storage is not ready');
  return _db;
}

// ── hashing ─────────────────────────────────────────────────────────────────
function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function actionHash(action) { return sha256(canonicalJson(action)); }

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(8).toString('hex')}`;
}

// ── ctx + producer rule ─────────────────────────────────────────────────────
function requireCtx(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new ProposalError('org_context_required', 400, 'an authenticated org is required');
  if (!['human', 'agent', 'service'].includes(ctx.actorKind)) throw new ProposalError('actor_required', 401, 'an authenticated actor is required');
  return ctx;
}
function producerId(ctx) {
  if (ctx.actorKind === 'human') return String(ctx.userId || 'unknown');
  return String(ctx.actorId || ctx.actorKind);
}
/** The person an agent or service producer acts for (set by the platform from the turn, never from a body), or null. */
function onBehalfOf(ctx) {
  if (ctx.actorKind === 'human') return null;
  return typeof ctx.onBehalfOf === 'string' && ctx.onBehalfOf ? ctx.onBehalfOf : null;
}

// A producer body may carry content, never approval state, identity or grants. Checked on the
// TOP-LEVEL keys of the request body; content and action are opaque producer payloads.
const FORBIDDEN_EXACT = new Set(['state', 'status', 'grants', 'grant', 'org_id', 'orgid', 'user_id', 'userid', 'role', 'step_up', 'receipt', 'receipt_id', 'decision']);
const FORBIDDEN_PREFIX = ['decided', 'actor', 'approved', 'approval', 'created_by'];
function forbiddenProducerFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  return Object.keys(body).filter((k) => {
    const n = k.toLowerCase();
    return FORBIDDEN_EXACT.has(n) || FORBIDDEN_PREFIX.some((p) => n.startsWith(p));
  });
}
function assertProducerBody(body) {
  const bad = forbiddenProducerFields(body);
  if (bad.length) {
    throw new ProposalError('producer_field_forbidden', 422, `a producer supplies content only; these fields are set by the platform: ${bad.join(', ')}`, { fields: bad });
  }
}

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function jsonOf(v, what) {
  const s = JSON.stringify(v);
  if (Buffer.byteLength(s, 'utf8') > MAX_JSON_BYTES) throw new ProposalError('too_large', 413, `${what} is larger than ${MAX_JSON_BYTES} bytes`);
  return s;
}
function toMs(v, what) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(n) || n <= 0) throw new ProposalError('invalid_input', 400, `${what} must be a timestamp`);
  return Math.floor(n);
}
// ── P2a: the QuoxPlan handoff action kind ───────────────────────────────────
// action.quoxplan_handoff = { roadmap_id, stream: { id, name, summary?, tier?, tags?, effort? } }.
// Checked at create and revise so a bad handoff is a 422 now, never a terminal failure at
// dispatch. Every other action shape stays opaque (the P1 QuoxFlow path), unchanged.
const HANDOFF_KEY = 'quoxplan_handoff';
const STREAM_ID_RE = /^[A-Z0-9][A-Z0-9-]{1,63}$/;
const HANDOFF_SUMMARY_MAX = 2000;
const HANDOFF_NAME_MAX = 200;
const HANDOFF_TAGS_MAX = 8; // QINTEL-Q6 (VULCAN LOW): bounded tags
const HANDOFF_TAG_LEN_MAX = 64;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const present = (o, k) => has(o, k) && o[k] !== undefined && o[k] !== null;
function badHandoff(msg) { return new ProposalError('invalid_input', 422, msg); }
function validateHandoffAction(action) {
  if (!isPlainObject(action) || !has(action, HANDOFF_KEY)) return;
  if (has(action, 'quoxflow')) throw badHandoff('an action is either a quoxflow action or a quoxplan_handoff, never both');
  const h = action[HANDOFF_KEY];
  if (!isPlainObject(h)) throw badHandoff('quoxplan_handoff must be an object');
  if (typeof h.roadmap_id !== 'string' || !h.roadmap_id.trim() || h.roadmap_id.length > 200) throw badHandoff('quoxplan_handoff.roadmap_id is required');
  const s = h.stream;
  if (!isPlainObject(s)) throw badHandoff('quoxplan_handoff.stream is required');
  if (typeof s.id !== 'string' || !STREAM_ID_RE.test(s.id)) throw badHandoff('quoxplan_handoff.stream.id must match ^[A-Z0-9][A-Z0-9-]{1,63}$');
  if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > HANDOFF_NAME_MAX) throw badHandoff(`quoxplan_handoff.stream.name is required (at most ${HANDOFF_NAME_MAX} characters)`);
  if (present(s, 'summary') && (typeof s.summary !== 'string' || s.summary.length > HANDOFF_SUMMARY_MAX)) throw badHandoff(`quoxplan_handoff.stream.summary must be at most ${HANDOFF_SUMMARY_MAX} characters`);
  if (present(s, 'tier') && !(Number.isInteger(s.tier) && s.tier >= 0 && s.tier <= 5)) throw badHandoff('quoxplan_handoff.stream.tier must be an integer from 0 to 5');
  if (present(s, 'tags') && !(Array.isArray(s.tags) && s.tags.every((t) => typeof t === 'string'))) throw badHandoff('quoxplan_handoff.stream.tags must be a list of strings');
  if (present(s, 'tags') && (s.tags.length > HANDOFF_TAGS_MAX || s.tags.some((t) => t.length > HANDOFF_TAG_LEN_MAX))) throw badHandoff(`quoxplan_handoff.stream.tags must be at most ${HANDOFF_TAGS_MAX} tags of at most ${HANDOFF_TAG_LEN_MAX} characters`);
  if (present(s, 'effort') && (typeof s.effort !== 'string' || s.effort.length > 100)) throw badHandoff('quoxplan_handoff.stream.effort must be a string of at most 100 characters');
}
/** The handoff an action asks for ({ roadmap_id, stream } with only the fields given), or null. */
function handoffOf(action) {
  if (!isPlainObject(action) || !has(action, HANDOFF_KEY) || !isPlainObject(action[HANDOFF_KEY])) return null;
  const h = action[HANDOFF_KEY];
  const s = isPlainObject(h.stream) ? h.stream : {};
  const stream = { id: s.id, name: s.name };
  for (const k of ['summary', 'tier', 'tags', 'effort']) if (present(s, k)) stream[k] = s[k];
  return { roadmap_id: h.roadmap_id, stream };
}

function revisionFields(input) {
  if (!isPlainObject(input.content)) throw new ProposalError('invalid_input', 400, 'content must be an object');
  if (!isPlainObject(input.action)) throw new ProposalError('invalid_input', 400, 'action must be an object');
  validateHandoffAction(input.action);
  if (!RISKS.includes(input.risk)) throw new ProposalError('invalid_input', 400, `risk must be one of ${RISKS.join(', ')}`);
  return {
    content_json: jsonOf(input.content, 'content'),
    action_json: jsonOf(input.action, 'action'),
    action_hash: actionHash(input.action),
    risk: input.risk,
    expires_at: toMs(input.expires_at, 'expires_at'),
  };
}
function sourcesOf(input) {
  const s = input.sources === undefined ? [] : input.sources;
  if (!Array.isArray(s) || s.length > MAX_SOURCES) throw new ProposalError('invalid_input', 400, `sources must be a list of at most ${MAX_SOURCES}`);
  return s.map((x) => {
    if (!isPlainObject(x) || !SOURCE_TYPES.includes(x.type) || typeof x.ref !== 'string' || !x.ref.trim() || x.ref.length > 512) {
      throw new ProposalError('invalid_input', 400, `each source needs type (${SOURCE_TYPES.join('|')}) and ref`);
    }
    return { type: x.type, ref: x.ref.trim() };
  });
}
function optStr(v, what, max) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > max) throw new ProposalError('invalid_input', 400, `${what} must be a string of at most ${max} characters`);
  return v;
}

// ── reads ───────────────────────────────────────────────────────────────────
function proposalRow(db, orgId, id) {
  return db.prepare('SELECT * FROM proposals WHERE org_id = ? AND id = ?').get(orgId, String(id));
}
function revisionRow(db, orgId, id, revision) {
  return db.prepare('SELECT * FROM proposal_revisions WHERE org_id = ? AND proposal_id = ? AND revision = ?').get(orgId, String(id), revision);
}
function effectiveState(state, rev, now) {
  return state === 'pending' && rev && rev.expires_at && rev.expires_at <= now ? 'expired' : state;
}
/**
 * P5: the state a proposal SHOWS. Expiry wins; then a modify on the current round shows
 * changes_requested (a new revision bumps the round and clears it); then a defer shows deferred while
 * now < deferred_until. The stored state stays pending throughout.
 */
function effectiveProposalState(p, rev, now) {
  const base = effectiveState(p.state, rev, now);
  if (base !== 'pending') return base;
  if (p.changes_requested_round !== null && p.changes_requested_round !== undefined && p.changes_requested_round === p.current_round) return 'changes_requested';
  if (p.deferred_until && now < p.deferred_until) return 'deferred';
  return base;
}
function parse(s) { try { return JSON.parse(s); } catch { return null; } }
// SCOUT-PROPOSALS: the one-line plain summary a list row carries: the first sentence of content.summary (a string
// only), cut to SUMMARY_MAX characters; else the title. Producer text, never trusted, only trimmed.
const SUMMARY_MAX = 140;
function summaryLine(content, title) {
  const raw = content && typeof content.summary === 'string' ? content.summary.replace(/\s+/g, ' ').trim() : '';
  if (!raw) return title || null;
  return firstSentence(raw);
}
function firstSentence(raw) {
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(raw);
  const first = (m ? m[0] : raw).trim();
  return first.length > SUMMARY_MAX ? `${first.slice(0, SUMMARY_MAX - 1).trimEnd()}…` : first;
}
// PRAXIS 2026-11-21: a title-only proposal whose action is a quoxplan_handoff (the 20 Nov hand-filed cards) keeps its
// reasoning in the handoff stream's summary. With no content.summary, the row summarises from that (the same producer's
// text, only trimmed) and says so (summary_source), instead of repeating the bare title.
function summaryOf(content, action, title) {
  if (content && typeof content.summary === 'string' && content.summary.trim()) return { text: summaryLine(content, title), source: 'content' };
  const h = action && typeof action === 'object' ? action[HANDOFF_KEY] : null;
  const st = h && typeof h === 'object' && h.stream && typeof h.stream === 'object' && typeof h.stream.summary === 'string'
    ? h.stream.summary.replace(/\s+/g, ' ').trim() : '';
  if (st) return { text: firstSentence(st), source: 'handoff_stream' };
  return { text: title || null, source: 'title' };
}
function view(db, p, now, { full = true } = {}) {
  const rev = revisionRow(db, p.org_id, p.id, p.current_revision);
  const content = rev ? parse(rev.content_json) : null;
  const title = content && (content.title || content.summary) ? String(content.title || content.summary) : null;
  const sum = summaryOf(content, rev ? parse(rev.action_json) : null, title);
  const out = {
    id: p.id,
    state: p.state,
    effective_state: effectiveProposalState(p, rev, now),
    current_revision: p.current_revision,
    current_round: p.current_round,
    risk: rev ? rev.risk : null,
    expires_at: rev ? rev.expires_at : null,
    action_hash: rev ? rev.action_hash : null,
    title,
    summary: sum.text,
    summary_source: sum.source,
    producer_key: p.producer_key,
    deferred_until: p.deferred_until || null,
    assigned_to: p.assigned_to || null,
    created_by_kind: rev ? rev.created_by_kind : null,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
  if (full) {
    out.content = content;
    out.action = rev ? parse(rev.action_json) : null;
    out.sources = db.prepare('SELECT source_type, source_ref FROM proposal_sources WHERE org_id = ? AND proposal_id = ? ORDER BY rowid').all(p.org_id, p.id);
    if (handoffOf(out.action)) out.handoff = handoffView(db, p, out.effective_state);
  }
  return out;
}

/**
 * P2a, read only: where a quoxplan_handoff proposal's handoff stands. Approve is not handoff: the
 * receipt says approved at once, this moves separately with the outbox row and handoff_results.
 *   pending    awaiting approval, or approved and not yet handed off (or waiting to retry)
 *   submitted  the stream exists in QuoxPlan and was read back (verified_at)
 *   failed     the last attempt failed; it will be retried after its backoff
 *   retired    given up (terminal answer or too many attempts); never retried
 * null for a proposal that was never approved and can no longer be (rejected, expired, superseded).
 */
function handoffView(db, p, effective) {
  const none = { state: 'pending', ref: null, verified_at: null, error: null };
  const o = db.prepare(`SELECT o.operation_id, o.status, o.last_error FROM decision_receipts r
    JOIN dispatch_outbox o ON o.org_id = r.org_id AND o.receipt_id = r.receipt_id
    WHERE r.org_id = ? AND r.proposal_id = ? AND r.verb = 'approve' ORDER BY r.decided_at DESC LIMIT 1`).get(p.org_id, p.id);
  if (!o) return effective === 'pending' || effective === 'approved' ? none : null;
  const h = db.prepare('SELECT ref, verified_at, last_error FROM handoff_results WHERE org_id = ? AND operation_id = ?').get(p.org_id, o.operation_id);
  const error = (h && h.last_error) || o.last_error || null;
  if (o.status === 'acked' && h && h.verified_at) return { state: 'submitted', ref: h.ref, verified_at: h.verified_at, error: null };
  if (o.status === 'retired') return { state: 'retired', ref: null, verified_at: null, error };
  if (o.status === 'failed') return { state: 'failed', ref: null, verified_at: null, error };
  return { ...none, error };
}

/** The risk of one exact revision (immutable: revisions are append-only), or null. */
function revisionRisk(db, orgId, id, revision) {
  const r = db.prepare('SELECT risk FROM proposal_revisions WHERE org_id = ? AND proposal_id = ? AND revision = ?').get(orgId, String(id), revision);
  return r ? r.risk : null;
}

function getProposal(db, ctx, id, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const p = proposalRow(db, ctx.orgId, id);
  if (!p) throw new ProposalError('not_found', 404, 'no such proposal');
  return view(db, p, now);
}

/** The WHERE fragment and params for one effective-state filter (shared by the list and its count). */
function stateFilter(state) {
  if (state !== undefined && !EFFECTIVE_STATES.includes(state)) throw new ProposalError('invalid_input', 400, `state must be one of ${EFFECTIVE_STATES.join(', ')}`);
  // Filter in SQL BEFORE the limit, on the effective state: a stored pending row past its current
  // revision's expiry counts as expired, never as pending. Read-only: nothing is rewritten.
  const expiredNow = 'r.expires_at IS NOT NULL AND r.expires_at <= @now';
  // P5: same precedence as effectiveProposalState (expired, changes_requested, deferred, pending).
  const changesNow = 'p.changes_requested_round IS NOT NULL AND p.changes_requested_round = p.current_round';
  const deferredNow = 'p.deferred_until IS NOT NULL AND p.deferred_until > @now';
  let where = '';
  if (state === 'pending') where = `AND p.state = 'pending' AND NOT (${expiredNow}) AND NOT (${changesNow}) AND NOT (${deferredNow})`;
  else if (state === 'expired') where = `AND (p.state = 'expired' OR (p.state = 'pending' AND ${expiredNow}))`;
  else if (state === 'changes_requested') where = `AND p.state = 'pending' AND NOT (${expiredNow}) AND ${changesNow}`;
  else if (state === 'deferred') where = `AND p.state = 'pending' AND NOT (${expiredNow}) AND NOT (${changesNow}) AND ${deferredNow}`;
  else if (state) where = 'AND p.state = @state';
  return { where, params: state && STATES.includes(state) && state !== 'pending' && state !== 'expired' ? { state } : {} };
}
const LIST_FROM = `FROM proposals p
    JOIN proposal_revisions r ON r.org_id = p.org_id AND r.proposal_id = p.id AND r.revision = p.current_revision
    WHERE p.org_id = @org`;
function offsetOf(offset) {
  if (offset === undefined || offset === null) return 0;
  const n = Number(offset);
  if (!Number.isInteger(n) || n < 0) throw new ProposalError('invalid_input', 400, 'offset must be a whole number of at least 0');
  return n;
}

/**
 * List proposals, newest first. `state` filters on the EFFECTIVE state (a pending one past its expiry is expired), in
 * SQL before the limit. SCOUT-PROPOSALS: `offset` skips that many rows, so a caller pages through every proposal;
 * countProposals gives the total for the same filter.
 */
function listProposals(db, ctx, { state, now = Date.now(), limit = 200, offset = 0 } = {}) {
  requireCtx(ctx);
  const { where, params } = stateFilter(state);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const off = offsetOf(offset);
  const rows = db.prepare(`SELECT p.* ${LIST_FROM} ${where}
    ORDER BY p.updated_at DESC, p.rowid DESC LIMIT @lim OFFSET @off`).all({ org: ctx.orgId, now, lim, off, ...params });
  return rows.map((p) => view(db, p, now, { full: false }));
}

/** SCOUT-PROPOSALS: how many proposals match one effective-state filter (the list's true total, beyond any page). */
function countProposals(db, ctx, { state, now = Date.now() } = {}) {
  requireCtx(ctx);
  const { where, params } = stateFilter(state);
  return db.prepare(`SELECT COUNT(*) AS n ${LIST_FROM} ${where}`).get({ org: ctx.orgId, now, ...params }).n;
}

function listReceipts(db, ctx, id) {
  requireCtx(ctx);
  if (!proposalRow(db, ctx.orgId, id)) throw new ProposalError('not_found', 404, 'no such proposal');
  return db.prepare('SELECT * FROM decision_receipts WHERE org_id = ? AND proposal_id = ? ORDER BY decided_at, revision, round, rowid').all(ctx.orgId, String(id));
}

// ── producer writes ─────────────────────────────────────────────────────────
// The rows of one new proposal (revision 1 + sources). No transaction of its own: callers wrap it.
function insertProposal(db, ctx, id, f, sources, producerKey, now) {
  db.prepare('INSERT INTO proposals (org_id, id, current_revision, current_round, state, producer_key, created_at, updated_at) VALUES (?, ?, 1, 1, \'pending\', ?, ?, ?)')
    .run(ctx.orgId, id, producerKey, now, now);
  db.prepare('INSERT INTO proposal_revisions (org_id, proposal_id, revision, content_json, action_json, action_hash, risk, expires_at, created_by_kind, created_by, on_behalf_of, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.orgId, id, f.content_json, f.action_json, f.action_hash, f.risk, f.expires_at, ctx.actorKind, producerId(ctx), onBehalfOf(ctx), now);
  const ins = db.prepare('INSERT INTO proposal_sources (org_id, proposal_id, source_type, source_ref) VALUES (?, ?, ?, ?)');
  for (const s of sources) ins.run(ctx.orgId, id, s.type, s.ref);
  queueInboxCard(db, ctx.orgId, id, 1, 1, now);
}

/**
 * P4: queue the ONE inbox card for this revision and round (navigation to the decision page, never a decision).
 * Called inside the transaction that writes the revision, so every producer path (route, chat draft, CLI) gets
 * exactly one, and a replay or re-run never queues a second (the primary key absorbs it).
 */
function queueInboxCard(db, orgId, proposalId, revision, round, now) {
  db.prepare(`INSERT INTO proposal_inbox_cards (org_id, proposal_id, revision, round, status, attempts, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', 0, ?, ?) ON CONFLICT (org_id, proposal_id, revision, round) DO NOTHING`)
    .run(orgId, String(proposalId), revision, round, now, now);
}

function createProposal(db, ctx, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  assertProducerBody(input);
  const f = revisionFields(input || {});
  const sources = sourcesOf(input || {});
  const producerKey = optStr(input.producer_key, 'producer_key', 200);
  const id = newId('prp');
  db.transaction(() => { insertProposal(db, ctx, id, f, sources, producerKey, now); }).immediate();
  witness(ctx, 'quox.proposals.create', { proposal_id: id, revision: 1, round: 1, action_hash: f.action_hash, risk: f.risk });
  return view(db, proposalRow(db, ctx.orgId, id), now);
}

/**
 * quoxai/quox#1787: create with an Idempotency-Key, modelled on decide(). The key is scoped by org AND producer
 * (kind + id from the authenticated ctx), stored durably in proposal_idempotency in the same transaction as the
 * proposal. Same key + same canonical body returns the original proposal ({ replay: true }, nothing written);
 * same key + a different body is 409 idempotency_conflict. With no key this is plain createProposal.
 * Returns { proposal, replay }.
 */
const MAX_IDEM_KEY = 200;
function createProposalIdempotent(db, ctx, input, idemKey, { now = Date.now() } = {}) {
  requireCtx(ctx);
  if (idemKey === undefined || idemKey === null) return { proposal: createProposal(db, ctx, input, { now }), replay: false };
  if (typeof idemKey !== 'string' || !idemKey.trim() || idemKey.trim().length > MAX_IDEM_KEY) {
    throw new ProposalError('invalid_idempotency_key', 400, `an Idempotency-Key must be 1 to ${MAX_IDEM_KEY} characters`);
  }
  const key = idemKey.trim();
  assertProducerBody(input);
  const f = revisionFields(input || {});
  const sources = sourcesOf(input || {});
  const producerKey = optStr(input.producer_key, 'producer_key', 200);
  const requestHash = sha256(canonicalJson(input || {}));
  const by = producerId(ctx);
  let id = null;
  let replay = false;
  db.transaction(() => {
    const prior = db.prepare('SELECT * FROM proposal_idempotency WHERE org_id = ? AND producer_kind = ? AND producer_id = ? AND idem_key = ?')
      .get(ctx.orgId, ctx.actorKind, by, key);
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new ProposalError('idempotency_conflict', 409, 'this Idempotency-Key was already used to create a different proposal', { proposal_id: prior.proposal_id });
      }
      id = prior.proposal_id;
      replay = true;
      return;
    }
    id = newId('prp');
    insertProposal(db, ctx, id, f, sources, producerKey, now);
    db.prepare('INSERT INTO proposal_idempotency (org_id, producer_kind, producer_id, idem_key, request_hash, proposal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, ctx.actorKind, by, key, requestHash, id, now);
  }).immediate();
  if (!replay) witness(ctx, 'quox.proposals.create', { proposal_id: id, revision: 1, round: 1, action_hash: f.action_hash, risk: f.risk });
  return { proposal: view(db, proposalRow(db, ctx.orgId, id), now), replay };
}

/**
 * A new revision: bumps current_revision AND current_round, so any decision aimed at the old
 * revision is stale. Only the ORIGINAL producer (same created_by and created_by_kind as revision
 * 1) may revise, and only a pending, unexpired proposal: a decided, superseded or expired one is
 * 409, so a revision can never reopen a rejection.
 */
function addRevision(db, ctx, id, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  assertProducerBody(input);
  const f = revisionFields(input || {});
  const by = producerId(ctx);
  let rev;
  db.transaction(() => {
    const p = proposalRow(db, ctx.orgId, id);
    if (!p) throw new ProposalError('not_found', 404, 'no such proposal');
    const first = revisionRow(db, ctx.orgId, p.id, 1);
    if (!first || first.created_by_kind !== ctx.actorKind || first.created_by !== by) {
      throw new ProposalError('revise_forbidden', 403, 'only the producer that created this proposal can revise it');
    }
    const cur = revisionRow(db, ctx.orgId, p.id, p.current_revision);
    const state = effectiveState(p.state, cur, now);
    if (state !== 'pending') {
      throw new ProposalError('conflict', 409, `a ${state} proposal cannot be revised`, { current: { state, revision: p.current_revision, round: p.current_round } });
    }
    rev = p.current_revision + 1;
    db.prepare('INSERT INTO proposal_revisions (org_id, proposal_id, revision, content_json, action_json, action_hash, risk, expires_at, created_by_kind, created_by, on_behalf_of, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, p.id, rev, f.content_json, f.action_json, f.action_hash, f.risk, f.expires_at, ctx.actorKind, by, onBehalfOf(ctx), now);
    const info = db.prepare("UPDATE proposals SET current_revision = ?, current_round = current_round + 1, state = 'pending', updated_at = ? WHERE org_id = ? AND id = ? AND current_revision = ?")
      .run(rev, now, ctx.orgId, p.id, p.current_revision);
    if (info.changes !== 1) throw new ProposalError('conflict', 409, 'changed by someone else, read it again');
    queueInboxCard(db, ctx.orgId, p.id, rev, p.current_round + 1, now);
  }).immediate();
  const p = proposalRow(db, ctx.orgId, id);
  witness(ctx, 'quox.proposals.revise', { proposal_id: p.id, revision: p.current_revision, round: p.current_round, action_hash: f.action_hash, risk: f.risk });
  return view(db, p, now);
}

function oppView(r) {
  return {
    id: r.id, summary: r.summary, source_ref: r.source_ref, evidence: r.evidence_json ? parse(r.evidence_json) : null, status: r.status, producer_key: r.producer_key, created_by_kind: r.created_by_kind, created_at: r.created_at,
    assessment: r.assessment_json ? parse(r.assessment_json) : null, merged_into: r.merged_into || null, defer_until: r.defer_until || null, updated_at: r.updated_at || r.created_at,
  };
}

// ── QINTEL-R2: the opportunity lifecycle ────────────────────────────────────
// The allowed transitions, one row per verb: the statuses it may start from and the status it lands on. Anything
// else is 409 illegal_transition. score is assessment, not a decision: it may run from any open status and only
// moves a discovered opportunity on to qualifying. archived, rejected, merged and promoted are closed: no verb
// leaves them except reassess (which reopens qualified, deferred and investigate only).
const OPP_OPEN = Object.freeze(['discovered', 'qualifying', 'qualified', 'investigate', 'deferred']);
const OPP_TRANSITIONS = Object.freeze({
  score: { from: OPP_OPEN, to: null },
  qualify: { from: ['discovered', 'qualifying', 'investigate'], to: 'qualified' },
  investigate: { from: ['discovered', 'qualifying', 'qualified', 'deferred'], to: 'investigate' },
  defer: { from: ['discovered', 'qualifying', 'qualified', 'investigate'], to: 'deferred' },
  reject: { from: OPP_OPEN, to: 'rejected' },
  reassess: { from: ['qualified', 'deferred', 'investigate'], to: 'qualifying' },
  merge: { from: OPP_OPEN, to: 'merged' },
  promote: { from: ['qualified'], to: 'promoted' },
});
const OPP_TRANSITION_VERBS = Object.freeze(['qualify', 'investigate', 'defer', 'reject', 'reassess', 'promote']);
const OPP_REASON_REQUIRED = new Set(['reject', 'promote', 'merge']);
const BANDS = Object.freeze(['low', 'medium', 'high']);
const HORIZONS = Object.freeze(['now', 'next', 'later']);
const OPP_DIMENSIONS = Object.freeze({
  confidence: BANDS, potential_value: BANDS, strategic_fit: BANDS, effort: BANDS, cost: BANDS,
  risk: BANDS, urgency: BANDS, reversibility: BANDS, horizon: HORIZONS,
});
const MAX_REASON = 2000;

function oppRow(db, orgId, id) {
  return db.prepare('SELECT * FROM opportunities WHERE org_id = ? AND id = ?').get(orgId, String(id));
}
function mustOpp(db, orgId, id) {
  const r = oppRow(db, orgId, id);
  if (!r) throw new ProposalError('not_found', 404, 'no such opportunity');
  return r;
}
function appendOppEvent(db, ctx, oppId, verb, fromStatus, toStatus, payload, now) {
  db.prepare('INSERT INTO opportunity_events (opportunity_id, org_id, actor_user_id, actor_kind, verb, from_status, to_status, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(oppId, ctx.orgId, producerId(ctx), ctx.actorKind, verb, fromStatus, toStatus, payload ? JSON.stringify(payload) : null, now);
}
function reasonOf(body, verb) {
  const r = optStr(body && body.reason, 'reason', MAX_REASON);
  const reason = r && r.trim() ? r.trim() : null;
  if (!reason && OPP_REASON_REQUIRED.has(verb)) throw new ProposalError('reason_required', 400, `${verb} needs a reason`);
  return reason;
}
function confidenceOf(r) {
  const a = (r.assessment_json && parse(r.assessment_json)) || {};
  return (a.dimensions && a.dimensions.confidence) || null;
}
function lowConfidence(conf) { return !conf || conf === 'low'; }
function needsResearchMessage(conf) {
  return `confidence is ${conf || 'unset'}: promote needs medium or high confidence. Mark it for investigation instead with investigate (it records why; gather the evidence yourself), then score it again`;
}
/** Would a promote by an owner/admin person go through right now? The same checks transitionOpportunity applies. */
// Whose act a promote is (ev_mwuz54td_0cb445: chat said "I haven't promoted it" as if it could have).
const PROMOTE_WHO = 'a person with an owner or admin role, in the CLI: quox opportunities promote <id> --why "<reason>". Chat and agents cannot promote.';
function promoteCheck(r) {
  if (!OPP_TRANSITIONS.promote.from.includes(r.status)) {
    return { would_go_through: false, reason: `cannot promote an opportunity that is ${r.status}; promote needs status ${OPP_TRANSITIONS.promote.from.join(' or ')}`, who: PROMOTE_WHO };
  }
  const conf = confidenceOf(r);
  if (lowConfidence(conf)) return { would_go_through: false, reason: needsResearchMessage(conf), who: PROMOTE_WHO };
  return { would_go_through: true, reason: 'qualified at ' + conf + ' confidence: a promote by a person with a live owner or admin role goes through', who: PROMOTE_WHO };
}
function assertFrom(verb, status) {
  if (!OPP_TRANSITIONS[verb].from.includes(status)) {
    throw new ProposalError('illegal_transition', 409, `cannot ${verb} an opportunity that is ${status}`, { current: { status }, allowed_from: OPP_TRANSITIONS[verb].from });
  }
}
function hasEvidence(r) {
  if (r.source_ref && String(r.source_ref).trim()) return true;
  const e = r.evidence_json ? parse(r.evidence_json) : null;
  return isPlainObject(e) && Object.keys(e).length > 0;
}
function setStatus(db, ctx, r, to, extra, now) {
  const sets = ['status = ?', 'updated_at = ?'];
  const vals = [to, now];
  for (const [k, v] of Object.entries(extra || {})) { sets.push(`${k} = ?`); vals.push(v); }
  const info = db.prepare(`UPDATE opportunities SET ${sets.join(', ')} WHERE org_id = ? AND id = ? AND status = ?`).run(...vals, ctx.orgId, r.id, r.status);
  if (info.changes !== 1) throw new ProposalError('conflict', 409, 'changed by someone else, read it again');
}

/** One opportunity and its full history, oldest event first. 404 for another org's id. */
function getOpportunity(db, ctx, id) {
  requireCtx(ctx);
  const r = mustOpp(db, ctx.orgId, id);
  const events = db.prepare('SELECT * FROM opportunity_events WHERE org_id = ? AND opportunity_id = ? ORDER BY id').all(ctx.orgId, r.id)
    .map((e) => ({ id: e.id, verb: e.verb, from_status: e.from_status, to_status: e.to_status, actor_kind: e.actor_kind, actor_user_id: e.actor_user_id, payload: e.payload_json ? parse(e.payload_json) : null, created_at: e.created_at }));
  return { opportunity: oppView(r), events, promote_check: promoteCheck(r) };
}

/** Set some assessment bands (and a rationale). Bands only, each dimension independent; a change is appended to history. */
function scoreOpportunity(db, ctx, id, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  assertProducerBody(input);
  const body = input || {};
  const dims = body.dimensions === undefined ? {} : body.dimensions;
  if (!isPlainObject(dims)) throw new ProposalError('invalid_input', 400, 'dimensions must be an object of bands');
  for (const [k, v] of Object.entries(dims)) {
    const allowed = OPP_DIMENSIONS[k];
    if (!allowed) throw new ProposalError('invalid_input', 400, `unknown dimension ${k}; one of ${Object.keys(OPP_DIMENSIONS).join(', ')}`);
    if (!allowed.includes(v)) throw new ProposalError('invalid_input', 400, `${k} must be one of ${allowed.join(', ')} (bands, not numbers)`);
  }
  const rationaleRaw = optStr(body.rationale, 'rationale', MAX_REASON);
  const rationale = rationaleRaw && rationaleRaw.trim() ? rationaleRaw.trim() : null;
  if (!Object.keys(dims).length && !rationale) throw new ProposalError('invalid_input', 400, 'score needs at least one dimension or a rationale');
  let out;
  db.transaction(() => {
    const r = mustOpp(db, ctx.orgId, id);
    assertFrom('score', r.status);
    const prev = (r.assessment_json && parse(r.assessment_json)) || {};
    const prevDims = isPlainObject(prev.dimensions) ? prev.dimensions : {};
    const changed = {};
    for (const [k, v] of Object.entries(dims)) if (prevDims[k] !== v) changed[k] = { from: prevDims[k] === undefined ? null : prevDims[k], to: v };
    const next = { dimensions: { ...prevDims, ...dims }, rationale: rationale || prev.rationale || null, updated_at: now, updated_by_kind: ctx.actorKind };
    const to = r.status === 'discovered' ? 'qualifying' : r.status;
    setStatus(db, ctx, r, to, { assessment_json: JSON.stringify(next) }, now);
    appendOppEvent(db, ctx, r.id, 'score', r.status, to, { changed, rationale }, now);
    out = oppView(oppRow(db, ctx.orgId, r.id));
  }).immediate();
  witness(ctx, 'quox.proposals.opportunity.score', { opportunity_id: out.id, dimensions: Object.keys(dims) });
  return out;
}

/** qualify | investigate | defer | reject | reassess | promote. promote is a person's selection only: it creates no proposal. */
function transitionOpportunity(db, ctx, id, verb, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  assertProducerBody(input);
  if (!OPP_TRANSITION_VERBS.includes(verb)) throw new ProposalError('unknown_verb', 400, `verb must be one of ${OPP_TRANSITION_VERBS.join(', ')}, score or merge`);
  if (verb === 'promote' && ctx.actorKind !== 'human') throw new ProposalError('human_required', 403, 'only a person can promote an opportunity');
  const body = input || {};
  const reason = reasonOf(body, verb);
  const until = verb === 'defer' ? toMs(body.until, 'until') : null;
  let out;
  db.transaction(() => {
    const r = mustOpp(db, ctx.orgId, id);
    assertFrom(verb, r.status);
    if (verb === 'qualify' && !hasEvidence(r)) {
      throw new ProposalError('needs_evidence', 422, 'this opportunity has no evidence and no source_ref; attach verifiable evidence before qualifying it');
    }
    if (verb === 'promote') {
      const conf = confidenceOf(r);
      if (lowConfidence(conf)) {
        throw new ProposalError('needs_research', 422, needsResearchMessage(conf), { hint: 'investigate', confidence: conf || null });
      }
    }
    const to = OPP_TRANSITIONS[verb].to;
    const extra = verb === 'defer' ? { defer_until: until } : (r.status === 'deferred' ? { defer_until: null } : {});
    setStatus(db, ctx, r, to, extra, now);
    appendOppEvent(db, ctx, r.id, verb, r.status, to, { reason, ...(verb === 'defer' ? { until } : {}) }, now);
    out = oppView(oppRow(db, ctx.orgId, r.id));
  }).immediate();
  witness(ctx, `quox.proposals.opportunity.${verb}`, { opportunity_id: out.id, status: out.status });
  return out;
}

/**
 * Merge a duplicate into another opportunity of the same org. The source becomes 'merged' (merged_into set, the row
 * kept); the target's evidence gains a provenance entry carrying the source's id, source_ref and evidence. Both
 * identities survive: neither summary nor source_ref is overwritten.
 */
function mergeOpportunity(db, ctx, id, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  assertProducerBody(input);
  const body = input || {};
  const into = optStr(body.into, 'into', 200);
  if (!into || !into.trim()) throw new ProposalError('invalid_input', 400, 'merge needs into: the opportunity id to merge into');
  const reason = reasonOf(body, 'merge');
  let out;
  db.transaction(() => {
    const src = mustOpp(db, ctx.orgId, id);
    if (src.id === into.trim()) throw new ProposalError('invalid_merge', 422, 'an opportunity cannot be merged into itself');
    const tgt = mustOpp(db, ctx.orgId, into.trim());
    assertFrom('merge', src.status);
    if (['merged', 'rejected', 'archived'].includes(tgt.status)) {
      throw new ProposalError('invalid_merge_target', 409, `cannot merge into an opportunity that is ${tgt.status}`, { target: { id: tgt.id, status: tgt.status } });
    }
    const tev = (tgt.evidence_json && parse(tgt.evidence_json)) || {};
    const base = isPlainObject(tev) ? tev : { value: tev };
    const provenance = Array.isArray(base.provenance) ? base.provenance : [];
    const entry = { kind: 'merge', opportunity_id: src.id, source_ref: src.source_ref || null, evidence: src.evidence_json ? parse(src.evidence_json) : null, merged_at: now };
    const nextEvidence = jsonOf({ ...base, provenance: [...provenance, entry] }, 'merged evidence');
    db.prepare('UPDATE opportunities SET evidence_json = ?, updated_at = ? WHERE org_id = ? AND id = ?').run(nextEvidence, now, ctx.orgId, tgt.id);
    appendOppEvent(db, ctx, tgt.id, 'merge_in', tgt.status, tgt.status, { from: src.id, reason }, now);
    setStatus(db, ctx, src, 'merged', { merged_into: tgt.id }, now);
    appendOppEvent(db, ctx, src.id, 'merge', src.status, 'merged', { into: tgt.id, reason }, now);
    out = oppView(oppRow(db, ctx.orgId, src.id));
  }).immediate();
  witness(ctx, 'quox.proposals.opportunity.merge', { opportunity_id: out.id, merged_into: out.merged_into });
  return out;
}

/** The org's opportunity with this source_ref (oldest first), or null. Any status: a closed finding is still the same finding. */
function opportunityBySourceRef(db, ctx, sourceRef) {
  requireCtx(ctx);
  if (typeof sourceRef !== 'string' || !sourceRef) return null;
  const r = db.prepare('SELECT * FROM opportunities WHERE org_id = ? AND source_ref = ? ORDER BY created_at, rowid LIMIT 1').get(ctx.orgId, sourceRef);
  return r ? oppView(r) : null;
}

/**
 * QINTEL-R2 slice 2: record that one opportunity looks like a duplicate of another in the same org. A SUGGESTION
 * only: no status, evidence or identity changes on either row. Both histories gain an event (merge_suggested on the
 * candidate, merge_suggested_in on the one it resembles) so whoever reads either sees it. Merging stays a separate,
 * explicit mergeOpportunity call.
 */
function suggestOpportunityMerge(db, ctx, id, intoId, { similarity = null, basis = 'normalised_text' } = {}, { now = Date.now() } = {}) {
  requireCtx(ctx);
  db.transaction(() => {
    const src = mustOpp(db, ctx.orgId, id);
    const tgt = mustOpp(db, ctx.orgId, intoId);
    if (src.id === tgt.id) throw new ProposalError('invalid_merge', 422, 'an opportunity cannot be suggested as a duplicate of itself');
    appendOppEvent(db, ctx, src.id, 'merge_suggested', src.status, src.status, { into: tgt.id, similarity, basis }, now);
    appendOppEvent(db, ctx, tgt.id, 'merge_suggested_in', tgt.status, tgt.status, { from: src.id, similarity, basis }, now);
  }).immediate();
  witness(ctx, 'quox.proposals.opportunity.merge_suggested', { opportunity_id: String(id), suggested_into: String(intoId) });
}

/** Returns { opportunity, created }. Idempotent on producer_key within the org. */
function createOpportunity(db, ctx, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  assertProducerBody(input);
  const body = input || {};
  const summary = optStr(body.summary, 'summary', 2000);
  if (!summary || !summary.trim()) throw new ProposalError('invalid_input', 400, 'summary is required');
  const sourceRef = optStr(body.source_ref, 'source_ref', 512);
  const producerKey = optStr(body.producer_key, 'producer_key', 200);
  if (body.evidence !== undefined && !isPlainObject(body.evidence)) throw new ProposalError('invalid_input', 400, 'evidence must be an object');
  const evidence = body.evidence !== undefined ? jsonOf(body.evidence, 'evidence') : null;
  if (producerKey) {
    const existing = db.prepare('SELECT * FROM opportunities WHERE org_id = ? AND producer_key = ?').get(ctx.orgId, producerKey);
    if (existing) return { opportunity: oppView(existing), created: false };
  }
  const id = newId('opp');
  const info = db.prepare("INSERT INTO opportunities (org_id, id, source_ref, summary, evidence_json, status, producer_key, created_by_kind, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'discovered', ?, ?, ?, ?) ON CONFLICT (org_id, producer_key) DO NOTHING")
    .run(ctx.orgId, id, sourceRef, summary.trim(), evidence, producerKey, ctx.actorKind, producerId(ctx), now);
  if (info.changes === 0) {
    return { opportunity: oppView(db.prepare('SELECT * FROM opportunities WHERE org_id = ? AND producer_key = ?').get(ctx.orgId, producerKey)), created: false };
  }
  appendOppEvent(db, ctx, id, 'create', null, 'discovered', null, now);
  witness(ctx, 'quox.proposals.opportunity.create', { opportunity_id: id });
  return { opportunity: oppView(db.prepare('SELECT * FROM opportunities WHERE org_id = ? AND id = ?').get(ctx.orgId, id)), created: true };
}

function listOpportunities(db, ctx, { status, limit = 200 } = {}) {
  requireCtx(ctx);
  if (status !== undefined && OPP_STATUS_ALIASES[status]) status = OPP_STATUS_ALIASES[status];
  if (status !== undefined && !OPP_STATUSES.includes(status)) throw new ProposalError('invalid_input', 400, `status must be one of ${OPP_STATUSES.join(', ')}`);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const rows = status
    ? db.prepare('SELECT * FROM opportunities WHERE org_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?').all(ctx.orgId, status, lim)
    : db.prepare('SELECT * FROM opportunities WHERE org_id = ? ORDER BY created_at DESC LIMIT ?').all(ctx.orgId, lim);
  return rows.map(oppView);
}

// ── dispatch outbox (read only) ─────────────────────────────────────────────
const DISPATCH_STATUSES = Object.freeze(['pending', 'claimed', 'acked', 'failed', 'retired']);

/** The org's dispatch outbox rows, newest first. Read only: never claims, requeues or rewrites. */
function listDispatches(db, ctx, { status, limit = 200 } = {}) {
  requireCtx(ctx);
  if (status !== undefined && !DISPATCH_STATUSES.includes(status)) throw new ProposalError('invalid_input', 400, `status must be one of ${DISPATCH_STATUSES.join(', ')}`);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const cols = `o.operation_id, o.receipt_id, r.proposal_id, o.status, o.attempts, o.last_error, o.next_attempt_at,
    o.retired_at, o.retired_reason, o.created_at, o.updated_at`;
  const from = 'FROM dispatch_outbox o LEFT JOIN decision_receipts r ON r.org_id = o.org_id AND r.receipt_id = o.receipt_id';
  return status
    ? db.prepare(`SELECT ${cols} ${from} WHERE o.org_id = ? AND o.status = ? ORDER BY o.created_at DESC, o.operation_id LIMIT ?`).all(ctx.orgId, status, lim)
    : db.prepare(`SELECT ${cols} ${from} WHERE o.org_id = ? ORDER BY o.created_at DESC, o.operation_id LIMIT ?`).all(ctx.orgId, lim);
}

module.exports = {
  promoteCheck,
  STATES, EFFECTIVE_STATES, RISKS, SOURCE_TYPES, OPP_STATUSES, OPP_STATUS_ALIASES, OPP_TRANSITIONS, OPP_TRANSITION_VERBS, OPP_DIMENSIONS, DISPATCH_STATUSES, listDispatches,
  migrate, ensure, openProposalsDb, isReady, handle, setAudit, witness, ProposalError,
  canonicalJson, actionHash, sha256, newId, requireCtx, forbiddenProducerFields, assertProducerBody,
  HANDOFF_KEY, STREAM_ID_RE, validateHandoffAction, handoffOf,
  proposalRow, revisionRow, revisionRisk, effectiveState, effectiveProposalState, toMs,
  getProposal, listProposals, countProposals, listReceipts, createProposal, createProposalIdempotent, addRevision, createOpportunity, listOpportunities,
  getOpportunity, scoreOpportunity, transitionOpportunity, mergeOpportunity, opportunityBySourceRef, suggestOpportunityMerge, OPP_OPEN,
  queueInboxCard,
};
