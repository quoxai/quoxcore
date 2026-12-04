'use strict';

/**
 * QINTEL-R4 OutcomeMeasurement store: did an approved action do what it was supposed to.
 *
 * An approval receipt is not an outcome, and a QuoxPlan handoff that succeeded is not a business outcome: it is
 * delivery of the action. An outcome is a success definition fixed BEFORE the result is known, readings of a metric
 * from a named source, and a verdict a person reaches once.
 *
 * Its OWN SQLite file, outcomes.db, beside aee.db and proposals.db. Every table carries org_id NOT NULL and every
 * query filters on it: another org's measurement is indistinguishable from one that does not exist (404).
 *
 *   outcome_measurements   the definition (immutable once written) and its single verdict
 *   outcome_readings       APPEND-ONLY (triggers): value, observed_at, source_ref, recorded_by
 *   outcome_subject_events APPEND-ONLY: the feedback link written with the verdict, onto the subject
 *
 * The verdict resolves ONCE: a fenced UPDATE (WHERE verdict IS NULL) plus a trigger that refuses any update of a
 * resolved row. achieved / not_achieved / partial need at least one reading (code AND trigger); cannot_determine is
 * the honest answer when there is none.
 *
 * TODO(QINTEL-R4 feedback): lib/proposals/store.js has no public, write-safe function to append an opportunity or
 * proposal history event (appendOppEvent is private). Until it does, the feedback link lives here in
 * outcome_subject_events (delivered_to_subject = 0) and is shown on `quox outcomes show`. Delivering it into the
 * opportunity's own history is a follow-up for whoever owns lib/proposals.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SUBJECT_TYPES = Object.freeze(['proposal', 'opportunity']);
const VERDICTS = Object.freeze(['achieved', 'not_achieved', 'partial', 'cannot_determine']);
const NEEDS_READING = new Set(['achieved', 'not_achieved', 'partial']);
const STATUSES = Object.freeze(['awaiting_reading', 'measuring', 'overdue', 'resolved']);
const MAX_TEXT = 2000;
const MAX_REF = 500;
const MAX_VALUE_STR = 200;
const FUTURE_SKEW_MS = 5 * 60 * 1000;

let _db = null;
let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }
// Witnessed with ids, kinds and the verdict only: never the success definition, a value or a rationale.
function witness(ctx, intent, payload) {
  if (!_audit) return;
  try {
    const from = ctx.actorKind === 'human' ? `user.${ctx.userId}` : `${ctx.actorKind}.${ctx.actorId || 'unknown'}`;
    _audit({ type: 'event', from, to: 'audit.system', intent, corr: payload.outcome_id || 'outcomes', org_id: ctx.orgId, payload: { org_id: ctx.orgId, actor_kind: ctx.actorKind, ...payload } });
  } catch (err) {
    console.warn('[Outcomes] audit envelope emit failed (non-fatal):', err && err.message);
  }
}

class OutcomeError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.code = code;
    this.status = status;
    this.extra = extra || {};
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS outcome_measurements (
    org_id TEXT NOT NULL,
    id TEXT NOT NULL,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('proposal','opportunity')),
    subject_id TEXT NOT NULL,
    subject_revision INTEGER,
    success_definition TEXT NOT NULL CHECK (length(trim(success_definition)) > 0),
    metric TEXT,
    baseline_json TEXT,
    baseline_source_ref TEXT,
    data_source TEXT,
    due_at INTEGER NOT NULL,
    predicted_json TEXT,
    created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('human','agent','service')),
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    verdict TEXT CHECK (verdict IS NULL OR verdict IN ('achieved','not_achieved','partial','cannot_determine')),
    verdict_rationale TEXT,
    verdict_by TEXT,
    verdict_by_kind TEXT,
    verdict_at INTEGER,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS outcome_measurements_subject ON outcome_measurements (org_id, subject_type, subject_id);
  CREATE INDEX IF NOT EXISTS outcome_measurements_created ON outcome_measurements (org_id, created_at);
  CREATE TRIGGER IF NOT EXISTS outcome_measurements_no_delete BEFORE DELETE ON outcome_measurements
    BEGIN SELECT RAISE(ABORT, 'outcome measurements are permanent'); END;
  CREATE TRIGGER IF NOT EXISTS outcome_measurements_verdict_once BEFORE UPDATE ON outcome_measurements
    WHEN OLD.verdict IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'an outcome verdict resolves once'); END;
  CREATE TRIGGER IF NOT EXISTS outcome_measurements_definition_fixed BEFORE UPDATE ON outcome_measurements
    WHEN NEW.org_id IS NOT OLD.org_id OR NEW.id IS NOT OLD.id OR NEW.subject_type IS NOT OLD.subject_type
      OR NEW.subject_id IS NOT OLD.subject_id OR NEW.subject_revision IS NOT OLD.subject_revision
      OR NEW.success_definition IS NOT OLD.success_definition OR NEW.metric IS NOT OLD.metric
      OR NEW.baseline_json IS NOT OLD.baseline_json OR NEW.baseline_source_ref IS NOT OLD.baseline_source_ref
      OR NEW.data_source IS NOT OLD.data_source OR NEW.due_at IS NOT OLD.due_at OR NEW.predicted_json IS NOT OLD.predicted_json
      OR NEW.created_by_kind IS NOT OLD.created_by_kind OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
    BEGIN SELECT RAISE(ABORT, 'an outcome definition is fixed once written'); END;
  CREATE TRIGGER IF NOT EXISTS outcome_measurements_verdict_needs_reading BEFORE UPDATE OF verdict ON outcome_measurements
    WHEN NEW.verdict IS NOT NULL AND NEW.verdict <> 'cannot_determine'
      AND NOT EXISTS (SELECT 1 FROM outcome_readings r WHERE r.org_id = NEW.org_id AND r.measurement_id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'a verdict without a reading can only be cannot_determine'); END;
  CREATE TABLE IF NOT EXISTS outcome_readings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id TEXT NOT NULL,
    measurement_id TEXT NOT NULL,
    value_json TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    source_ref TEXT NOT NULL,
    recorded_by_kind TEXT NOT NULL CHECK (recorded_by_kind IN ('human','agent','service')),
    recorded_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outcome_readings_m ON outcome_readings (org_id, measurement_id, id);
  CREATE TRIGGER IF NOT EXISTS outcome_readings_no_update BEFORE UPDATE ON outcome_readings
    BEGIN SELECT RAISE(ABORT, 'outcome_readings is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS outcome_readings_no_delete BEFORE DELETE ON outcome_readings
    BEGIN SELECT RAISE(ABORT, 'outcome_readings is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS outcome_readings_open_only BEFORE INSERT ON outcome_readings
    WHEN (SELECT verdict FROM outcome_measurements m WHERE m.org_id = NEW.org_id AND m.id = NEW.measurement_id) IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'the outcome is resolved; no more readings'); END;
  CREATE TABLE IF NOT EXISTS outcome_subject_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    org_id TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    subject_revision INTEGER,
    measurement_id TEXT NOT NULL,
    verb TEXT NOT NULL,
    verdict TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    delivered_to_subject INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outcome_subject_events_s ON outcome_subject_events (org_id, subject_type, subject_id, id);
  CREATE TRIGGER IF NOT EXISTS outcome_subject_events_no_update BEFORE UPDATE ON outcome_subject_events
    BEGIN SELECT RAISE(ABORT, 'outcome_subject_events is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS outcome_subject_events_no_delete BEFORE DELETE ON outcome_subject_events
    BEGIN SELECT RAISE(ABORT, 'outcome_subject_events is append-only'); END;
`;

function migrate(db) { db.exec(SCHEMA); return db; }
function ensure(db) { migrate(db); _db = db; return db; }
function openOutcomesDb(Database, aeeDbPath) {
  const file = path.join(path.dirname(aeeDbPath), 'outcomes.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new Database(file);
  d.pragma('journal_mode = WAL');
  d.pragma('synchronous = NORMAL');
  d.pragma('busy_timeout = 5000');
  return ensure(d);
}
function isReady() { return !!_db; }
function handle() {
  if (!_db) throw new OutcomeError('storage_unavailable', 503, 'outcomes storage is not ready');
  return _db;
}

function newId() { return `out_${Date.now().toString(36)}${crypto.randomBytes(8).toString('hex')}`; }
function requireCtx(ctx) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) throw new OutcomeError('org_context_required', 400, 'an authenticated org is required');
  if (!['human', 'agent', 'service'].includes(ctx.actorKind)) throw new OutcomeError('actor_required', 401, 'an authenticated actor is required');
  return ctx;
}
function actorIdOf(ctx) { return ctx.actorKind === 'human' ? String(ctx.userId || 'unknown') : String(ctx.actorId || ctx.actorKind); }

// The org, the actor, the verdict and its authorship are set by the platform, never by a body.
const FORBIDDEN_EXACT = new Set(['state', 'status', 'grants', 'grant', 'user_id', 'userid', 'role', 'step_up', 'receipt', 'receipt_id', 'decision', 'tenant', 'tenant_id']);
const FORBIDDEN_PREFIX = ['org', 'actor', 'created_by', 'recorded_by', 'verdict_by', 'verdict_at', 'resolved', 'decided', 'approved', 'approval'];
function forbiddenFields(body, { allowVerdict = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [];
  return Object.keys(body).filter((k) => {
    const n = k.toLowerCase();
    if (!allowVerdict && n === 'verdict') return true;
    return FORBIDDEN_EXACT.has(n) || FORBIDDEN_PREFIX.some((p) => n.startsWith(p));
  });
}

const invalid = (msg) => new OutcomeError('invalid_input', 422, msg);
function text(v, what, { required = false, max = MAX_TEXT } = {}) {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
    if (required) throw invalid(`${what} is required`);
    return null;
  }
  if (typeof v !== 'string') throw invalid(`${what} must be text`);
  const s = v.trim();
  if (s.length > max) throw invalid(`${what} is longer than ${max} characters`);
  return s;
}
function toMs(v, what, { required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw invalid(`${what} is required`);
    return null;
  }
  const n = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(n) || n <= 0) throw invalid(`${what} must be a time`);
  return Math.floor(n);
}
// A metric value: a finite number or a short text (e.g. "green").
function valueOf(v, what) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw invalid(`${what} must be a finite number or short text`);
    return v;
  }
  if (typeof v === 'string' && v.trim() && v.trim().length <= MAX_VALUE_STR) return v.trim();
  throw invalid(`${what} must be a finite number or short text (up to ${MAX_VALUE_STR} characters)`);
}
// predicted: a value, or a band { low, high } of numbers with low <= high.
function predictedOf(v) {
  if (v === undefined || v === null) return null;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const keys = Object.keys(v);
    if (keys.some((k) => k !== 'low' && k !== 'high') || typeof v.low !== 'number' || typeof v.high !== 'number' || !Number.isFinite(v.low) || !Number.isFinite(v.high) || v.low > v.high) {
      throw invalid('predicted must be a value or a band { low, high } with low <= high');
    }
    return { low: v.low, high: v.high };
  }
  return { value: valueOf(v, 'predicted') };
}

/** Parse and validate the subject reference in a define body (existence is checked by the caller). */
function subjectRefOf(body) {
  const type = text(body.subject_type, 'subject_type', { required: true, max: 32 });
  if (!SUBJECT_TYPES.includes(type)) throw invalid(`subject_type must be one of ${SUBJECT_TYPES.join(', ')}`);
  const id = text(body.subject_id, 'subject_id', { required: true, max: 200 });
  let revision = null;
  if (body.subject_revision !== undefined && body.subject_revision !== null && body.subject_revision !== '') {
    if (type !== 'proposal') throw invalid('subject_revision applies to a proposal only');
    const r = Number(body.subject_revision);
    if (!Number.isInteger(r) || r < 1) throw invalid('subject_revision must be a positive whole number');
    revision = r;
  }
  return { type, id, revision };
}

function parse(s) { try { return JSON.parse(s); } catch { return null; } }
function statusOf(m, readings, now) {
  if (m.verdict) return 'resolved';
  if (readings > 0) return 'measuring';
  return now >= m.due_at ? 'overdue' : 'awaiting_reading';
}
function readingCount(db, m) {
  return db.prepare('SELECT COUNT(*) AS n FROM outcome_readings WHERE org_id = ? AND measurement_id = ?').get(m.org_id, m.id).n;
}
function view(db, m, now) {
  const n = readingCount(db, m);
  const baseline = m.baseline_json ? parse(m.baseline_json) : null;
  return {
    id: m.id,
    subject: { type: m.subject_type, id: m.subject_id, revision: m.subject_revision === null ? null : m.subject_revision },
    success_definition: m.success_definition,
    metric: m.metric,
    baseline: baseline === null ? null : { value: baseline, source_ref: m.baseline_source_ref },
    data_source: m.data_source,
    due_at: m.due_at,
    predicted: m.predicted_json ? parse(m.predicted_json) : null,
    status: statusOf(m, n, now),
    readings: n,
    verdict: m.verdict || null,
    verdict_rationale: m.verdict_rationale || null,
    verdict_by: m.verdict_by || null,
    verdict_by_kind: m.verdict_by_kind || null,
    verdict_at: m.verdict_at || null,
    created_by_kind: m.created_by_kind,
    created_by: m.created_by,
    created_at: m.created_at,
  };
}
function row(db, orgId, id) {
  return db.prepare('SELECT * FROM outcome_measurements WHERE org_id = ? AND id = ?').get(orgId, String(id));
}
function mustRow(db, orgId, id) {
  const m = row(db, orgId, id);
  if (!m) throw new OutcomeError('not_found', 404, 'no such outcome');
  return m;
}

/**
 * Define a measurement (a person only; agents and the service key may record readings, never define or resolve). `verified.subject` is the subject as the caller verified it in the caller's org
 * ({ type, id, revision }: a proposal pinned to a real revision); the store never trusts the body for it.
 */
function defineMeasurement(db, ctx, body, { subject, now = Date.now() } = {}) {
  requireCtx(ctx);
  const bad = forbiddenFields(body);
  if (bad.length) throw new OutcomeError('field_forbidden', 422, `these fields are set by the platform: ${bad.join(', ')}`, { fields: bad });
  // Whoever writes the success definition must not be the party recording readings: a person only.
  if (ctx.actorKind !== 'human') throw new OutcomeError('human_required', 403, 'only a person can define an outcome; agents may record readings');
  if (!subject || !SUBJECT_TYPES.includes(subject.type) || !subject.id) throw new OutcomeError('subject_unverified', 500, 'the subject was not verified');
  const success = text(body.success_definition, 'success_definition', { required: true });
  const metric = text(body.metric, 'metric', { max: 500 });
  const hasBaseline = body.baseline_value !== undefined && body.baseline_value !== null && body.baseline_value !== '';
  const baseline = hasBaseline ? valueOf(body.baseline_value, 'baseline_value') : null;
  const baselineSource = text(body.baseline_source_ref, 'baseline_source_ref', { max: MAX_REF });
  if (hasBaseline && !baselineSource) throw invalid('a baseline needs baseline_source_ref: where the number came from');
  if (!hasBaseline && baselineSource) throw invalid('baseline_source_ref without baseline_value');
  const dataSource = text(body.data_source, 'data_source', { max: MAX_REF });
  const due = toMs(body.due_at, 'due_at', { required: true });
  const predicted = predictedOf(body.predicted);
  const id = newId();
  db.prepare(`INSERT INTO outcome_measurements (org_id, id, subject_type, subject_id, subject_revision, success_definition, metric,
    baseline_json, baseline_source_ref, data_source, due_at, predicted_json, created_by_kind, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    ctx.orgId, id, subject.type, String(subject.id), subject.revision === undefined ? null : subject.revision, success, metric,
    hasBaseline ? JSON.stringify(baseline) : null, baselineSource, dataSource, due, predicted ? JSON.stringify(predicted) : null,
    ctx.actorKind, actorIdOf(ctx), now,
  );
  witness(ctx, 'outcomes.defined', { outcome_id: id, subject_type: subject.type, subject_id: String(subject.id), subject_revision: subject.revision === undefined ? null : subject.revision, due_at: due });
  return view(db, row(db, ctx.orgId, id), now);
}

function recordReading(db, ctx, id, body, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const bad = forbiddenFields(body);
  if (bad.length) throw new OutcomeError('field_forbidden', 422, `these fields are set by the platform: ${bad.join(', ')}`, { fields: bad });
  const m = mustRow(db, ctx.orgId, id);
  if (m.verdict) throw new OutcomeError('already_resolved', 409, 'this outcome is resolved; it takes no more readings', { verdict: m.verdict });
  if (body.value === undefined || body.value === null) throw invalid('value is required');
  const value = valueOf(body.value, 'value');
  const observed = toMs(body.observed_at, 'observed_at', { required: true });
  if (observed > now + FUTURE_SKEW_MS) throw invalid('observed_at is in the future');
  const source = text(body.source_ref, 'source_ref', { required: true, max: MAX_REF });
  const info = db.prepare(`INSERT INTO outcome_readings (org_id, measurement_id, value_json, observed_at, source_ref, recorded_by_kind, recorded_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(ctx.orgId, m.id, JSON.stringify(value), observed, source, ctx.actorKind, actorIdOf(ctx), now);
  witness(ctx, 'outcomes.reading_recorded', { outcome_id: m.id, reading_id: Number(info.lastInsertRowid) });
  return { reading: readingView(db.prepare('SELECT * FROM outcome_readings WHERE id = ?').get(info.lastInsertRowid)), outcome: view(db, row(db, ctx.orgId, m.id), now) };
}

/**
 * Resolve the verdict, once. A person's call (the route enforces human + live owner/admin). Inside one transaction:
 * the fenced UPDATE (WHERE verdict IS NULL) and the feedback link onto the subject.
 */
function resolveVerdict(db, ctx, id, body, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const bad = forbiddenFields(body, { allowVerdict: true });
  if (bad.length) throw new OutcomeError('field_forbidden', 422, `these fields are set by the platform: ${bad.join(', ')}`, { fields: bad });
  if (ctx.actorKind !== 'human') throw new OutcomeError('human_required', 403, 'only a person can resolve an outcome verdict');
  const verdict = text(body.verdict, 'verdict', { required: true, max: 32 });
  if (!VERDICTS.includes(verdict)) throw invalid(`verdict must be one of ${VERDICTS.join(', ')}`);
  const rationale = text(body.rationale, 'rationale', { required: true });
  const tx = db.transaction(() => {
    const m = mustRow(db, ctx.orgId, id);
    if (m.verdict) throw new OutcomeError('already_resolved', 409, `this outcome was already resolved as ${m.verdict}`, { verdict: m.verdict });
    if (NEEDS_READING.has(verdict) && readingCount(db, m) === 0) {
      throw new OutcomeError('reading_required', 422, `${verdict} needs at least one reading; with no reading the honest verdict is cannot_determine`);
    }
    const info = db.prepare(`UPDATE outcome_measurements SET verdict = ?, verdict_rationale = ?, verdict_by = ?, verdict_by_kind = ?, verdict_at = ?
      WHERE org_id = ? AND id = ? AND verdict IS NULL`).run(verdict, rationale, actorIdOf(ctx), ctx.actorKind, now, ctx.orgId, m.id);
    if (info.changes !== 1) throw new OutcomeError('already_resolved', 409, 'this outcome was resolved by someone else');
    db.prepare(`INSERT INTO outcome_subject_events (org_id, subject_type, subject_id, subject_revision, measurement_id, verb, verdict, actor_kind, actor_id, delivered_to_subject, created_at)
      VALUES (?, ?, ?, ?, ?, 'outcome_resolved', ?, ?, ?, 0, ?)`).run(ctx.orgId, m.subject_type, m.subject_id, m.subject_revision, m.id, verdict, ctx.actorKind, actorIdOf(ctx), now);
    return m;
  });
  const m = tx.immediate();
  witness(ctx, 'outcomes.resolved', { outcome_id: m.id, subject_type: m.subject_type, subject_id: m.subject_id, verdict });
  return view(db, row(db, ctx.orgId, m.id), now);
}

function readingView(r) {
  return { id: r.id, value: parse(r.value_json), observed_at: r.observed_at, source_ref: r.source_ref, recorded_by_kind: r.recorded_by_kind, recorded_by: r.recorded_by, created_at: r.created_at };
}

function getMeasurement(db, ctx, id, { now = Date.now() } = {}) {
  requireCtx(ctx);
  const m = mustRow(db, ctx.orgId, id);
  const readings = db.prepare('SELECT * FROM outcome_readings WHERE org_id = ? AND measurement_id = ? ORDER BY id').all(ctx.orgId, m.id).map(readingView);
  const subjectEvents = db.prepare('SELECT * FROM outcome_subject_events WHERE org_id = ? AND measurement_id = ? ORDER BY id').all(ctx.orgId, m.id)
    .map((e) => ({ id: e.id, subject_type: e.subject_type, subject_id: e.subject_id, subject_revision: e.subject_revision, verb: e.verb, verdict: e.verdict, actor_kind: e.actor_kind, actor_id: e.actor_id, delivered_to_subject: e.delivered_to_subject === 1, created_at: e.created_at }));
  return { outcome: view(db, m, now), readings, subject_events: subjectEvents };
}

/** Newest first. `subject` is "<type>:<id>"; `status` filters on the computed status; `verdict` on the stored one. */
function listMeasurements(db, ctx, { subject, status, verdict, now = Date.now(), limit = 200 } = {}) {
  requireCtx(ctx);
  const where = ['org_id = ?'];
  const vals = [ctx.orgId];
  if (subject !== undefined) {
    const i = String(subject).indexOf(':');
    const type = i > 0 ? String(subject).slice(0, i) : '';
    const sid = i > 0 ? String(subject).slice(i + 1) : '';
    if (!SUBJECT_TYPES.includes(type) || !sid) throw new OutcomeError('invalid_input', 400, 'subject must be proposal:<id> or opportunity:<id>');
    where.push('subject_type = ? AND subject_id = ?'); vals.push(type, sid);
  }
  if (verdict !== undefined) {
    if (!VERDICTS.includes(verdict)) throw new OutcomeError('invalid_input', 400, `verdict must be one of ${VERDICTS.join(', ')}`);
    where.push('verdict = ?'); vals.push(verdict);
  }
  if (status !== undefined && !STATUSES.includes(status)) throw new OutcomeError('invalid_input', 400, `status must be one of ${STATUSES.join(', ')}`);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const rows = db.prepare(`SELECT * FROM outcome_measurements WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...vals, status === undefined ? lim : 5000);
  const out = rows.map((m) => view(db, m, now));
  return (status === undefined ? out : out.filter((m) => m.status === status)).slice(0, lim);
}

module.exports = {
  SUBJECT_TYPES, VERDICTS, STATUSES,
  migrate, ensure, openOutcomesDb, isReady, handle, setAudit, OutcomeError,
  forbiddenFields, subjectRefOf,
  defineMeasurement, recordReading, resolveVerdict, getMeasurement, listMeasurements,
};
