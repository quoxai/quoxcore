'use strict';

/**
 * AQ-9H LADON Phase 3 (plan v6.2 3.1.3, 3.1.5, 3.3): the scheduled office brief's store.
 *
 * Two tables in lucid-world.db, beside the World Model and the LI-2 insights, through the shared
 * handle (worldStore.handle()). Idempotent CREATE IF NOT EXISTS, no numbered migrations, the same
 * pattern as insightStore.ensureInsightTables.
 *
 *   ladon_brief_settings  one row per person: opted in or not, when (local hour, IANA zone, days),
 *                         quiet hours, the at-risk window, and schedule_version, a counter bumped on
 *                         every real change so a changed schedule is a new key.
 *   ladon_briefs          one row per {org, person, LOCAL date, schedule_version}: the brief as
 *                         issued (wire JSON + its sha256), its state (pending, issued, partial,
 *                         failed), the attempt accounting and backoff, the lease that makes one
 *                         writer win, and the inbox item it was delivered as.
 *
 * Every read and write names the org AND the person: there is no cross-person read here.
 */

const W = require('../lucid/intelligence/worldStore.js');
const AskStore = require('./settingsAskStore.js');

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DEFAULTS = Object.freeze({
  enabled: 0, hour: '08:00', tz: 'UTC', days: 'mon,tue,wed,thu,fri',
  quiet_start: '21:00', quiet_end: '07:00', at_risk_window_hours: 48, schedule_version: 1,
});
const SETTING_FIELDS = ['enabled', 'hour', 'tz', 'days', 'quiet_start', 'quiet_end', 'at_risk_window_hours'];
const DONE_STATES = ['issued', 'partial'];

class BriefSettingsError extends Error {
  constructor(message, field) { super(message); this.code = 'invalid_settings'; this.status = 400; this.field = field; }
}

function db() { return W.handle(); }

function ensureBriefTables(d = db()) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS ladon_brief_settings (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      hour TEXT NOT NULL DEFAULT '08:00',
      tz TEXT NOT NULL DEFAULT 'UTC',
      days TEXT NOT NULL DEFAULT 'mon,tue,wed,thu,fri',
      quiet_start TEXT NOT NULL DEFAULT '21:00',
      quiet_end TEXT NOT NULL DEFAULT '07:00',
      at_risk_window_hours INTEGER NOT NULL DEFAULT 48,
      schedule_version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (org_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS ladon_brief_settings_enabled ON ladon_brief_settings (enabled);
    CREATE TABLE IF NOT EXISTS ladon_briefs (
      org_id TEXT NOT NULL,
      principal_user_id TEXT NOT NULL,
      local_date TEXT NOT NULL,
      schedule_version INTEGER NOT NULL,
      surface TEXT,
      detail INTEGER,
      brief_json TEXT,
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
      PRIMARY KEY (org_id, principal_user_id, local_date, schedule_version)
    );
    CREATE INDEX IF NOT EXISTS ladon_briefs_person ON ladon_briefs (org_id, principal_user_id, local_date);
  `);
  // The settings-asks table (shape shared with the rhythm's, settingsAskStore.js), incl. the VULCAN T2c FIND 1 columns.
  AskStore.ensureAskTable(d, 'ladon_brief_settings_asks');
  return d;
}

// ── settings ────────────────────────────────────────────────────────────────

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

function validTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

function normaliseDays(days) {
  const list = Array.isArray(days) ? days : String(days == null ? '' : days).split(',');
  const clean = list.map((d) => String(d).trim().toLowerCase()).filter(Boolean);
  if (!clean.length) throw new BriefSettingsError('days must name at least one of mon,tue,wed,thu,fri,sat,sun', 'days');
  for (const d of clean) if (!DAY_NAMES.includes(d)) throw new BriefSettingsError(`days: "${d}" is not one of mon,tue,wed,thu,fri,sat,sun`, 'days');
  // Week order, no repeats, so the same choice always stores the same string.
  return ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].filter((d) => clean.includes(d)).join(',');
}

/** Validate a partial settings body; returns only the fields it named, normalised. Throws BriefSettingsError. */
function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BriefSettingsError('settings must be an object');
  const out = {};
  for (const k of Object.keys(input)) {
    if (!SETTING_FIELDS.includes(k)) throw new BriefSettingsError(`unknown setting "${k}"`, k);
  }
  if ('enabled' in input) {
    const v = input.enabled;
    if (v === true || v === 1 || v === '1' || v === 'true') out.enabled = 1;
    else if (v === false || v === 0 || v === '0' || v === 'false') out.enabled = 0;
    else throw new BriefSettingsError('enabled must be true or false', 'enabled');
  }
  for (const k of ['hour', 'quiet_start', 'quiet_end']) {
    if (k in input) {
      if (typeof input[k] !== 'string' || !HM.test(input[k])) throw new BriefSettingsError(`${k} must be HH:MM (24 hour)`, k);
      out[k] = input[k];
    }
  }
  if ('tz' in input) {
    if (!validTz(input.tz)) throw new BriefSettingsError('tz must be an IANA time zone, like Europe/London', 'tz');
    out.tz = input.tz;
  }
  if ('days' in input) out.days = normaliseDays(input.days);
  if ('at_risk_window_hours' in input) {
    const n = Number(input.at_risk_window_hours);
    if (!Number.isInteger(n) || n < 1 || n > 24 * 14) throw new BriefSettingsError('at_risk_window_hours must be a whole number from 1 to 336', 'at_risk_window_hours');
    out.at_risk_window_hours = n;
  }
  return out;
}

function shapeSettings(row, exists) {
  return {
    enabled: !!row.enabled, hour: row.hour, tz: row.tz, days: row.days.split(','),
    quiet_start: row.quiet_start, quiet_end: row.quiet_end, at_risk_window_hours: row.at_risk_window_hours,
    schedule_version: row.schedule_version, updated_at: row.updated_at ?? null, exists,
  };
}

function settingsRow({ orgId, userId }) {
  return db().prepare('SELECT * FROM ladon_brief_settings WHERE org_id = ? AND user_id = ?').get(orgId, userId) || null;
}

/** The person's settings (defaults, opted OUT, when they have never set any). */
function getSettings({ orgId, userId }) {
  const row = settingsRow({ orgId, userId });
  return row ? shapeSettings(row, true) : shapeSettings({ ...DEFAULTS, updated_at: null }, false);
}

/**
 * Write the person's own settings. Only the named fields change. schedule_version is bumped on
 * every real change (an identical PUT is a no-op and keeps the version), so a changed schedule is
 * a new brief key.
 */
function putSettings({ orgId, userId }, input, now = Date.now()) {
  if (!orgId || !userId) throw new BriefSettingsError('an org and a person are required');
  const patch = validateSettings(input);
  const d = db();
  return d.transaction(() => {
    const cur = settingsRow({ orgId, userId });
    const base = cur || { ...DEFAULTS, schedule_version: 0 };
    const next = { ...base, ...patch };
    const changed = !cur || SETTING_FIELDS.some((k) => String(next[k]) !== String(base[k]));
    if (!changed) return shapeSettings(cur, true);
    const version = (base.schedule_version || 0) + 1;
    d.prepare(`INSERT INTO ladon_brief_settings (org_id, user_id, enabled, hour, tz, days, quiet_start, quiet_end, at_risk_window_hours, schedule_version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (org_id, user_id) DO UPDATE SET enabled = excluded.enabled, hour = excluded.hour, tz = excluded.tz, days = excluded.days,
        quiet_start = excluded.quiet_start, quiet_end = excluded.quiet_end, at_risk_window_hours = excluded.at_risk_window_hours,
        schedule_version = excluded.schedule_version, updated_at = excluded.updated_at`)
      .run(orgId, userId, next.enabled, next.hour, next.tz, next.days, next.quiet_start, next.quiet_end, next.at_risk_window_hours, version, now);
    return shapeSettings(settingsRow({ orgId, userId }), true);
  })();
}

/** Every opted-in person (the scheduler's work list). */
function listEnabledSettings() {
  return db().prepare('SELECT * FROM ladon_brief_settings WHERE enabled = 1 ORDER BY org_id, user_id').all();
}

/**
 * The people in these orgs whose at-risk window differs from the default (AQ-9H LADON Phase 7, the
 * at-risk sweep). Ids and the window only. Everyone else uses DEFAULTS.at_risk_window_hours.
 */
function listAtRiskWindows(orgIds) {
  if (!Array.isArray(orgIds) || !orgIds.length) return [];
  return db().prepare(`SELECT org_id, user_id, at_risk_window_hours FROM ladon_brief_settings
    WHERE at_risk_window_hours != ? AND org_id IN (${orgIds.map(() => '?').join(', ')})`)
    .all(DEFAULTS.at_risk_window_hours, ...orgIds);
}

// ── briefs ──────────────────────────────────────────────────────────────────

const PK = 'org_id = ? AND principal_user_id = ? AND local_date = ? AND schedule_version = ?';
const pkArgs = (k) => [k.orgId, k.userId, k.localDate, k.scheduleVersion];

function briefKey(k) { return `ladon:brief:${k.orgId}:${k.userId}:${k.localDate}:${k.scheduleVersion}`; }

function getBrief(k) { return db().prepare(`SELECT * FROM ladon_briefs WHERE ${PK}`).get(...pkArgs(k)) || null; }

/** Every row for the person's local date, under any schedule version. */
function rowsForDate({ orgId, userId, localDate }) {
  return db().prepare('SELECT * FROM ladon_briefs WHERE org_id = ? AND principal_user_id = ? AND local_date = ? ORDER BY schedule_version').all(orgId, userId, localDate);
}

function ensurePending(k, now) {
  db().prepare(`INSERT OR IGNORE INTO ladon_briefs (org_id, principal_user_id, local_date, schedule_version, state, attempts, created_at)
    VALUES (?, ?, ?, ?, 'pending', 0, ?)`).run(...pkArgs(k), now);
  return getBrief(k);
}

/**
 * The lease: a conditional UPDATE that only one writer can win (changes === 1). A row is claimable
 * while it is pending, its lease is free or lapsed, and its backoff has passed. A restart resumes a
 * row whose holder died once that holder's lease lapses.
 */
function claimBuild(k, { now, owner, leaseMs }) {
  const r = db().prepare(`UPDATE ladon_briefs SET lease_until = ?, lease_owner = ?
    WHERE ${PK} AND state = 'pending' AND (lease_until IS NULL OR lease_until < ?) AND (next_attempt_at IS NULL OR next_attempt_at <= ?)`)
    .run(now + leaseMs, owner, ...pkArgs(k), now, now);
  return r.changes === 1;
}

/** Fenced: only the lease holder may complete. Returns false when the lease was lost. */
function completeIssued(k, owner, { state, surface, detail, briefJson, wireSha256, issuedAt }) {
  if (!DONE_STATES.includes(state)) throw new Error(`a completed brief is issued or partial, never ${state}`);
  const r = db().prepare(`UPDATE ladon_briefs SET state = ?, surface = ?, detail = ?, brief_json = ?, wire_sha256 = ?, issued_at = ?,
      last_error_class = NULL, next_attempt_at = NULL, lease_until = NULL, lease_owner = NULL
    WHERE ${PK} AND lease_owner = ? AND state = 'pending'`)
    .run(state, surface, detail, briefJson, wireSha256, issuedAt, ...pkArgs(k), owner);
  return r.changes === 1;
}

/**
 * Fenced failure accounting. attempts++, the error class kept, next_attempt_at pushed out; at
 * maxAttempts the row is retired as failed (never issued). Returns {ok, attempts, retired}.
 */
function recordFailure(k, owner, { errorClass, now, waitMs, maxAttempts }) {
  const d = db();
  return d.transaction(() => {
    const row = d.prepare(`SELECT attempts FROM ladon_briefs WHERE ${PK} AND lease_owner = ? AND state = 'pending'`).get(...pkArgs(k), owner);
    if (!row) return { ok: false, attempts: null, retired: false };
    const attempts = row.attempts + 1;
    const retired = attempts >= maxAttempts;
    d.prepare(`UPDATE ladon_briefs SET attempts = ?, last_error_class = ?, state = ?, next_attempt_at = ?, lease_until = NULL, lease_owner = NULL
      WHERE ${PK} AND lease_owner = ?`)
      .run(attempts, String(errorClass || 'error').slice(0, 80), retired ? 'failed' : 'pending', retired ? null : now + waitMs, ...pkArgs(k), owner);
    return { ok: true, attempts, retired };
  })();
}

/** A pending row from a local date that has passed is retired as failed: never issued late, never back-filled. */
function retirePastPending({ orgId, userId, today }) {
  return db().prepare(`UPDATE ladon_briefs SET state = 'failed', last_error_class = COALESCE(last_error_class, 'day_passed'), lease_until = NULL, lease_owner = NULL
    WHERE org_id = ? AND principal_user_id = ? AND state = 'pending' AND local_date < ?`).run(orgId, userId, today).changes;
}

/** Delivery lease: an issued, undelivered row whose delivery backoff has passed. */
function claimDelivery(k, { now, owner, leaseMs }) {
  const r = db().prepare(`UPDATE ladon_briefs SET lease_until = ?, lease_owner = ?
    WHERE ${PK} AND state IN ('issued', 'partial') AND delivered_item_id IS NULL
      AND (lease_until IS NULL OR lease_until < ?) AND (delivery_next_at IS NULL OR delivery_next_at <= ?)`)
    .run(now + leaseMs, owner, ...pkArgs(k), now, now);
  return r.changes === 1;
}

function markDelivered(k, owner, itemId) {
  return db().prepare(`UPDATE ladon_briefs SET delivered_item_id = ?, lease_until = NULL, lease_owner = NULL WHERE ${PK} AND lease_owner = ?`)
    .run(String(itemId), ...pkArgs(k), owner).changes === 1;
}

function recordDeliveryFailure(k, owner, { now, waitMs }) {
  return db().prepare(`UPDATE ladon_briefs SET delivery_attempts = delivery_attempts + 1, delivery_next_at = ?, lease_until = NULL, lease_owner = NULL
    WHERE ${PK} AND lease_owner = ?`).run(now + waitMs, ...pkArgs(k), owner).changes === 1;
}

function summarise(row) {
  let brief = null;
  try { brief = row.brief_json ? JSON.parse(row.brief_json) : null; } catch { brief = null; }
  return {
    local_date: row.local_date,
    schedule_version: row.schedule_version,
    state: row.state,
    issued_at: row.issued_at ? new Date(row.issued_at).toISOString() : null,
    headline: brief ? brief.headline || null : null,
    items: brief && Array.isArray(brief.items) ? brief.items.length : 0,
    coverage: brief ? brief.coverage || null : null,
    delivered: !!row.delivered_item_id,
    attempts: row.attempts,
    ...(row.last_error_class && row.state !== 'issued' && row.state !== 'partial' ? { last_error_class: row.last_error_class } : {}),
  };
}

/** The person's own rows on or after sinceDate (YYYY-MM-DD), newest first. */
function listHistory({ orgId, userId }, { sinceDate } = {}) {
  const rows = db().prepare(`SELECT * FROM ladon_briefs WHERE org_id = ? AND principal_user_id = ? AND local_date >= ?
    ORDER BY local_date DESC, schedule_version DESC`).all(orgId, userId, sinceDate || '0000-00-00');
  return rows.map(summarise);
}

/** The person's latest issued or partial brief, or null. */
function latestBrief({ orgId, userId }) {
  const row = db().prepare(`SELECT * FROM ladon_briefs WHERE org_id = ? AND principal_user_id = ? AND state IN ('issued', 'partial')
    ORDER BY local_date DESC, schedule_version DESC LIMIT 1`).get(orgId, userId);
  if (!row) return null;
  const s = summarise(row);
  return { local_date: s.local_date, state: s.state, issued_at: s.issued_at, headline: s.headline };
}

// ── settings asks (a person's choice on an approval card applies their brief settings) ─────────

const { ASK_STATES, validApprovalId } = AskStore;
const {
  registerAsk, getAsk, listPendingAsks, touchAsk, recordAskError, closeAsk, applyAsk,
} = AskStore.createAskStore({
  db: () => db(), table: 'ladon_brief_settings_asks', putSettings: (...a) => putSettings(...a),
  makeError: (message, field) => new BriefSettingsError(message, field),
});

module.exports = {
  registerAsk, getAsk, listPendingAsks, touchAsk, recordAskError, closeAsk, applyAsk, validApprovalId, ASK_STATES,
  ensureBriefTables, validateSettings, getSettings, putSettings, listEnabledSettings, listAtRiskWindows, validTz, normaliseDays,
  briefKey, getBrief, rowsForDate, ensurePending, claimBuild, completeIssued, recordFailure, retirePastPending,
  claimDelivery, markDelivered, recordDeliveryFailure, listHistory, latestBrief, summarise,
  BriefSettingsError, DEFAULTS, DAY_NAMES, DONE_STATES,
};
