/**
 * Persisted schedule for the daily AEE retention prune (server.js pruneAEEDatabase).
 *
 * 2026-11-09: the boot-armed run (setTimeout 5 min after boot) re-armed a CPU
 * storm on every deploy, and a plain setInterval(24 h) restarts on every boot,
 * so with ~8 deploys a day it would never fire and AEE would grow unbounded.
 * A cheap periodic tick asks decidePruneRun(); state lives in aee_gc_state
 * (same table as the per-intent GC in aeeRetentionGc.cjs, distinct keys), so a
 * boot never resets it.
 *
 * Scheduler triad:
 *  - failure accounting: completions and failures are recorded separately
 *    (prune_last_completed_ms vs prune_fail_count / prune_last_failure_reason);
 *  - backoff: each consecutive failure doubles the wait (30 min base, capped at
 *    24 h) before the next attempt;
 *  - retirement: the prune is idempotent and keeps no work queue; the backlog
 *    cursor seeks past witnessed rows instead of retrying them. The job itself is
 *    never retired (that would let AEE grow unbounded); the 24 h backoff cap means
 *    a broken prune costs at most one attempt per night.
 */
const { createPersistedSchedule, HOUR_MS, MIN_MS, DAY_MS } = require('./persistedSchedule.js');

// Same table as the per-intent GC in aeeRetentionGc.cjs, distinct keys (prune_*).
const schedule = createPersistedSchedule({
  table: 'aee_gc_state',
  keyPrefix: 'prune_',
  window: '02:00-04:00',   // UTC, the nightly quiet window
  minGapMs: 20 * HOUR_MS,  // at most once per window (window < gap < 24 h so tick drift never skips a night)
  backoffBaseMs: 30 * MIN_MS,
  backoffCapMs: DAY_MS,
});

const { DEFAULTS } = schedule;
// Exported key map unchanged from before the extraction (prune_last_rows is unused here).
const { lastRows: _unused, ...KEYS } = schedule.KEYS;

function readPruneState(db) {
  const { lastRows, ...s } = schedule.readState(db);
  return s;
}

/** Should this tick run the prune? See persistedSchedule.decide (never because of a boot). */
const decidePruneRun = (opts) => schedule.decide(opts);

/** Record a prune outcome: ok = completion, skipped = nothing, else failure with capped backoff. */
function recordPruneOutcome(db, opts = {}) {
  schedule.recordOutcome(db, opts);
  return readPruneState(db);
}

module.exports = { decidePruneRun, recordPruneOutcome, readPruneState, DEFAULTS, KEYS };
