'use strict';

/**
 * QINTEL-R4 QuoxReports store. ONE report schema (quox.report/v1), rendered by adapters (lib/reports/adapters.js).
 *
 * A report RENDERS state, it is never canonical state: every item cites the exact record it was built from
 * ({ kind, id, rev }: an opportunity's latest history event id, a NotesQ note revision, a decision receipt), so a
 * reader can go back to the truth at that revision. The truth itself stays in its own store.
 *
 * Its OWN SQLite file, reports.db, beside aee.db (backup-quox.sh reports_db). Every row carries org_id NOT NULL and
 * every query filters on it: another org's report is indistinguishable from one that does not exist (404).
 *
 *   reports   APPEND-ONLY (triggers refuse UPDATE and DELETE). A regenerate writes a NEW row whose previous_id is
 *             the latest earlier report of the same org, kind and subject.
 *
 * Schema of a report (the view):
 *   { schema: 'quox.report/v1', schema_version, id, org_id, kind, subject: [{ kind, id }], generated_at (ISO),
 *     generated_by: { kind, id }, previous_report_id, source_revisions: [{ kind, id, rev }],
 *     sections: [{ title, items: [{ text, cites: [{ kind, id, rev }] }] }],
 *     unknowns: [{ text, about?: { kind, id } }], body_hash }
 * visibility is 'org' (every member) or 'private' (owner_id only: a cited NotesQ note was not org-scope; note_scopes
 * records the scope NotesQ returned for each note read). Everyone else gets 404 for a private report.
 * rev is null when the source has no revision to cite (an opportunity with no history, an objective); the
 * matching unknowns entry says so instead of a guess.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ReportError, inert } = require('./common.js');
const registry = require('./kinds/index.js');

const SCHEMA_NAME = 'quox.report/v1';
const SCHEMA_VERSION = 1;
// The kinds come from ONE registry (lib/reports/kinds/index.js). The SQL CHECK below is built from it and stays a
// guard: an unregistered kind can never be stored.
const { KINDS } = registry;

let _db = null;
let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }
// Witnessed with ids, kind and hash only: never report text.
function witness(ctx, intent, payload) {
  if (!_audit) return;
  try {
    const from = ctx.actorKind === 'human' ? `user.${ctx.userId}` : `${ctx.actorKind}.${ctx.actorId || 'unknown'}`;
    _audit({ type: 'event', from, to: 'audit.system', intent, corr: payload.report_id || 'reports', org_id: ctx.orgId, payload: { org_id: ctx.orgId, actor_kind: ctx.actorKind, ...payload } });
  } catch (err) {
    console.warn('[Reports] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS reports (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (${KINDS.map((k) => `'${k}'`).join(',')})),
    subject_key TEXT NOT NULL,
    subject_json TEXT NOT NULL,
    generated_at INTEGER NOT NULL,
    generated_by_kind TEXT NOT NULL CHECK (generated_by_kind IN ('human','agent','service')),
    generated_by TEXT NOT NULL,
    previous_id TEXT,
    body_json TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('org','private')),
    owner_id TEXT,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS reports_subject ON reports (org_id, kind, subject_key, generated_at);
  CREATE INDEX IF NOT EXISTS reports_generated ON reports (org_id, generated_at);
  CREATE TRIGGER IF NOT EXISTS reports_no_update BEFORE UPDATE ON reports
    BEGIN SELECT RAISE(ABORT, 'reports are immutable: regenerate to make a new one'); END;
  CREATE TRIGGER IF NOT EXISTS reports_no_delete BEFORE DELETE ON reports
    BEGIN SELECT RAISE(ABORT, 'reports are immutable: regenerate to make a new one'); END;
`;

// A reports table made before visibility existed gains the columns; its rows default to private (fail closed).
function migrateVisibility(db) {
  const cols = db.prepare('PRAGMA table_info(reports)').all().map((c) => c.name);
  if (!cols.includes('visibility')) db.exec("ALTER TABLE reports ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('org','private'))");
  if (!cols.includes('owner_id')) db.exec('ALTER TABLE reports ADD COLUMN owner_id TEXT');
}
const COLUMNS = ['org_id', 'id', 'schema_version', 'kind', 'subject_key', 'subject_json', 'generated_at', 'generated_by_kind', 'generated_by', 'previous_id', 'body_json', 'body_hash', 'visibility', 'owner_id'];
const KIND_CHECK_RE = /kind\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)\s*\)/i;

/** True when the stored table's kind CHECK lists every registered kind (then there is nothing to migrate). */
function kindCheckCurrent(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reports'").get();
  const m = row && KIND_CHECK_RE.exec(row.sql);
  return !!m && KINDS.every((k) => m[1].includes(`'${k}'`));
}
const fingerprint = (db, table) => db.prepare(`SELECT rowid AS rid, org_id, id, body_hash FROM ${table} ORDER BY rowid`).all().map((r) => `${r.rid}\u0000${r.org_id}\u0000${r.id}\u0000${r.body_hash}`).join('\n');

/**
 * QINTEL R5 (VULCAN condition 4): a new kind is added to the reports table CHECK by rebuilding the table in ONE
 * transaction: copy every row (rowid kept, so regenerate links and ordering are unchanged) into a table with the
 * registry's CHECK, prove the row count and every (rowid, org, id, body_hash) match, drop the old table, rename, and
 * re-create the indexes and the append-only triggers (SCHEMA). DROP TABLE fires no DELETE trigger. Any failure (a
 * row the new CHECK refuses, a mismatch) rolls the whole rebuild back and leaves the old table exactly as it was.
 */
function migrateKindCheck(db) {
  if (kindCheckCurrent(db)) return;
  const cols = COLUMNS.join(', ');
  const rebuildSql = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE'), SCHEMA.indexOf(');') + 2).replace('CREATE TABLE IF NOT EXISTS reports', 'CREATE TABLE reports_rebuild');
  db.transaction(() => {
    const before = fingerprint(db, 'reports');
    const count = db.prepare('SELECT COUNT(*) AS n FROM reports').get().n;
    db.exec(rebuildSql);
    db.prepare(`INSERT INTO reports_rebuild (rowid, ${cols}) SELECT rowid, ${cols} FROM reports ORDER BY rowid`).run();
    if (db.prepare('SELECT COUNT(*) AS n FROM reports_rebuild').get().n !== count || fingerprint(db, 'reports_rebuild') !== before) {
      throw new ReportError('migration_failed', 500, 'reports kind migration: the rebuilt table does not match the original');
    }
    db.exec('DROP TABLE reports');
    db.exec('ALTER TABLE reports_rebuild RENAME TO reports');
    db.exec(SCHEMA);
    if (fingerprint(db, 'reports') !== before) throw new ReportError('migration_failed', 500, 'reports kind migration: rows changed across the rename');
  }).immediate();
}

function migrate(db) { db.exec(SCHEMA); migrateVisibility(db); migrateKindCheck(db); return db; }
function ensure(db) { migrate(db); _db = db; return db; }
function openReportsDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'reports.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new Database(file);
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  d.pragma('busy_timeout = 5000');
  return ensure(d);
}
function isReady() { return !!_db; }
function handle() {
  if (!_db) throw new ReportError('storage_unavailable', 503, 'reports storage is not ready');
  return _db;
}

function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function newId() { return `rpt_${Date.now().toString(36)}${crypto.randomBytes(8).toString('hex')}`; }

function requireCtx(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new ReportError('org_context_required', 400, 'an authenticated org is required');
  if (!['human', 'agent', 'service'].includes(ctx.actorKind)) throw new ReportError('actor_required', 401, 'an authenticated actor is required');
  return ctx;
}
function generatorId(ctx) {
  if (ctx.actorKind === 'human') return String(ctx.userId || 'unknown');
  return String(ctx.actorId || ctx.actorKind);
}

/**
 * VULCAN on e87075804: a report built from a private (user-scope) note is visible only to its owner. The owner is the
 * person who generated it; for an agent, the person it acts for when the context carries one, else the agent
 * principal. readerIds are the identities a caller reads as; anyone else gets 404 for a private report.
 */
function ownerOf(ctx) {
  if (ctx.actorKind === 'human') return ctx.userId ? `user:${ctx.userId}` : null;
  if (ctx.userId) return `user:${ctx.userId}`;
  return `${ctx.actorKind}:${ctx.actorId || ctx.actorKind}`;
}
function readerIds(ctx) {
  const ids = [];
  if (ctx.userId) ids.push(`user:${ctx.userId}`);
  if (ctx.actorKind !== 'human') ids.push(`${ctx.actorKind}:${ctx.actorId || ctx.actorKind}`);
  return ids;
}
function visibleClause(ctx, alias = '') {
  const ids = readerIds(ctx);
  const a = alias ? `${alias}.` : '';
  const sql = ids.length ? `(${a}visibility = 'org' OR (${a}visibility = 'private' AND ${a}owner_id IN (${ids.map(() => '?').join(', ')})))` : `${a}visibility = 'org'`;
  return { sql, params: ids };
}
const shownOwner = (o) => (o ? String(o).replace(/^user:/, '') : null);

function parse(s) { try { return JSON.parse(s); } catch { return null; } }
function view(r) {
  const body = parse(r.body_json) || {};
  return {
    schema: SCHEMA_NAME,
    schema_version: r.schema_version,
    id: r.id,
    org_id: r.org_id,
    kind: r.kind,
    subject: parse(r.subject_json) || [],
    generated_at: new Date(r.generated_at).toISOString(),
    generated_by: { kind: r.generated_by_kind, id: r.generated_by },
    previous_report_id: r.previous_id || null,
    source_revisions: body.source_revisions || [],
    sections: body.sections || [],
    unknowns: body.unknowns || [],
    note_scopes: body.note_scopes || [],
    visibility: r.visibility,
    owner_id: r.visibility === 'private' ? shownOwner(r.owner_id) : null,
    body_hash: r.body_hash,
  };
}
function summary(r) {
  const v = view(r);
  return {
    id: v.id, kind: v.kind, subject: v.subject, generated_at: v.generated_at, generated_by: v.generated_by,
    previous_report_id: v.previous_report_id, visibility: v.visibility, sections: v.sections.length, unknowns: v.unknowns.length, sources: v.source_revisions.length,
  };
}

/** Every distinct cite in the body, in first-seen order: the report's source revisions. */
function sourceRevisionsOf(sections) {
  const seen = new Set();
  const out = [];
  for (const s of sections) {
    for (const i of s.items) {
      for (const c of i.cites) {
        const k = `${c.kind}\u0000${c.id}\u0000${c.rev}`;
        if (!seen.has(k)) { seen.add(k); out.push({ kind: c.kind, id: c.id, rev: c.rev }); }
      }
    }
  }
  return out;
}

/**
 * Write one report. rendered: { kind, subject_key, subject: [{ kind, id }], sections, unknowns } from an adapter.
 * previous_id is the latest earlier report of the same org, kind and subject (regenerate = a new row, linked).
 */
function insertReport(db, ctx, rendered, { now = Date.now() } = {}) {
  requireCtx(ctx);
  if (!KINDS.includes(rendered.kind)) throw new ReportError('invalid_input', 400, `kind must be one of ${KINDS.join(', ')}`);
  const sections = rendered.sections || [];
  const visibility = rendered.visibility === 'org' ? 'org' : 'private';
  const owner = visibility === 'private' ? ownerOf(ctx) : null;
  if (visibility === 'private' && !owner) throw new ReportError('actor_required', 401, 'a private report needs an identified generator');
  const body = { source_revisions: sourceRevisionsOf(sections), sections, unknowns: rendered.unknowns || [], note_scopes: rendered.note_scopes || [] };
  const bodyJson = canonicalJson(body);
  const id = newId();
  db.transaction(() => {
    // Only a report this caller can read may be linked as the previous one (a private report's id never leaks).
    const vis = visibleClause(ctx);
    const prev = db.prepare(`SELECT id FROM reports WHERE org_id = ? AND kind = ? AND subject_key = ? AND ${vis.sql} ORDER BY generated_at DESC, rowid DESC LIMIT 1`)
      .get(ctx.orgId, rendered.kind, rendered.subject_key, ...vis.params);
    db.prepare(`INSERT INTO reports (org_id, id, schema_version, kind, subject_key, subject_json, generated_at, generated_by_kind, generated_by, previous_id, body_json, body_hash, visibility, owner_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ctx.orgId, id, SCHEMA_VERSION, rendered.kind, rendered.subject_key, JSON.stringify(rendered.subject || []), now, ctx.actorKind, generatorId(ctx), prev ? prev.id : null, bodyJson, sha256(bodyJson), visibility, owner);
  }).immediate();
  const out = getReport(db, ctx, id);
  witness(ctx, 'quox.reports.generate', { report_id: id, kind: out.kind, visibility, previous_report_id: out.previous_report_id, body_hash: out.body_hash, sources: out.source_revisions.length });
  return out;
}

function getReport(db, ctx, id) {
  requireCtx(ctx);
  const vis = visibleClause(ctx);
  // A private report someone else owns is indistinguishable from a missing one: 404, never 403.
  const r = db.prepare(`SELECT * FROM reports WHERE org_id = ? AND id = ? AND ${vis.sql}`).get(ctx.orgId, String(id), ...vis.params);
  if (!r) throw new ReportError('not_found', 404, 'no such report');
  return view(r);
}

function listReports(db, ctx, { kind, subject, limit = 100 } = {}) {
  requireCtx(ctx);
  if (kind !== undefined && !KINDS.includes(kind)) throw new ReportError('invalid_input', 400, `kind must be one of ${KINDS.join(', ')}`);
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const vis = visibleClause(ctx);
  const where = ['org_id = ?', vis.sql];
  const params = [ctx.orgId, ...vis.params];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (subject) { where.push('subject_key = ?'); params.push(String(subject)); }
  return db.prepare(`SELECT * FROM reports WHERE ${where.join(' AND ')} ORDER BY generated_at DESC, rowid DESC LIMIT ?`)
    .all(...params, lim)
    .map(summary);
}

/**
 * QINTEL R5 chat rung (VULCAN condition 3, the per-org rate cap): how many reports this org generated at or after
 * sinceMs, by anyone and of any visibility (a count only, never a row). Counted from the store, so a restart never
 * resets the cap.
 */
function countReportsSince(db, ctx, sinceMs) {
  requireCtx(ctx);
  return db.prepare('SELECT COUNT(*) AS n FROM reports WHERE org_id = ? AND generated_at >= ?').get(ctx.orgId, Math.floor(Number(sinceMs) || 0)).n;
}

module.exports = {
  SCHEMA_NAME, SCHEMA_VERSION, KINDS, ReportError,
  migrate, ensure, openReportsDb, isReady, handle, setAudit,
  inert, canonicalJson, insertReport, getReport, listReports, countReportsSince,
};
