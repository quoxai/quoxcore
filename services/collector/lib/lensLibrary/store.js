'use strict';

/**
 * QINTEL phase 1 lens library: the org's OWN lenses. A lens is a NAME plus ONE QUESTION (what to look for), with
 * optional notes and what it produces (ideas, findings, digest or opportunities; ideas by default). These are not the
 * QuoxLens house lenses (`quox lens list`); they are the org's standing questions, written by a person or an agent.
 *
 * Its OWN SQLite file, lens-library.db, beside aee.db (opened like intel.db). Every table carries org_id NOT NULL as
 * its first column and every query filters on it: another org's lens is indistinguishable from one that does not
 * exist (404). The org and the actor always come from the authenticated ctx, never from the body.
 *
 * Every edit makes a new version: lens_library holds the current version, lens_versions holds every version ever
 * written and is append-only (triggers, not only code). A lens is removed softly (removed_at), never deleted, and only
 * a person may remove one. Names are unique per org, case-insensitively, among lenses that are not removed.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PRODUCES = Object.freeze(['ideas', 'findings', 'digest', 'opportunities']);
const DEFAULT_PRODUCES = 'ideas';
const CAPS = Object.freeze({ name: 100, question: 1000, notes: 1000 });
const LIST_MAX = 500;

let _db = null;
let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }

// WARD is append-only and cannot be erased, so envelopes carry ids, versions, kinds and actor only: never the name,
// question or notes text.
function witness(ctx, intent, payload) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: ctx.actorKind === 'human' ? `user.${ctx.userId}` : `${ctx.actorKind}.${ctx.actorId || 'unknown'}`,
      to: 'audit.system',
      intent,
      corr: payload.lens_id || 'lens-library',
      org_id: ctx.orgId,
      payload: { org_id: ctx.orgId, actor_kind: ctx.actorKind, ...payload },
    });
  } catch (err) {
    console.warn('[LensLibrary] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

class LensLibraryError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.extra = extra || {};
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS lens_library (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    question TEXT NOT NULL,
    notes TEXT,
    produces TEXT NOT NULL CHECK (produces IN ('ideas','findings','digest','opportunities')),
    version INTEGER NOT NULL,
    removed_at INTEGER,
    removed_by TEXT,
    created_by TEXT NOT NULL,
    created_by_kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS lens_library_live_name ON lens_library (org_id, lower(name)) WHERE removed_at IS NULL;
  CREATE INDEX IF NOT EXISTS lens_library_org_created ON lens_library (org_id, created_at);
  CREATE TRIGGER IF NOT EXISTS lens_library_fixed BEFORE UPDATE ON lens_library
    WHEN NEW.org_id IS NOT OLD.org_id OR NEW.id IS NOT OLD.id OR NEW.created_by IS NOT OLD.created_by
      OR NEW.created_by_kind IS NOT OLD.created_by_kind OR NEW.created_at IS NOT OLD.created_at
    BEGIN SELECT RAISE(ABORT, 'lens_library: the org, id and creator are fixed'); END;
  CREATE TRIGGER IF NOT EXISTS lens_library_removed_final BEFORE UPDATE ON lens_library
    WHEN OLD.removed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'lens_library: a removed lens is final'); END;
  CREATE TRIGGER IF NOT EXISTS lens_library_no_delete BEFORE DELETE ON lens_library
    BEGIN SELECT RAISE(ABORT, 'lens_library rows are removed, never deleted'); END;
  CREATE TABLE IF NOT EXISTS lens_versions (
    org_id TEXT NOT NULL,
    lens_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    question TEXT NOT NULL,
    notes TEXT,
    produces TEXT NOT NULL,
    edited_by TEXT NOT NULL,
    edited_by_kind TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (org_id, lens_id, version)
  );
  CREATE TRIGGER IF NOT EXISTS lens_versions_no_update BEFORE UPDATE ON lens_versions
    BEGIN SELECT RAISE(ABORT, 'lens_versions is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS lens_versions_no_delete BEFORE DELETE ON lens_versions
    BEGIN SELECT RAISE(ABORT, 'lens_versions is append-only'); END;
`;

function ensure(db) {
  db.exec(SCHEMA);
  _db = db;
  return db;
}

function openLensLibraryDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'lens-library.db');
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
  if (!_db) throw new LensLibraryError('storage_unavailable', 503, 'lens library storage is not ready');
  return _db;
}

// ── input helpers ───────────────────────────────────────────────────────────
const newId = () => `lens_${crypto.randomBytes(9).toString('base64url')}`;

function requireCtx(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new LensLibraryError('org_context_required', 400, 'an org is required');
  if (!ctx.actorKind) throw new LensLibraryError('actor_required', 401, 'an actor is required');
}
const actorOf = (ctx) => String(ctx.actorKind === 'human' ? (ctx.userId || 'unknown') : (ctx.actorId || ctx.userId || 'unknown'));

function text(v, field, { required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw new LensLibraryError('invalid_input', 400, `${field} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new LensLibraryError('invalid_input', 400, `${field} must be text`);
  const t = v.trim();
  if (required && !t) throw new LensLibraryError('invalid_input', 400, `${field} is required`);
  if (t.length > CAPS[field]) throw new LensLibraryError('too_long', 422, `${field} is longer than ${CAPS[field]} characters`, { field, max: CAPS[field] });
  return t || null;
}
function nameOf(v) {
  const n = text(v, 'name', { required: true });
  if (/^lens_/i.test(n)) throw new LensLibraryError('invalid_input', 400, 'a lens name cannot start with "lens_" (that is how lens ids look)');
  return n;
}
function producesOf(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_PRODUCES;
  if (!PRODUCES.includes(v)) throw new LensLibraryError('invalid_input', 400, `produces must be one of ${PRODUCES.join(', ')}`);
  return v;
}

// ── reads ───────────────────────────────────────────────────────────────────
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());

function shape(r) {
  return {
    id: r.id, name: r.name, question: r.question, notes: r.notes, produces: r.produces, version: r.version,
    created_by: r.created_by, created_by_kind: r.created_by_kind,
    created_at: iso(r.created_at), updated_at: iso(r.updated_at), removed_at: iso(r.removed_at),
  };
}

/** The live lens by id or (case-insensitive) name in ctx's org, or 404. */
function liveRow(db, ctx, idOrName) {
  const key = typeof idOrName === 'string' ? idOrName.trim() : '';
  if (!key) throw new LensLibraryError('not_found', 404, 'no such lens');
  const r = db.prepare('SELECT * FROM lens_library WHERE org_id = ? AND id = ? AND removed_at IS NULL').get(ctx.orgId, key)
    || db.prepare('SELECT * FROM lens_library WHERE org_id = ? AND lower(name) = lower(?) AND removed_at IS NULL').get(ctx.orgId, key);
  if (!r) throw new LensLibraryError('not_found', 404, 'no such lens');
  return r;
}

function listLenses(db, ctx) {
  requireCtx(ctx);
  return db.prepare(`SELECT * FROM lens_library WHERE org_id = ? AND removed_at IS NULL
    ORDER BY created_at DESC, rowid DESC LIMIT ${LIST_MAX}`).all(ctx.orgId).map(shape);
}

function getLens(db, ctx, idOrName) {
  requireCtx(ctx);
  const r = liveRow(db, ctx, idOrName);
  const versions = db.prepare(`SELECT version, name, question, notes, produces, edited_by, edited_by_kind, at
    FROM lens_versions WHERE org_id = ? AND lens_id = ? ORDER BY version`).all(ctx.orgId, r.id)
    .map((v) => ({ ...v, at: iso(v.at) }));
  return { ...shape(r), versions };
}

// ── writes ──────────────────────────────────────────────────────────────────
function nameTaken(db, ctx, name, exceptId) {
  const r = db.prepare('SELECT id FROM lens_library WHERE org_id = ? AND lower(name) = lower(?) AND removed_at IS NULL').get(ctx.orgId, name);
  return !!(r && r.id !== exceptId);
}
const NAME_TAKEN = () => new LensLibraryError('name_taken', 409, 'this org already has a lens with that name');

function appendVersion(db, ctx, lensId, v, at) {
  db.prepare(`INSERT INTO lens_versions (org_id, lens_id, version, name, question, notes, produces, edited_by, edited_by_kind, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(ctx.orgId, lensId, v.version, v.name, v.question, v.notes, v.produces, actorOf(ctx), ctx.actorKind, at);
}

/** A person or an agent may create. */
function createLens(db, ctx, body = {}) {
  requireCtx(ctx);
  const b = body || {};
  const v = { name: nameOf(b.name), question: text(b.question, 'question', { required: true }), notes: text(b.notes, 'notes'), produces: producesOf(b.produces), version: 1 };
  const id = newId();
  const at = Date.now();
  db.transaction(() => {
    if (nameTaken(db, ctx, v.name)) throw NAME_TAKEN();
    db.prepare(`INSERT INTO lens_library (org_id, id, name, question, notes, produces, version, created_by, created_by_kind, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(ctx.orgId, id, v.name, v.question, v.notes, v.produces, actorOf(ctx), ctx.actorKind, at, at);
    appendVersion(db, ctx, id, v, at);
  })();
  witness(ctx, 'quox.lens.create', { lens_id: id, version: 1, produces: v.produces });
  return shape(db.prepare('SELECT * FROM lens_library WHERE org_id = ? AND id = ?').get(ctx.orgId, id));
}

/** A person or an agent may edit. Each edit bumps the version and appends a version row. */
/* VULCAN on 510a7b988: lens text steers other agents' prompts, so only the lens's creator (same actor kind and id) or
   a PERSON with a live org owner/admin role (ctx.role, set by the routes from live membership) may edit or remove it.
   An agent or the service key never gets the override, whatever role rides on its ctx. */
function assertMayChange(ctx, r) {
  const creator = r.created_by_kind === ctx.actorKind && r.created_by === actorOf(ctx);
  const personAdmin = ctx.actorKind === 'human' && !!ctx.userId && ['owner', 'admin'].includes(String(ctx.role || '').toLowerCase());
  if (!creator && !personAdmin) {
    throw new LensLibraryError('not_lens_owner', 403, 'only the person or agent that created this lens, or an org owner or admin, can change it');
  }
}

function editLens(db, ctx, idOrName, body = {}) {
  requireCtx(ctx);
  const b = body || {};
  const given = ['name', 'question', 'notes', 'produces'].filter((k) => b[k] !== undefined);
  if (!given.length) throw new LensLibraryError('invalid_input', 400, 'nothing to change: give a name, question, notes or produces');
  const r = liveRow(db, ctx, idOrName);
  assertMayChange(ctx, r);
  const next = {
    name: b.name !== undefined ? nameOf(b.name) : r.name,
    question: b.question !== undefined ? text(b.question, 'question', { required: true }) : r.question,
    notes: b.notes !== undefined ? text(b.notes, 'notes') : r.notes,
    produces: b.produces !== undefined ? producesOf(b.produces) : r.produces,
  };
  if (next.name === r.name && next.question === r.question && next.notes === r.notes && next.produces === r.produces) {
    throw new LensLibraryError('no_change', 400, 'that is already the current version of this lens');
  }
  const at = Date.now();
  let version;
  db.transaction(() => {
    if (next.name.toLowerCase() !== r.name.toLowerCase() && nameTaken(db, ctx, next.name, r.id)) throw NAME_TAKEN();
    const cur = db.prepare('SELECT version FROM lens_library WHERE org_id = ? AND id = ? AND removed_at IS NULL').get(ctx.orgId, r.id);
    if (!cur) throw new LensLibraryError('not_found', 404, 'no such lens');
    version = cur.version + 1;
    db.prepare(`UPDATE lens_library SET name = ?, question = ?, notes = ?, produces = ?, version = ?, updated_at = ?
      WHERE org_id = ? AND id = ?`).run(next.name, next.question, next.notes, next.produces, version, at, ctx.orgId, r.id);
    appendVersion(db, ctx, r.id, { ...next, version }, at);
  })();
  witness(ctx, 'quox.lens.edit', { lens_id: r.id, version, changed: given });
  return shape(db.prepare('SELECT * FROM lens_library WHERE org_id = ? AND id = ?').get(ctx.orgId, r.id));
}

/** Only a person removes (an agent or the service key is 403 human_required), and only the creator or a live owner/admin. Soft: the history stays. */
function removeLens(db, ctx, idOrName) {
  requireCtx(ctx);
  if (ctx.actorKind !== 'human' || !ctx.userId) throw new LensLibraryError('human_required', 403, 'only a person can remove a lens');
  const r = liveRow(db, ctx, idOrName);
  assertMayChange(ctx, r);
  const at = Date.now();
  db.prepare('UPDATE lens_library SET removed_at = ?, removed_by = ?, updated_at = ? WHERE org_id = ? AND id = ? AND removed_at IS NULL')
    .run(at, actorOf(ctx), at, ctx.orgId, r.id);
  witness(ctx, 'quox.lens.remove', { lens_id: r.id, version: r.version });
  return shape(db.prepare('SELECT * FROM lens_library WHERE org_id = ? AND id = ?').get(ctx.orgId, r.id));
}

module.exports = {
  PRODUCES, DEFAULT_PRODUCES, CAPS,
  LensLibraryError, ensure, openLensLibraryDb, isReady, handle, setAudit, _setDbForTest,
  listLenses, getLens, createLens, editLens, removeLens,
};
