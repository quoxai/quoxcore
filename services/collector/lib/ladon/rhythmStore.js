'use strict';

/**
 * AQ-9H LADON Phase 7 slice 2 (Rhythm): the store behind the scheduled daily close and weekly review.
 * The same shape as briefStore.js, in the same lucid-world.db through the shared handle (worldStore.handle()),
 * idempotent CREATE IF NOT EXISTS, no numbered migrations.
 *
 *   ladon_rhythm_settings  one row per person: ladon.close.enabled, ladon.close.hour, ladon.review.enabled,
 *                          ladon.review.day, ladon.review.hour, and schedule_version (bumped on every real
 *                          change). Off by default. The person's zone and quiet hours are NOT here: they are
 *                          their brief settings (briefStore.js), so there is one place to set them.
 *   ladon_rhythm           one row per {org, person, kind, period_key, schedule_version}: kind is 'close' or
 *                          'review'; period_key is the person's LOCAL date for a close and the ISO week
 *                          (YYYY-Www) for a review. The composed review as issued (wire JSON + sha256), its
 *                          state (pending, issued, partial, failed), attempt accounting and backoff, the lease,
 *                          and the inbox item it was delivered as.
 *
 * Every read and write names the org AND the person: there is no cross-person read here.
 */

const W = require('../lucid/intelligence/worldStore.js');
const AskStore = require('./settingsAskStore.js');

const DAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const KINDS = ['close', 'review'];
const DONE_STATES = ['issued', 'partial'];

/** The settable keys, in order, and the column each lives in. */
const KEY_COLUMNS = Object.freeze({
  'ladon.close.enabled': 'close_enabled',
  'ladon.close.hour': 'close_hour',
  'ladon.review.enabled': 'review_enabled',
  'ladon.review.day': 'review_day',
  'ladon.review.hour': 'review_hour',
});
const SETTING_KEYS = Object.keys(KEY_COLUMNS);
const COLUMNS = Object.values(KEY_COLUMNS);
const DEFAULTS = Object.freeze({
  close_enabled: 0, close_hour: '17:30', review_enabled: 0, review_day: 'fri', review_hour: '16:00', schedule_version: 1,
});

class RhythmSettingsError extends Error {
  constructor(message, field) { super(message); this.code = 'invalid_settings'; this.status = 400; this.field = field; }
}

function db() { return W.handle(); }

function ensureRhythmTables(d = db()) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS ladon_rhythm_settings (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      close_enabled INTEGER NOT NULL DEFAULT 0,
      close_hour TEXT NOT NULL DEFAULT '17:30',
      review_enabled INTEGER NOT NULL DEFAULT 0,
      review_day TEXT NOT NULL DEFAULT 'fri',
      review_hour TEXT NOT NULL DEFAULT '16:00',
      schedule_version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS ladon_rhythm (
      org_id TEXT NOT NULL,
      principal_user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      period_key TEXT NOT NULL,
      schedule_version INTEGER NOT NULL,
      review_json TEXT,
      wire_sha256 TEXT,
      issued_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'pending',
      last_error_class TEXT,
      next_attempt_at INTEGER,
      lease_until INTEGER,
      lease_owner TEXT,
      delivered_item_id TEXT,
      delivery_attempts INTEGER NOT NULL DEFAULT 0,
      delivery_next_at INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, principal_user_id, kind, period_key, schedule_version)
    );
    CREATE INDEX IF NOT EXISTS ladon_rhythm_person ON ladon_rhythm (org_id, principal_user_id, kind, period_key);
  `);
  // AQ-9H LADON-P7: registered approval cards whose answer applies a person's rhythm settings (rhythmSettingsAsks.js).
  AskStore.ensureAskTable(d, 'ladon_rhythm_settings_asks');
  return d;
}

// ── settings ────────────────────────────────────────────────────────────────

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

function bool(v, key) {
  if (v === true || v === 1 || v === '1' || v === 'true') return 1;
  if (v === false || v === 0 || v === '0' || v === 'false') return 0;
  throw new RhythmSettingsError(`${key} must be true or false`, key);
}

/** Validate a partial settings body (dotted keys); returns {column: value} for the keys it named. */
function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RhythmSettingsError('settings must be an object');
  for (const k of Object.keys(input)) {
    if (!SETTING_KEYS.includes(k)) throw new RhythmSettingsError(`unknown setting "${k}"`, k);
  }
  const out = {};
  for (const k of ['ladon.close.enabled', 'ladon.review.enabled']) if (k in input) out[KEY_COLUMNS[k]] = bool(input[k], k);
  for (const k of ['ladon.close.hour', 'ladon.review.hour']) {
    if (k in input) {
      if (typeof input[k] !== 'string' || !HM.test(input[k])) throw new RhythmSettingsError(`${k} must be HH:MM (24 hour)`, k);
      out[KEY_COLUMNS[k]] = input[k];
    }
  }
  if ('ladon.review.day' in input) {
    const d = String(input['ladon.review.day'] == null ? '' : input['ladon.review.day']).trim().toLowerCase();
    if (!DAY_NAMES.includes(d)) throw new RhythmSettingsError('ladon.review.day must be one day: mon, tue, wed, thu, fri, sat or sun', 'ladon.review.day');
    out.review_day = d;
  }
  return out;
}

function shapeSettings(row, exists) {
  return {
    'ladon.close.enabled': !!row.close_enabled, 'ladon.close.hour': row.close_hour,
    'ladon.review.enabled': !!row.review_enabled, 'ladon.review.day': row.review_day, 'ladon.review.hour': row.review_hour,
    schedule_version: row.schedule_version, updated_at: row.updated_at ?? null, exists,
  };
}

function settingsRow({ orgId, userId }) {
  return db().prepare('SELECT * FROM ladon_rhythm_settings WHERE org_id = ? AND user_id = ?').get(orgId, userId) || null;
}

/** The person's settings (defaults, opted OUT, when they have never set any). */
function getSettings({ orgId, userId }) {
  const row = settingsRow({ orgId, userId });
  return row ? shapeSettings(row, true) : shapeSettings({ ...DEFAULTS, updated_at: null }, false);
}

/** Write the person's own settings. Only the named keys change; schedule_version is bumped on a real change. */
function putSettings({ orgId, userId }, input, now = Date.now()) {
  if (!orgId || !userId) throw new RhythmSettingsError('an org and a person are required');
  const patch = validateSettings(input);
  const d = db();
  return d.transaction(() => {
    const cur = settingsRow({ orgId, userId });
    const base = cur || { ...DEFAULTS, schedule_version: 0 };
    const next = { ...base, ...patch };
    const changed = !cur || COLUMNS.some((c) => String(next[c]) !== String(base[c]));
    if (!changed) return shapeSettings(cur, true);
    const version = (base.schedule_version || 0) + 1;
    d.prepare(`INSERT INTO ladon_rhythm_settings (org_id, user_id, close_enabled, close_hour, review_enabled, review_day, review_hour, schedule_version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (org_id, user_id) DO UPDATE SET close_enabled = excluded.close_enabled, close_hour = excluded.close_hour,
        review_enabled = excluded.review_enabled, review_day = excluded.review_day, review_hour = excluded.review_hour,
        schedule_version = excluded.schedule_version, updated_at = excluded.updated_at`)
      .run(orgId, userId, next.close_enabled, next.close_hour, next.review_enabled, next.review_day, next.review_hour, version, now);
    return shapeSettings(settingsRow({ orgId, userId }), true);
  })();
}

/** Every person with the close or the review on (the scheduler's work list). */
function listEnabledSettings() {
  return db().prepare('SELECT * FROM ladon_rhythm_settings WHERE close_enabled = 1 OR review_enabled = 1 ORDER BY org_id, user_id').all();
}

// ── rows ────────────────────────────────────────────────────────────────────

const PK = 'org_id = ? AND principal_user_id = ? AND kind = ? AND period_key = ? AND schedule_version = ?';
const pkArgs = (k) => [k.orgId, k.userId, k.kind, k.periodKey, k.scheduleVersion];

function rhythmKey(k) { return `ladon:rhythm:${k.kind}:${k.orgId}:${k.userId}:${k.periodKey}:${k.scheduleVersion}`; }

function getRow(k) { return db().prepare(`SELECT * FROM ladon_rhythm WHERE ${PK}`).get(...pkArgs(k)) || null; }

/** Every row for the person's kind and period, under any schedule version. */
function rowsForPeriod({ orgId, userId, kind, periodKey }) {
  return db().prepare('SELECT * FROM ladon_rhythm WHERE org_id = ? AND principal_user_id = ? AND kind = ? AND period_key = ? ORDER BY schedule_version')
    .all(orgId, userId, kind, periodKey);
}

function ensurePending(k, now) {
  if (!KINDS.includes(k.kind)) throw new Error(`a rhythm row is a close or a review, never ${k.kind}`);
  db().prepare(`INSERT OR IGNORE INTO ladon_rhythm (org_id, principal_user_id, kind, period_key, schedule_version, state, attempts, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`).run(...pkArgs(k), now);
  return getRow(k);
}

/** The build lease: a conditional UPDATE only one writer can win (changes === 1). */
function claimBuild(k, { now, owner, leaseMs }) {
  const r = db().prepare(`UPDATE ladon_rhythm SET lease_until = ?, lease_owner = ?
    WHERE ${PK} AND state = 'pending' AND (lease_until IS NULL OR lease_until < ?) AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`)
    .run(now + leaseMs, owner, ...pkArgs(k), now, now);
  return r.changes === 1;
}

/** Fenced: only the lease holder may complete. Returns false when the lease was lost. */
function completeIssued(k, owner, { state, reviewJson, wireSha256, issuedAt }) {
  if (!DONE_STATES.includes(state)) throw new Error(`a completed review is issued or partial, never ${state}`);
  const r = db().prepare(`UPDATE ladon_rhythm SET state = ?, review_json = ?, wire_sha256 = ?, issued_at = ?,
      last_error_class = NULL, next_attempt_at = NULL, lease_until = NULL, lease_owner = NULL
    WHERE ${PK} AND lease_owner = ? AND state = 'pending'`)
    .run(state, reviewJson, wireSha256, issuedAt, ...pkArgs(k), owner);
  return r.changes === 1;
}

/** Fenced failure accounting: attempts++, error class kept, backoff pushed out; retired as failed at maxAttempts. */
function recordFailure(k, owner, { errorClass, now, waitMs, maxAttempts }) {
  const d = db();
  return d.transaction(() => {
    const row = d.prepare(`SELECT attempts FROM ladon_rhythm WHERE ${PK} AND lease_owner = ? AND state = 'pending'`).get(...pkArgs(k), owner);
    if (!row) return { ok: false, attempts: null, retired: false };
    const attempts = row.attempts + 1;
    const retired = attempts >= maxAttempts;
    d.prepare(`UPDATE ladon_rhythm SET attempts = ?, last_error_class = ?, state = ?, next_attempt_at = ?, lease_until = NULL, lease_owner = NULL
      WHERE ${PK} AND lease_owner = ?`)
      .run(attempts, String(errorClass || 'error').slice(0, 80), retired ? 'failed' : 'pending', retired ? null : now + waitMs, ...pkArgs(k), owner);
    return { ok: true, attempts, retired };
  })();
}

/** A pending row from a period that has passed is retired as failed: never built late, never back-filled. */
function retirePastPending({ orgId, userId, kind, current }) {
  return db().prepare(`UPDATE ladon_rhythm SET state = 'failed', last_error_class = COALESCE(last_error_class, 'period_passed'), lease_until = NULL, lease_owner = NULL
    WHERE org_id = ? AND principal_user_id = ? AND kind = ? AND state = 'pending' AND period_key < ?`).run(orgId, userId, kind, current).changes;
}

/** Delivery lease: an issued, undelivered row whose delivery backoff has passed. */
function claimDelivery(k, { now, owner, leaseMs }) {
  const r = db().prepare(`UPDATE ladon_rhythm SET lease_until = ?, lease_owner = ?
    WHERE ${PK} AND state IN ('issued', 'partial') AND delivered_item_id IS NULL
      AND (lease_until IS NULL OR lease_until < ?) AND (delivery_next_at IS NULL OR delivery_next_at <= ?)`)
    .run(now + leaseMs, owner, ...pkArgs(k), now, now);
  return r.changes === 1;
}

function markDelivered(k, owner, itemId) {
  return db().prepare(`UPDATE ladon_rhythm SET delivered_item_id = ?, lease_until = NULL, lease_owner = NULL WHERE ${PK} AND lease_owner = ?`)
    .run(String(itemId), ...pkArgs(k), owner).changes === 1;
}

function recordDeliveryFailure(k, owner, { now, waitMs }) {
  return db().prepare(`UPDATE ladon_rhythm SET delivery_attempts = delivery_attempts + 1, delivery_next_at = ?, lease_until = NULL, lease_owner = NULL
    WHERE ${PK} AND lease_owner = ?`).run(now + waitMs, ...pkArgs(k), owner).changes === 1;
}

// ── settings asks (a person's choice on an approval card applies their rhythm settings) ────────
// The same store as the brief's (settingsAskStore.js); applyAsk writes through putSettings above, so the responder's
// settings change exactly as the human PUT changes them.

const { ASK_STATES, validApprovalId } = AskStore;
const {
  registerAsk, getAsk, listPendingAsks, touchAsk, recordAskError, closeAsk, applyAsk,
} = AskStore.createAskStore({
  db: () => db(), table: 'ladon_rhythm_settings_asks', putSettings: (...a) => putSettings(...a),
  makeError: (message, field) => new RhythmSettingsError(message, field),
});

module.exports = {
  registerAsk, getAsk, listPendingAsks, touchAsk, recordAskError, closeAsk, applyAsk, validApprovalId, ASK_STATES,
  ensureRhythmTables, validateSettings, getSettings, putSettings, listEnabledSettings,
  rhythmKey, getRow, rowsForPeriod, ensurePending, claimBuild, completeIssued, recordFailure, retirePastPending,
  claimDelivery, markDelivered, recordDeliveryFailure,
  RhythmSettingsError, DEFAULTS, SETTING_KEYS, KEY_COLUMNS, DAY_NAMES, KINDS, DONE_STATES,
};
