/**
 * A boot-proof schedule for a heavy background job, persisted in a key/value table.
 *
 * Extracted from lib/aeePruneSchedule.js (2026-11-09) so the MON-GOV baseline
 * recompute uses the same shape. A cheap periodic tick asks decide(); state lives
 * in a (key, value) table under `keyPrefix`, so a boot never resets it.
 *
 * Scheduler triad:
 *  - failure accounting: completions and failures are recorded separately
 *    (<prefix>last_completed_ms vs <prefix>fail_count / <prefix>last_failure_reason);
 *  - backoff: each consecutive failure doubles the wait (base, capped) before the
 *    next attempt;
 *  - retirement: callers must be idempotent and keep no work queue; the job itself
 *    is never retired, the backoff cap bounds a broken job to one attempt per cap.
 */
const { inWindowUtc } = require('./aeeRetentionGc.cjs');

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const num = (v) => { const n = v == null ? NaN : Number(v); return Number.isFinite(n) ? n : null; };

function createPersistedSchedule({
  table,
  keyPrefix,
  ensureSql = null,
  window = '02:00-04:00',
  minGapMs = 20 * HOUR_MS,
  backoffBaseMs = 30 * MIN_MS,
  backoffCapMs = DAY_MS,
}) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`bad schedule table name: ${table}`);
  const KEYS = {
    lastCompleted: `${keyPrefix}last_completed_ms`,
    failCount: `${keyPrefix}fail_count`,
    nextAttempt: `${keyPrefix}next_attempt_ms`,
    lastFailure: `${keyPrefix}last_failure_reason`,
    lastFailureAt: `${keyPrefix}last_failure_ms`,
    lastRows: `${keyPrefix}last_rows`,
  };
  const DEFAULTS = { window, minGapMs, backoffBaseMs, backoffCapMs };
  const ddl = ensureSql || `CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

  const ensureState = (db) => db.exec(ddl);
  const getKey = (db, key) => {
    const r = db.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key);
    return r ? r.value : null;
  };
  const setKey = (db, key, value) => {
    if (value == null) {
      db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(key);
      return;
    }
    db.prepare(`INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, String(value));
  };

  function readState(db) {
    ensureState(db);
    return {
      lastCompletedMs: num(getKey(db, KEYS.lastCompleted)),
      failCount: num(getKey(db, KEYS.failCount)) || 0,
      nextAttemptMs: num(getKey(db, KEYS.nextAttempt)),
      lastFailureReason: getKey(db, KEYS.lastFailure),
      lastFailureMs: num(getKey(db, KEYS.lastFailureAt)),
      lastRows: num(getKey(db, KEYS.lastRows)),
    };
  }

  /**
   * Should this tick run the job? Never true because of a boot: requires the
   * quiet window, the post-boot settle period (jittered by the caller), no active
   * backoff, and minGapMs since the last COMPLETED run.
   */
  function decide({ db, now = Date.now(), bootMs, settleMs = 30 * MIN_MS, window: win = DEFAULTS.window, minGapMs: gap = DEFAULTS.minGapMs }) {
    if (!db) return { run: false, reason: 'no_db' };
    if (!inWindowUtc(now, win)) return { run: false, reason: 'outside_window' };
    if (bootMs != null && now - bootMs < settleMs) return { run: false, reason: 'boot_settle' };
    const s = readState(db);
    if (s.nextAttemptMs != null && now < s.nextAttemptMs) return { run: false, reason: 'backoff' };
    if (s.lastCompletedMs != null && now - s.lastCompletedMs < gap) return { run: false, reason: 'ran_recently' };
    return { run: true, reason: s.lastCompletedMs == null ? 'never_run' : 'due' };
  }

  /**
   * Record an outcome. ok -> completion (clears failures; `rows` kept so an empty
   * result is visible as a completion with 0 rows, never as a failure). skipped
   * (already in progress) -> nothing. Otherwise a failure: count it, keep the
   * reason, and back off exponentially (capped).
   */
  function recordOutcome(db, { ok, skipped = false, reason = null, rows = null, now = Date.now(), backoffBaseMs: base = DEFAULTS.backoffBaseMs, backoffCapMs: cap = DEFAULTS.backoffCapMs } = {}) {
    ensureState(db);
    if (skipped) return readState(db);
    if (ok) {
      setKey(db, KEYS.lastCompleted, now);
      setKey(db, KEYS.failCount, 0);
      setKey(db, KEYS.nextAttempt, null);
      if (rows != null) setKey(db, KEYS.lastRows, rows);
      return readState(db);
    }
    const failCount = (readState(db).failCount || 0) + 1;
    const backoff = Math.min(cap, base * 2 ** Math.min(30, failCount - 1));
    setKey(db, KEYS.failCount, failCount);
    setKey(db, KEYS.nextAttempt, now + backoff);
    setKey(db, KEYS.lastFailure, reason || 'error');
    setKey(db, KEYS.lastFailureAt, now);
    return readState(db);
  }

  return { decide, recordOutcome, readState, DEFAULTS, KEYS };
}

module.exports = { createPersistedSchedule, MIN_MS, HOUR_MS, DAY_MS };
