'use strict';

/**
 * AQ-9H LADON Phase 7 gap (2026-11-17): the timer for the commitments at-risk sweep
 * (lib/ladon/atRisk.js runAtRiskTick).
 *
 * Kept apart from atRisk.js so the boot-jobs inventory (test/bootJobsInventory.test.js scans lib
 * files named *scheduler*) sees and classifies its timer. Same shape as delegationScheduler.js:
 *   - start() only arms one unref'd timer after a boot settle (default 2 min): no startup work;
 *   - one tick at a time (each re-arms itself after it finishes, never an overlapping interval);
 *   - a tick that throws, or a sweep that reports failures, is a FAILURE, counted apart from an
 *     empty tick (nothing due, or every org off);
 *   - zero-progress ticks double the delay up to maxIntervalMs; any progress resets it;
 *   - retirement lives in the rows: an at_risk row is never selected again, and a row that keeps
 *     failing is retired in ladon_at_risk_failures, so no row is re-attempted forever.
 *
 * OFF unless the registered org setting LADON_AT_RISK_SWEEP_ENABLED is on (Platform Capabilities,
 * `quox settings set`), read fresh for each org with candidate rows on every tick.
 */

function createAtRiskScheduler({
  runTick,
  intervalMs = 5 * 60_000,
  maxIntervalMs = 30 * 60_000,
  settleMs = 2 * 60_000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = (m) => console.log(m),
} = {}) {
  if (typeof runTick !== 'function') throw new Error('createAtRiskScheduler needs runTick');
  let timer = null;
  let started = false;
  let stopped = false;
  let delay = intervalMs;
  const tallies = { ticks: 0, emptyTicks: 0, tickFailures: 0, sweepFailures: 0, marked: 0, skipped: 0, retired: 0 };

  const arm = (ms) => {
    if (stopped) return;
    timer = setTimeoutFn(loop, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  async function loop() {
    if (stopped) return;
    tallies.ticks += 1;
    let progress = false;
    try {
      const r = (await runTick()) || {};
      progress = (r.marked || 0) > 0;
      tallies.marked += r.marked || 0;
      tallies.skipped += r.skipped || 0;
      tallies.retired += r.retired || 0;
      tallies.sweepFailures += r.failed || 0;
      if (!progress && !(r.failed > 0)) tallies.emptyTicks += 1;
      if (progress || r.failed) log(`[ladon at-risk] sweep tick: ${JSON.stringify({ orgs: r.orgs || 0, marked: r.marked || 0, skipped: r.skipped || 0, failed: r.failed || 0, retired: r.retired || 0 })}`);
    } catch (err) {
      tallies.tickFailures += 1;
      log(`[ladon at-risk] sweep tick FAILED (${tallies.tickFailures} so far): ${err && err.message}`);
    }
    delay = progress ? intervalMs : Math.min(delay * 2, maxIntervalMs);
    arm(delay);
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      arm(settleMs);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeoutFn(timer);
      timer = null;
    },
    stats() { return { ...tallies, delayMs: delay }; },
  };
}

module.exports = { createAtRiskScheduler };
