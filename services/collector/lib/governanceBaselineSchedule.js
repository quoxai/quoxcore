/**
 * Persisted schedule for the MON-GOV behaviour baseline recompute (server.js
 * startGovernanceBaselineRunner).
 *
 * 2026-11-09: the catch-up fired 180 s after every boot and froze the loop for up
 * to 13 s per slice ("baseline catch-up: 96 summaries computed (131584ms)"), and
 * the daily setInterval(24 h) restarted on every boot. A periodic tick now asks
 * decideBaselineRun(); state lives in agent_behavior_meta (keys baseline_*), so a
 * boot never resets it and never triggers a run. Same shape as the AEE prune
 * (lib/aeePruneSchedule.js), via lib/persistedSchedule.js.
 *
 * Triad: completions, empty results (completion with last_rows 0) and failures are
 * recorded distinctly; failures back off (30 min base, capped at 24 h); the
 * recompute is idempotent with no work queue, so nothing is re-attempted forever
 * beyond one capped attempt per day.
 */
const { createPersistedSchedule, HOUR_MS, MIN_MS, DAY_MS } = require('./persistedSchedule.js');

const schedule = createPersistedSchedule({
  table: 'agent_behavior_meta',
  keyPrefix: 'baseline_',
  // Same DDL as initAgentBehaviorBaselines, so whichever runs first creates the same table.
  ensureSql: `CREATE TABLE IF NOT EXISTS agent_behavior_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      set_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  window: '04:00-06:00',   // UTC, after the AEE prune window (02:00-04:00) so the two never overlap
  minGapMs: 20 * HOUR_MS,  // at most once per window
  backoffBaseMs: 30 * MIN_MS,
  backoffCapMs: DAY_MS,
});

module.exports = {
  decideBaselineRun: (opts) => schedule.decide(opts),
  recordBaselineOutcome: (db, opts) => schedule.recordOutcome(db, opts),
  readBaselineState: (db) => schedule.readState(db),
  DEFAULTS: schedule.DEFAULTS,
  KEYS: schedule.KEYS,
};
