'use strict';

/**
 * QUOXPROPOSALS P1: the timer that drives dispatcher.js runTick.
 *
 * Kept apart from dispatcher.js so the boot-jobs inventory (test/bootJobsInventory.test.js scans
 * lib files named *scheduler*) sees and classifies its timer.
 *
 *   - first tick after a boot settle (default 2 min), never in the boot rush;
 *   - one tick at a time (each re-arms itself after it finishes, never an overlapping interval);
 *   - a tick that throws is a FAILURE, counted apart from an empty tick (nothing due / every org off);
 *   - zero-progress ticks double the delay up to maxIntervalMs; any progress resets it.
 *
 * The per-org switch (PROPOSALS_DISPATCH_ENABLED, default off) is read inside runTick for each
 * org with work, so an org with it off is never touched and a change applies on the next tick.
 */

function createDispatchScheduler({
  runTick,
  intervalMs = 15_000,
  maxIntervalMs = 5 * 60_000,
  settleMs = 2 * 60_000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = (m) => console.log(m),
  label = 'dispatch',
} = {}) {
  if (typeof runTick !== 'function') throw new Error('createDispatchScheduler needs runTick');
  let timer = null;
  let started = false;
  let stopped = false;
  let delay = intervalMs;
  const tallies = { ticks: 0, emptyTicks: 0, tickFailures: 0, dispatchFailures: 0, acked: 0, retired: 0 };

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
      progress = !!r.progress;
      tallies.acked += r.acked || 0;
      tallies.retired += r.retired || 0;
      tallies.dispatchFailures += (r.failed || 0) + (r.errors || 0);
      if (!progress && !(r.claimed > 0) && !(r.errors > 0) && !(r.failed > 0)) tallies.emptyTicks += 1;
      if (r.claimed || r.retired || r.errors || r.requeued) {
        log(`[Proposals] ${label} tick: ${JSON.stringify({ orgs: r.orgs, claimed: r.claimed, acked: r.acked, failed: r.failed, errors: r.errors, requeued: r.requeued, retired: r.retired })}`);
      }
    } catch (err) {
      tallies.tickFailures += 1;
      log(`[Proposals] ${label} tick FAILED (${tallies.tickFailures} so far): ${err && err.message}`);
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

module.exports = { createDispatchScheduler };
