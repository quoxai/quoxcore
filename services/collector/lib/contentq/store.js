'use strict';

/**
 * CO-P3 ContentQ draft store (docs/CONTENTQ_P3_CONTRACT.md "Store"). Idiom mirrors lib/contactsq/store.js: a lazily
 * opened better-sqlite3 db at CONTENTQ_DB_PATH (default /var/lib/quox/contentq.db, registered for backup in
 * scripts/backup-quox.sh beside contactsq.db), ':memory:' in tests, org_id NOT NULL on every table and EVERY read
 * and write filters on org.
 *
 * A draft row holds the CURRENT body/title/receipt; content_draft_revisions keeps every version (revision 1 is the
 * generated text, later ones are human edits), so P6 can mine the edits.
 *
 * CO-P4 (docs/CONTENTQ_P4_CONTRACT.md): content_slots (the one governed publish queue) and content_grants (standing
 * grants per brand + channel + pillar, created only by a person with ORG_MANAGE_SETTINGS). Slot status changes are
 * conditional UPDATEs (WHERE status IN (...)), so two callers can never both move the same slot; the lifecycle rules
 * live in lib/contentq/queue.js and the publish lane in lib/contentq/publishLane.js.
 *
 * CO-P3b: content_briefs, a structured brief (topic, brand, format, channel, audience, ingredient, keywords, length,
 * call to action) a person or SCRIBE stores before drafting; POST /api/v1/content/drafts { brief_id } drafts from it.
 * Org-scoped like every table here: a brief id from another org reads as not found.
 */

const Database = require('better-sqlite3');
const nodeCrypto = require('node:crypto');

const DEFAULT_DB_PATH = '/var/lib/quox/contentq.db';
const FORMATS = Object.freeze(['x', 'linkedin', 'blog', 'newsletter']);
const STATUSES = Object.freeze(['draft', 'discarded']);
const SLOT_CHANNELS = Object.freeze(['x', 'blog']);
const SLOT_STATUSES = Object.freeze(['queued', 'approved', 'scheduled', 'publishing', 'published', 'submitted', 'failed', 'cancelled']);
const LIST_DEFAULT = 20;
const LIST_MAX = 100;

let _dbh = null;

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(ms = Date.now()) {
  let t = ''; let n = ms;
  for (let i = 0; i < 10; i++) { t = B32[n % 32] + t; n = Math.floor(n / 32); }
  const rnd = nodeCrypto.randomBytes(16);
  let r = '';
  for (let i = 0; i < 16; i++) r += B32[rnd[i] % 32];
  return t + r;
}

function initStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS content_drafts (
      id              TEXT PRIMARY KEY,
      org_id          TEXT NOT NULL,
      brand_id        TEXT NOT NULL,
      brand_revision  INTEGER NOT NULL,
      format          TEXT NOT NULL,
      audience        TEXT,
      channel         TEXT,
      brief           TEXT NOT NULL,
      ingredient      TEXT,
      body            TEXT NOT NULL,
      title           TEXT,
      receipt_json    TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'draft',
      created_by      TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_content_drafts_org ON content_drafts(org_id, created_at);

    CREATE TABLE IF NOT EXISTS content_draft_revisions (
      draft_id        TEXT NOT NULL,
      revision        INTEGER NOT NULL,
      org_id          TEXT NOT NULL,
      body            TEXT NOT NULL,
      title           TEXT,
      receipt_json    TEXT NOT NULL,
      change_reason   TEXT,
      created_by      TEXT,
      created_at      TEXT NOT NULL,
      PRIMARY KEY (draft_id, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_content_draft_revs_org ON content_draft_revisions(org_id, draft_id);

    CREATE TABLE IF NOT EXISTS content_slots (
      id              TEXT PRIMARY KEY,
      org_id          TEXT NOT NULL,
      draft_id        TEXT NOT NULL,
      draft_revision  INTEGER NOT NULL,
      brand_id        TEXT NOT NULL,
      channel         TEXT NOT NULL,
      pillar          TEXT,
      due_at          TEXT,
      status          TEXT NOT NULL DEFAULT 'queued',
      approval_id     TEXT,
      grant_id        TEXT,
      approved_by     TEXT,
      approval_basis  TEXT,
      approved_at     TEXT,
      payload_sha256  TEXT NOT NULL,
      external_url    TEXT,
      external_id     TEXT,
      attempts        INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      last_error      TEXT,
      receipt_json    TEXT,
      initiated_by    TEXT,
      created_by      TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_content_slots_org ON content_slots(org_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_content_slots_due ON content_slots(status, due_at);
    CREATE INDEX IF NOT EXISTS idx_content_slots_draft ON content_slots(org_id, draft_id);

    CREATE TABLE IF NOT EXISTS content_grants (
      id              TEXT PRIMARY KEY,
      org_id          TEXT NOT NULL,
      brand_id        TEXT NOT NULL,
      channel         TEXT NOT NULL,
      pillar          TEXT NOT NULL,
      created_by      TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      revoked_at      TEXT,
      revoked_by      TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_content_grants_org ON content_grants(org_id, brand_id, channel, pillar);

    CREATE TABLE IF NOT EXISTS content_briefs (
      id              TEXT PRIMARY KEY,
      org_id          TEXT NOT NULL,
      topic           TEXT NOT NULL,
      brand           TEXT,
      format          TEXT,
      channel         TEXT,
      audience        TEXT,
      ingredient      TEXT,
      keywords_json   TEXT NOT NULL DEFAULT '[]',
      length          TEXT,
      cta             TEXT,
      created_by      TEXT,
      created_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_content_briefs_org ON content_briefs(org_id, created_at);
  `);
}

function getDb() {
  if (_dbh) return _dbh;
  _dbh = new Database(process.env.CONTENTQ_DB_PATH || DEFAULT_DB_PATH);
  _dbh.pragma('journal_mode = WAL');
  initStore(_dbh);
  return _dbh;
}

/** Test seam: ':memory:' (or an explicit path) for all subsequent calls. */
function _useTestDb(path = ':memory:') {
  if (_dbh) { try { _dbh.close(); } catch { /* non-fatal */ } }
  _dbh = new Database(path);
  _dbh.pragma('journal_mode = WAL');
  initStore(_dbh);
  return _dbh;
}

function _reset() {
  if (_dbh) { try { _dbh.close(); } catch { /* non-fatal */ } }
  _dbh = null;
}

const nowIso = () => new Date().toISOString();
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const needStr = (v, name) => { if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} required`); return v; };

function latestRevision(db, orgId, draftId) {
  const r = db.prepare('SELECT MAX(revision) AS n FROM content_draft_revisions WHERE org_id = ? AND draft_id = ?').get(orgId, draftId);
  return (r && r.n) || 0;
}

function rowToDraft(db, row) {
  if (!row) return null;
  const { receipt_json: rj, ...rest } = row;
  return { ...rest, receipt: parse(rj), revision: latestRevision(db, row.org_id, row.id) };
}

/**
 * Create a draft and its revision 1 in one transaction.
 * @returns {object} the draft (with receipt parsed and revision)
 */
function createDraft({ orgId, brandId, brandRevision, format, audience = null, channel = null, brief, ingredient = null,
  body, title = null, receipt, createdBy = null, changeReason = 'generated', id = null }) {
  needStr(orgId, 'orgId');
  needStr(brandId, 'brandId');
  if (!Number.isInteger(brandRevision)) throw new Error('brandRevision must be an integer');
  if (!FORMATS.includes(format)) throw new Error(`format must be one of ${FORMATS.join(', ')}`);
  needStr(brief, 'brief');
  needStr(body, 'body');
  if (!receipt || typeof receipt !== 'object') throw new Error('receipt required');
  const db = getDb();
  const draftId = id || `cdr_${ulid()}`;
  const now = nowIso();
  const rj = JSON.stringify(receipt);
  db.transaction(() => {
    db.prepare(`INSERT INTO content_drafts (id, org_id, brand_id, brand_revision, format, audience, channel, brief, ingredient,
        body, title, receipt_json, status, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`)
      .run(draftId, orgId, brandId, brandRevision, format, audience, channel, brief, ingredient, body, title, rj, createdBy, now, now);
    db.prepare(`INSERT INTO content_draft_revisions (draft_id, revision, org_id, body, title, receipt_json, change_reason, created_by, created_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`).run(draftId, orgId, body, title, rj, changeReason, createdBy, now);
  })();
  return getDraft(orgId, draftId);
}

function getDraft(orgId, id) {
  if (!orgId || !id) return null;
  const db = getDb();
  return rowToDraft(db, db.prepare('SELECT * FROM content_drafts WHERE org_id = ? AND id = ?').get(orgId, id));
}

/** Newest first. brand matches the brand id or the receipt's brand slug. */
function listDrafts(orgId, { brand = null, format = null, status = null, limit = LIST_DEFAULT } = {}) {
  if (!orgId) return [];
  const db = getDb();
  const where = ['org_id = ?'];
  const args = [orgId];
  if (brand) { where.push("(brand_id = ? OR json_extract(receipt_json, '$.brand.slug') = ?)"); args.push(brand, brand); }
  if (format) { where.push('format = ?'); args.push(format); }
  if (status) { where.push('status = ?'); args.push(status); }
  const n = Math.max(1, Math.min(LIST_MAX, Number.parseInt(limit, 10) || LIST_DEFAULT));
  args.push(n);
  return db.prepare(`SELECT * FROM content_drafts WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...args).map((r) => rowToDraft(db, r));
}

function listRevisions(orgId, draftId) {
  if (!orgId || !draftId) return [];
  const db = getDb();
  return db.prepare('SELECT * FROM content_draft_revisions WHERE org_id = ? AND draft_id = ? ORDER BY revision')
    .all(orgId, draftId).map(({ receipt_json: rj, ...r }) => ({ ...r, receipt: parse(rj) }));
}

/** A new revision (a human edit): updates the draft's current body/title/receipt. null when not this org's draft. */
function addRevision(orgId, draftId, { body, title, receipt, changeReason, createdBy = null }) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM content_drafts WHERE org_id = ? AND id = ?').get(orgId, draftId);
  if (!cur) return null;
  const nextBody = typeof body === 'string' ? body : cur.body;
  const nextTitle = title === undefined ? cur.title : title;
  needStr(nextBody, 'body');
  if (!receipt || typeof receipt !== 'object') throw new Error('receipt required');
  const now = nowIso();
  const rj = JSON.stringify(receipt);
  db.transaction(() => {
    const rev = latestRevision(db, orgId, draftId) + 1;
    db.prepare(`INSERT INTO content_draft_revisions (draft_id, revision, org_id, body, title, receipt_json, change_reason, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(draftId, rev, orgId, nextBody, nextTitle, rj, changeReason || null, createdBy, now);
    db.prepare('UPDATE content_drafts SET body = ?, title = ?, receipt_json = ?, updated_at = ? WHERE org_id = ? AND id = ?')
      .run(nextBody, nextTitle, rj, now, orgId, draftId);
  })();
  return getDraft(orgId, draftId);
}

function discardDraft(orgId, draftId) {
  const db = getDb();
  const r = db.prepare("UPDATE content_drafts SET status = 'discarded', updated_at = ? WHERE org_id = ? AND id = ?").run(nowIso(), orgId, draftId);
  return r.changes ? getDraft(orgId, draftId) : null;
}

// ── CO-P4 slots ─────────────────────────────────────────────────────────────

const SLOT_PATCH_COLUMNS = new Set(['status', 'due_at', 'approval_id', 'grant_id', 'approved_by', 'approval_basis', 'approved_at',
  'payload_sha256', 'external_url', 'external_id', 'attempts', 'next_attempt_at', 'last_error', 'receipt_json', 'draft_revision']);

function rowToSlot(row) {
  if (!row) return null;
  const { receipt_json: rj, ...rest } = row;
  return { ...rest, receipt: rj ? parse(rj) : null };
}

function createSlot({ orgId, draftId, draftRevision, brandId, channel, pillar = null, dueAt = null, payloadSha256,
  createdBy = null, initiatedBy = null, id = null }) {
  needStr(orgId, 'orgId');
  needStr(draftId, 'draftId');
  needStr(brandId, 'brandId');
  if (!Number.isInteger(draftRevision)) throw new Error('draftRevision must be an integer');
  if (!SLOT_CHANNELS.includes(channel)) throw new Error(`channel must be one of ${SLOT_CHANNELS.join(', ')}`);
  needStr(payloadSha256, 'payloadSha256');
  const db = getDb();
  const slotId = id || `csl_${ulid()}`;
  const now = nowIso();
  db.prepare(`INSERT INTO content_slots (id, org_id, draft_id, draft_revision, brand_id, channel, pillar, due_at, status,
      payload_sha256, attempts, initiated_by, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, 0, ?, ?, ?, ?)`)
    .run(slotId, orgId, draftId, draftRevision, brandId, channel, pillar, dueAt, payloadSha256, initiatedBy, createdBy, now, now);
  return getSlot(orgId, slotId);
}

function getSlot(orgId, id) {
  if (!orgId || !id) return null;
  return rowToSlot(getDb().prepare('SELECT * FROM content_slots WHERE org_id = ? AND id = ?').get(orgId, id));
}

/** Newest first, org-scoped. */
function listSlots(orgId, { status = null, draftId = null, limit = LIST_DEFAULT } = {}) {
  if (!orgId) return [];
  const where = ['org_id = ?'];
  const args = [orgId];
  if (status) { where.push('status = ?'); args.push(status); }
  if (draftId) { where.push('draft_id = ?'); args.push(draftId); }
  const n = Math.max(1, Math.min(LIST_MAX, Number.parseInt(limit, 10) || LIST_DEFAULT));
  args.push(n);
  return getDb().prepare(`SELECT * FROM content_slots WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(...args).map(rowToSlot);
}

/**
 * Move one slot, atomically, only if it is currently in one of fromStatuses. patch keys are column names (receipt is
 * accepted as an object). Returns the updated slot, or null when the slot is not this org's or not in fromStatuses.
 */
function transitionSlot(orgId, id, fromStatuses, patch = {}) {
  if (!orgId || !id || !Array.isArray(fromStatuses) || !fromStatuses.length) return null;
  const sets = [];
  const args = [];
  for (const [k0, v0] of Object.entries(patch)) {
    const k = k0 === 'receipt' ? 'receipt_json' : k0;
    if (!SLOT_PATCH_COLUMNS.has(k)) throw new Error(`unknown slot column ${k0}`);
    if (k === 'status' && !SLOT_STATUSES.includes(v0)) throw new Error(`unknown slot status ${v0}`);
    sets.push(`${k} = ?`);
    args.push(k === 'receipt_json' && v0 !== null && typeof v0 === 'object' ? JSON.stringify(v0) : v0);
  }
  sets.push('updated_at = ?');
  args.push(nowIso());
  const r = getDb().prepare(`UPDATE content_slots SET ${sets.join(', ')} WHERE org_id = ? AND id = ? AND status IN (${fromStatuses.map(() => '?').join(', ')})`)
    .run(...args, orgId, id, ...fromStatuses);
  return r.changes ? getSlot(orgId, id) : null;
}

/** Scheduled slots whose time has come and which are not backing off, across orgs (the publish lane's select). */
function listDueSlots(now = new Date()) {
  const t = (now instanceof Date ? now : new Date(now)).toISOString();
  return getDb().prepare(`SELECT * FROM content_slots WHERE status = 'scheduled' AND due_at IS NOT NULL AND due_at <= ?
      AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY due_at ASC`).all(t, t).map(rowToSlot);
}

/** Every slot in one status, across orgs (boot reclaim of 'publishing'). */
function listSlotsInStatus(status) {
  return getDb().prepare('SELECT * FROM content_slots WHERE status = ? ORDER BY updated_at ASC').all(status).map(rowToSlot);
}

/** True when this org has ever published (or submitted) to this brand + channel through ContentQ. */
function hasPublished(orgId, brandId, channel) {
  if (!orgId || !brandId || !channel) return false;
  const r = getDb().prepare("SELECT 1 AS y FROM content_slots WHERE org_id = ? AND brand_id = ? AND channel = ? AND status IN ('published', 'submitted') LIMIT 1")
    .get(orgId, brandId, channel);
  return Boolean(r);
}

// ── CO-P4 grants ────────────────────────────────────────────────────────────

function createGrant({ orgId, brandId, channel, pillar, createdBy }) {
  needStr(orgId, 'orgId');
  needStr(brandId, 'brandId');
  if (!SLOT_CHANNELS.includes(channel)) throw new Error(`channel must be one of ${SLOT_CHANNELS.join(', ')}`);
  needStr(pillar, 'pillar');
  needStr(createdBy, 'createdBy');
  const id = `cgr_${ulid()}`;
  getDb().prepare('INSERT INTO content_grants (id, org_id, brand_id, channel, pillar, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, orgId, brandId, channel, pillar, createdBy, nowIso());
  return getGrant(orgId, id);
}

function getGrant(orgId, id) {
  if (!orgId || !id) return null;
  return getDb().prepare('SELECT * FROM content_grants WHERE org_id = ? AND id = ?').get(orgId, id) || null;
}

function listGrants(orgId, { includeRevoked = false } = {}) {
  if (!orgId) return [];
  return getDb().prepare(`SELECT * FROM content_grants WHERE org_id = ?${includeRevoked ? '' : ' AND revoked_at IS NULL'} ORDER BY created_at DESC, rowid DESC`).all(orgId);
}

function revokeGrant(orgId, id, { revokedBy = null } = {}) {
  const r = getDb().prepare('UPDATE content_grants SET revoked_at = ?, revoked_by = ? WHERE org_id = ? AND id = ? AND revoked_at IS NULL')
    .run(nowIso(), revokedBy, orgId, id);
  return r.changes ? getGrant(orgId, id) : null;
}

/** The oldest live grant for EXACTLY this brand (any of its refs: id or slug) + channel + pillar, or null. */
function findGrant(orgId, { brandRefs, channel, pillar }) {
  const refs = (Array.isArray(brandRefs) ? brandRefs : [brandRefs]).filter((r) => typeof r === 'string' && r);
  if (!orgId || !refs.length || !channel || !pillar) return null;
  return getDb().prepare(`SELECT * FROM content_grants WHERE org_id = ? AND channel = ? AND pillar = ? AND revoked_at IS NULL
      AND brand_id IN (${refs.map(() => '?').join(', ')}) ORDER BY created_at ASC LIMIT 1`).get(orgId, channel, pillar, ...refs) || null;
}

// ── CO-P3b briefs ───────────────────────────────────────────────────────────

const BRIEF_LENGTHS = Object.freeze(['short', 'medium', 'long']);

function rowToBrief(row) {
  if (!row) return null;
  const { keywords_json: kj, ...rest } = row;
  const kw = parse(kj);
  return { ...rest, keywords: Array.isArray(kw) ? kw : [] };
}

/** Store one brief. Field validation (sizes, enums) lives in lib/contentq/brief.js; this checks only what a row needs. */
function createBrief({ orgId, topic, brand = null, format = null, channel = null, audience = null, ingredient = null,
  keywords = [], length = null, cta = null, createdBy = null, id = null }) {
  needStr(orgId, 'orgId');
  needStr(topic, 'topic');
  if (format !== null && !FORMATS.includes(format)) throw new Error(`format must be one of ${FORMATS.join(', ')}`);
  if (length !== null && !BRIEF_LENGTHS.includes(length)) throw new Error(`length must be one of ${BRIEF_LENGTHS.join(', ')}`);
  const briefId = id || `cbr_${ulid()}`;
  getDb().prepare(`INSERT INTO content_briefs (id, org_id, topic, brand, format, channel, audience, ingredient, keywords_json,
      length, cta, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(briefId, orgId, topic, brand, format, channel, audience, ingredient, JSON.stringify(Array.isArray(keywords) ? keywords : []),
      length, cta, createdBy, nowIso());
  return getBrief(orgId, briefId);
}

function getBrief(orgId, id) {
  if (!orgId || !id) return null;
  return rowToBrief(getDb().prepare('SELECT * FROM content_briefs WHERE org_id = ? AND id = ?').get(orgId, id));
}

/** Newest first, org-scoped. */
function listBriefs(orgId, { limit = LIST_DEFAULT } = {}) {
  if (!orgId) return [];
  const n = Math.max(1, Math.min(LIST_MAX, Number.parseInt(limit, 10) || LIST_DEFAULT));
  return getDb().prepare('SELECT * FROM content_briefs WHERE org_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(orgId, n).map(rowToBrief);
}

module.exports = {
  createBrief, getBrief, listBriefs, BRIEF_LENGTHS,
  createDraft, getDraft, listDrafts, listRevisions, addRevision, discardDraft,
  createSlot, getSlot, listSlots, transitionSlot, listDueSlots, listSlotsInStatus, hasPublished,
  createGrant, getGrant, listGrants, revokeGrant, findGrant,
  initStore, getDb, _useTestDb, _reset, _db: getDb,
  DEFAULT_DB_PATH, FORMATS, STATUSES, SLOT_CHANNELS, SLOT_STATUSES, LIST_DEFAULT, LIST_MAX,
};
