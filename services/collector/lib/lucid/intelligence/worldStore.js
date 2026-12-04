'use strict';

/**
 * LUCID-INTELLIGENCE World Model store (LI-1). The small, durable, queryable record of what
 * the owner is trying to do: goals, initiatives, decisions, dependencies (links) and actors.
 *
 * Its OWN SQLite file, lucid-world.db, beside aee.db (owner decision 2026-11-08): never in
 * lucid.db (free Core awareness stays untouched) or aee.db. Backed up as its own component.
 *
 * Authority rules (the LI-1 gate):
 *   - A human's statement is CONFIRMED. An agent's or service's is only PROPOSED.
 *   - Only a human can confirm, archive, or erase. An agent cannot overwrite something the
 *     owner confirmed (explicit correction wins; a model never silently replaces it).
 *   - User-scoped entities are visible to that user only. Org-scoped ones are shared, and only
 *     an org admin may create them (sharing is an explicit act, never the default).
 *   - Every change appends a history row (who, what kind of actor, the full new body), so a
 *     correction is replayable and nothing is lost by amending.
 * The org and user always come from the authenticated ctx, never from the input body.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { validateEntity, CONTRACT_VERSION } = require('./contracts.js');

const WRITABLE_KINDS = ['goal', 'initiative', 'decision', 'dependency', 'actor'];
const IMMUTABLE = new Set(['v', 'id', 'org_id', 'kind', 'scope', 'provenance', 'lifecycle']);
const MAX_BODY_BYTES = 16 * 1024;

let _db = null;
// Witness hook: server.js passes storeAuditEnvelope (AEE envelope, WARD-witnessed at the
// choke point). WARD is append-only and cannot be erased, so envelopes carry ids, kind, op,
// version and actor only: NEVER the entity's text. Erasing a World Model leaves no personal
// content behind in the evidence trail.
let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }
// Material changes only (the plan's selective-witnessing rule): a person's statement, a
// confirmation, a correction, archive/restore and erasure. Agent proposals and refinements are
// in the store's own history, not the evidence chain.
const WITNESSED_OPS = new Set(['create', 'confirm', 'correct', 'archive', 'restore', 'erase']);
function witness(ctx, op, { id = null, kind = null, version = null, count = null } = {}) {
  if (!_audit || !WITNESSED_OPS.has(op)) return;
  try {
    _audit({
      type: 'event',
      from: ctx.actorKind === 'human' ? `user.${ctx.userId}` : `${ctx.actorKind}.${ctx.actorId || 'unknown'}`,
      to: 'audit.system',
      intent: `quox.lucid.world.${op}`,
      corr: id || `erase:${ctx.userId}`,
      org_id: ctx.orgId,
      payload: { org_id: ctx.orgId, entity_id: id, kind, version, actor_kind: ctx.actorKind, ...(count !== null ? { erased: count } : {}) },
    });
  } catch (err) {
    // Evidence failure never fails the write: the store row and its history are already durable.
    console.warn('[LUCID world] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

class WorldError extends Error {
  constructor(code, status, message) { super(message || code); this.code = code; this.status = status; }
}

function ensure(db) {
  _db = db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS world_entities (
      org_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope_type TEXT NOT NULL,
      user_id TEXT,
      lifecycle TEXT NOT NULL DEFAULT 'active',
      inference_status TEXT NOT NULL,
      version INTEGER NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, id)
    );
    CREATE INDEX IF NOT EXISTS world_entities_kind ON world_entities (org_id, kind, lifecycle);
    CREATE INDEX IF NOT EXISTS world_entities_user ON world_entities (org_id, user_id);
    CREATE TABLE IF NOT EXISTS world_history (
      org_id TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      op TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT,
      body TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (org_id, entity_id, version)
    );
  `);
  return db;
}

function isReady() { return !!_db; }
/** The open handle, for sibling stores that share lucid-world.db (insightStore). Internal only. */
function handle() { return db(); }
function db() { if (!_db) throw new WorldError('storage_unavailable', 503, 'world model storage is not ready'); return _db; }

/** Open lucid-world.db beside aee.db (the collector's data dir). */
function openWorldDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'lucid-world.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new Database(file);
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  return ensure(d);
}

// ── ctx ─────────────────────────────────────────────────────────────────────
// { orgId, userId, actorKind: 'human'|'agent'|'service', actorId, isAdmin }
function requireCtx(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new WorldError('org_context_required', 400, 'an authenticated org is required');
  if (!['human', 'agent', 'service'].includes(ctx.actorKind)) throw new WorldError('actor_required', 401, 'an authenticated actor is required');
  return ctx;
}
const isHuman = (ctx) => ctx.actorKind === 'human' && typeof ctx.userId === 'string' && !!ctx.userId;
function requireHuman(ctx, what) {
  if (!isHuman(ctx)) throw new WorldError('human_required', 403, `only a person can ${what}`);
}

function canSee(ctx, row) {
  if (!row || row.org_id !== ctx.orgId) return false;
  if (row.scope_type === 'org') return true;
  return !!ctx.userId && row.user_id === ctx.userId;
}

function rowToEntity(row) {
  const e = JSON.parse(row.body);
  return { ...e, lifecycle: row.lifecycle, version: row.version, created_at: new Date(row.created_at).toISOString(), updated_at: new Date(row.updated_at).toISOString() };
}

function getRow(ctx, id) {
  const row = db().prepare('SELECT * FROM world_entities WHERE org_id = ? AND id = ?').get(ctx.orgId, String(id || ''));
  // Not visible is indistinguishable from not there: never confirm another user's ids exist.
  if (!row || !canSee(ctx, row)) throw new WorldError('not_found', 404, 'not found');
  return row;
}

function appendHistory(ctx, entity, version, op, now) {
  db().prepare('INSERT INTO world_history (org_id, entity_id, version, op, actor_kind, actor_id, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(ctx.orgId, entity.id, version, op, ctx.actorKind, ctx.actorId || ctx.userId || null, JSON.stringify(entity), now);
}

function checkSize(entity) {
  if (Buffer.byteLength(JSON.stringify(entity)) > MAX_BODY_BYTES) throw new WorldError('too_large', 413, `an entity is at most ${MAX_BODY_BYTES} bytes`);
}

function validateOrThrow(entity, ctx) {
  const r = validateEntity(entity, { orgId: ctx.orgId, userId: entity.scope.type === 'user' ? ctx.userId : undefined });
  if (!r.ok) throw new WorldError('invalid', 422, r.errors.join('; '));
}

function pickFields(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (IMMUTABLE.has(k) || k === 'version' || k === 'created_at' || k === 'updated_at' || k === 'source_ref') continue;
    out[k] = v;
  }
  return out;
}

/**
 * Create. A human's statement lands confirmed; an agent's or service's lands proposed.
 * input: { kind, scope: 'user'|'org', source_ref?, ...kind fields }
 */
function create(ctx, input, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const kind = input && input.kind;
  if (!WRITABLE_KINDS.includes(kind)) throw new WorldError('invalid', 422, `kind must be one of ${WRITABLE_KINDS.join('|')}`);
  const scopeType = input.scope === 'org' ? 'org' : 'user';
  if (scopeType === 'org' && !(isHuman(ctx) && ctx.isAdmin)) throw new WorldError('admin_required', 403, 'only an org admin can share an entity with the whole org');
  if (scopeType === 'user' && !ctx.userId) throw new WorldError('user_required', 400, 'a personal entity needs an authenticated user');
  const human = isHuman(ctx);
  const entity = {
    ...pickFields(input),
    v: CONTRACT_VERSION,
    id: `wm_${crypto.randomBytes(9).toString('hex')}`,
    kind,
    org_id: ctx.orgId,
    scope: scopeType === 'user' ? { type: 'user', user_id: ctx.userId } : { type: 'org' },
    provenance: {
      source_type: human ? 'owner_statement' : `${ctx.actorKind}_proposal`,
      source_ref: typeof input.source_ref === 'string' && input.source_ref.trim() ? input.source_ref.trim().slice(0, 200) : `${ctx.actorKind}:${ctx.actorId || ctx.userId || 'unknown'}`,
      observed_at: new Date(now).toISOString(),
      inference_status: human ? 'confirmed' : 'proposed',
      ...(human ? { confirmed_by_kind: 'human', confirmed_by: ctx.userId } : {}),
    },
    lifecycle: 'active',
  };
  checkSize(entity);
  validateOrThrow(entity, ctx);
  const tx = db().transaction(() => {
    db().prepare(`INSERT INTO world_entities (org_id, id, kind, scope_type, user_id, lifecycle, inference_status, version, body, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', ?, 1, ?, ?, ?)`)
      .run(ctx.orgId, entity.id, kind, scopeType, scopeType === 'user' ? ctx.userId : null, entity.provenance.inference_status, JSON.stringify(entity), now, now);
    appendHistory(ctx, entity, 1, human ? 'create' : 'propose', now);
  });
  tx();
  witness(ctx, human ? 'create' : 'propose', { id: entity.id, kind, version: 1 });
  return rowToEntity(getRow(ctx, entity.id));
}

function writeVersion(ctx, row, entity, op, now) {
  const version = row.version + 1;
  checkSize(entity);
  validateOrThrow(entity, ctx);
  db().transaction(() => {
    const info = db().prepare(`UPDATE world_entities SET body = ?, inference_status = ?, lifecycle = ?, version = ?, updated_at = ?
      WHERE org_id = ? AND id = ? AND version = ?`)
      .run(JSON.stringify(entity), entity.provenance.inference_status, entity.lifecycle, version, now, ctx.orgId, row.id, row.version);
    if (info.changes !== 1) throw new WorldError('conflict', 409, 'changed by someone else, read it again');
    appendHistory(ctx, entity, version, op, now);
  })();
  witness(ctx, op, { id: row.id, kind: row.kind, version });
  return rowToEntity(getRow(ctx, row.id));
}

/**
 * Amend. A person's amendment is an explicit correction: it applies and the entity becomes
 * confirmed. An agent may refine its own proposal, but never overwrite what a person confirmed.
 * expectVersion (optional) guards against a stale edit.
 */
function amend(ctx, id, patch, { now = Date.now(), expectVersion } = {}) {
  requireCtx(ctx);
  const row = getRow(ctx, id);
  if (expectVersion !== undefined && Number(expectVersion) !== row.version) throw new WorldError('conflict', 409, 'changed by someone else, read it again');
  if (row.lifecycle === 'archived') throw new WorldError('archived', 409, 'archived, restore it first');
  const cur = JSON.parse(row.body);
  const human = isHuman(ctx);
  if (!human && cur.provenance.inference_status === 'confirmed') {
    throw new WorldError('confirmed_by_owner', 409, 'the owner confirmed this; an agent can propose a change but not overwrite it');
  }
  if (row.scope_type === 'org' && human && !ctx.isAdmin) throw new WorldError('admin_required', 403, 'only an org admin can change a shared entity');
  const next = { ...cur, ...pickFields(patch) };
  next.provenance = human
    ? { ...cur.provenance, inference_status: 'confirmed', confirmed_by_kind: 'human', confirmed_by: ctx.userId, last_verified_at: new Date(now).toISOString() }
    : { ...cur.provenance, inference_status: 'proposed' };
  return writeVersion(ctx, row, next, human ? 'correct' : 'refine', now);
}

/** Confirm a proposal. People only. */
function confirm(ctx, id, { now = Date.now() } = {}) {
  requireCtx(ctx);
  requireHuman(ctx, 'confirm');
  const row = getRow(ctx, id);
  if (row.scope_type === 'org' && !ctx.isAdmin) throw new WorldError('admin_required', 403, 'only an org admin can confirm a shared entity');
  const cur = JSON.parse(row.body);
  if (cur.provenance.inference_status === 'confirmed') return rowToEntity(row);
  const next = { ...cur, provenance: { ...cur.provenance, inference_status: 'confirmed', confirmed_by_kind: 'human', confirmed_by: ctx.userId, last_verified_at: new Date(now).toISOString() } };
  return writeVersion(ctx, row, next, 'confirm', now);
}

/** Archive or restore. People only; nothing is deleted, history keeps every version. */
function setLifecycle(ctx, id, lifecycle, { now = Date.now() } = {}) {
  requireCtx(ctx);
  requireHuman(ctx, lifecycle === 'archived' ? 'archive' : 'restore');
  const row = getRow(ctx, id);
  if (row.scope_type === 'org' && !ctx.isAdmin) throw new WorldError('admin_required', 403, 'only an org admin can change a shared entity');
  if (row.lifecycle === lifecycle) return rowToEntity(row);
  const next = { ...JSON.parse(row.body), lifecycle };
  return writeVersion(ctx, row, next, lifecycle === 'archived' ? 'archive' : 'restore', now);
}

function get(ctx, id) { requireCtx(ctx); return rowToEntity(getRow(ctx, id)); }

/** List what this caller may see. Defaults to active entities. */
function list(ctx, { kind, lifecycle = 'active', status, limit = 200 } = {}) {
  requireCtx(ctx);
  const where = ['org_id = ?', "(scope_type = 'org' OR user_id = ?)"];
  const args = [ctx.orgId, ctx.userId || '\u0000'];
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  if (lifecycle !== 'all') { where.push('lifecycle = ?'); args.push(lifecycle === 'archived' ? 'archived' : 'active'); }
  if (status) { where.push('inference_status = ?'); args.push(String(status)); }
  const n = Math.max(1, Math.min(500, Number(limit) || 200));
  return db().prepare(`SELECT * FROM world_entities WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ${n}`).all(...args).map(rowToEntity);
}

function history(ctx, id) {
  requireCtx(ctx);
  getRow(ctx, id);
  return db().prepare('SELECT version, op, actor_kind, actor_id, body, at FROM world_history WHERE org_id = ? AND entity_id = ? ORDER BY version')
    .all(ctx.orgId, String(id)).map((h) => ({ version: h.version, op: h.op, actor_kind: h.actor_kind, actor_id: h.actor_id, at: new Date(h.at).toISOString(), entity: JSON.parse(h.body) }));
}

/**
 * INTERNAL, never routed: every ACTIVE entity in an org regardless of user scope, for the
 * insight worker, which must link each user's own goals. Results keep their scope so every
 * insight derived from them inherits it and stays visible only to that user.
 */
function listActiveForOrg(orgId) {
  if (typeof orgId !== 'string' || !orgId) throw new WorldError('org_context_required', 400, 'an org is required');
  return db().prepare("SELECT * FROM world_entities WHERE org_id = ? AND lifecycle = 'active' ORDER BY updated_at DESC LIMIT 1000").all(orgId).map(rowToEntity);
}

/** A cheap change marker for an org's World Model (the insight worker's checkpoint). */
function worldVersion(orgId) {
  const r = db().prepare('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS t, COALESCE(SUM(version), 0) AS v FROM world_entities WHERE org_id = ?').get(orgId);
  return `${r.n}:${r.t}:${r.v}`;
}

/** Everything this person can see, with history: the export half of the data contract. */
function exportFor(ctx) {
  requireCtx(ctx);
  requireHuman(ctx, 'export');
  const entities = list(ctx, { lifecycle: 'all', limit: 500 });
  return { v: CONTRACT_VERSION, org_id: ctx.orgId, user_id: ctx.userId, exported_at: new Date().toISOString(), entities: entities.map((e) => ({ ...e, history: history(ctx, e.id) })) };
}

/**
 * Erase this person's own World Model: every user-scoped entity and its history. Shared org
 * entities are org data and are not erased here. People only, and only their own.
 */
function eraseMine(ctx) {
  requireCtx(ctx);
  requireHuman(ctx, 'erase');
  const ids = db().prepare("SELECT id FROM world_entities WHERE org_id = ? AND scope_type = 'user' AND user_id = ?").all(ctx.orgId, ctx.userId).map((r) => r.id);
  db().transaction(() => {
    for (const id of ids) {
      db().prepare('DELETE FROM world_history WHERE org_id = ? AND entity_id = ?').run(ctx.orgId, id);
      db().prepare('DELETE FROM world_entities WHERE org_id = ? AND id = ?').run(ctx.orgId, id);
    }
    // Insights derived from these goals carry their words, so they go in the same transaction:
    // erasure is all or nothing.
    const hasInsights = db().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'world_insights'").get();
    if (hasInsights) db().prepare("DELETE FROM world_insights WHERE org_id = ? AND scope_type = 'user' AND user_id = ?").run(ctx.orgId, ctx.userId);
  })();
  witness(ctx, 'erase', { count: ids.length });
  return { erased: ids.length };
}

module.exports = {
  ensure, isReady, openWorldDb, setAudit, WorldError, WRITABLE_KINDS,
  create, amend, confirm, setLifecycle, get, list, history, exportFor, eraseMine,
  handle, listActiveForOrg, worldVersion,
};
