'use strict';
/**
 * COLLECTOR-RES P3d: the conv-summary-repair job (design section 5, "Repair job").
 *
 * The drain (lib/conversationSummary/drain.js) only folds: when a deleted error row leaves other errors in its corr,
 * the next last_error_ts could need an unbounded walk, so the fold queues a conversation_summary_dirty row instead.
 * This job drains that table: per tick, ONE write transaction recomputes last_error_ts for at most perTick dirty rows
 * (MAX(ts) of the corr's error rows, a seek on idx_envelopes_org_corr_ts) and deletes them.
 *
 * Triad (house rule), through the job runner (lib/jobs/jobRunner.js wrap): a throw is a FAILURE, counted apart from
 * { processed: 0 } (empty, so the runner backs off, capped); retirement after the runner's retireAfter consecutive
 * failures; a repaired row is deleted, so the same work is never attempted twice.
 */

const { prepareFold, repairDirty } = require('./drain.js');
const { createPacedYield } = require('../bootYield.js');

// COLLECTOR-RES 2026-12-01 21:06:48Z: a 34.3 s loop block with this job as the only thing running and the host disk
// clear. 200 dirty rows were repaired in ONE transaction, and the seek (MAX(ts) over a corr filtered on type, which
// the (org_id, corr, ts) index does not cover) walks a big corr's whole range when no error row is left. The repair
// now has the drain's treatment: the pause and loop-degraded gates, REPAIR_CHUNK rows per transaction with a paced
// yield between chunks, and a REPAIR_BUDGET_MS time budget per tick; what is left waits for the next tick.
const REPAIR_CHUNK = 10;
const REPAIR_BUDGET_MS = 50;

function createConvSummaryRepair({
  db, perTick = 200, chunk = REPAIR_CHUNK, budgetMs = REPAIR_BUDGET_MS,
  isPaused = () => false, loopDegraded = () => false,
  yieldFactory = () => createPacedYield({ ratio: 2 }), clock = () => Date.now(),
} = {}) {
  const stmts = prepareFold(db);
  const tx = db.transaction((n) => repairDirty(db, n, stmts));
  const flag = (fn) => { try { return !!fn(); } catch { return false; } };
  const status = { skipped_ticks: 0, last_skip: null, last_processed: 0, last_took_ms: null, last_budget_hit: false };
  // One job tick. -> { processed: n } (0 when no dirty rows are queued), plus skipped: 'paused' | 'loop_degraded' when a
  // gate held it, plus budget_hit: true when the time budget ended it early. A throw is a failure (the runner counts it).
  async function tick() {
    if (flag(isPaused)) { status.skipped_ticks += 1; status.last_skip = 'paused'; return { processed: 0, skipped: 'paused' }; }
    if (flag(loopDegraded)) { status.skipped_ticks += 1; status.last_skip = 'loop_degraded'; return { processed: 0, skipped: 'loop_degraded' }; }
    const pace = yieldFactory();
    const started = clock();
    let processed = 0;
    let budgetHit = false;
    while (processed < perTick) {
      const n = tx(Math.min(chunk, perTick - processed));
      processed += n;
      if (n < chunk) break; // the dirty table is empty (or perTick reached)
      if (clock() - started >= budgetMs) { budgetHit = true; break; }
      await pace();
    }
    status.last_processed = processed; status.last_took_ms = clock() - started; status.last_budget_hit = budgetHit;
    return budgetHit ? { processed, budget_hit: true } : { processed };
  }
  return { tick, status: () => ({ ...status }) };
}

module.exports = { createConvSummaryRepair, REPAIR_CHUNK, REPAIR_BUDGET_MS };
