'use strict';

/**
 * AQ-9H LADON Phase 6 slice 2 (plan v6.2 3.1.4): the timer that sweeps Ladon's durable hand-offs
 * (lib/ladon/delegations.js sweep: late, re-raise once, abandon).
 *
 * Kept apart from delegations.js so the boot-jobs inventory (test/bootJobsInventory.test.js scans
 * lib files named *scheduler*) sees and classifies its timer. Same shape as
 * lib/proposals/dispatchScheduler.js:
 *   - first tick after a boot settle (default 2 min), never in the boot rush;
 *   - one tick at a time (each re-arms itself after it finishes, never an overlapping interval);
 *   - a tick that throws, or a sweep that reports failures, is a FAILURE, counted apart from an
 *     empty tick (nothing due, or every org off);
 *   - zero-progress ticks double the delay up to maxIntervalMs; any progress resets it;
 *   - retirement lives in the store: closed and abandoned rows are never selected again and a
 *     row is re-raised at most once (reraised_at), so no row is re-attempted forever.
 *
 * OFF unless the registered org setting LADON_DELEGATION_SWEEP_ENABLED is on (Platform
 * Capabilities, `quox settings set`). It is read fresh for each org with work on every tick, so an
 * org with it off is never touched and a change applies on the next tick with no restart.
 */

const SETTING_KEY = 'LADON_DELEGATION_SWEEP_ENABLED';
const DEFAULT_MAX_INTERVAL_MS = 15 * 60_000;

/**
 * The Ladon AWARE feed (LUCID feed 'ladon', read by `quox ladon status` through statusApi feedState). Written
 * from this tick only (no timer of its own, never boot-triggered), per org with hand-off records AND the sweep
 * setting on: a heartbeat whose ttl outlives two idle ticks at the backoff cap, plus one status subject whose
 * STATE is the counts {open, late, reraised} only. No-PII rule (as contactsq/aware.js): no task text, no
 * agent-written text, no person, no user id. A failure is counted (feed_failed), logged, never thrown.
 */
const LADON_FEED = 'ladon';
const LADON_STATUS_SUBJECT = 'ladon:status';
const LADON_FEED_TTL_S = (2 * DEFAULT_MAX_INTERVAL_MS) / 1000 + 300; // 2100

function emitLadonFeed({ D, isEnabled, lucid, journal = null, log }) {
  const out = { feed_orgs: 0, feed_failed: 0 };
  const src = { surface: 'collector', feed: LADON_FEED };
  let orgIds = [];
  try { orgIds = D.distinctOrgs(); } catch (err) {
    out.feed_failed += 1;
    log(`[ladon delegations] feed: listing orgs failed (counted as a failure): ${err && err.message}`);
    return out;
  }
  for (const orgId of orgIds) {
    let on;
    try { on = isEnabled(orgId); } catch (err) {
      // A settings read that throws is a FAILURE, never read as "off".
      out.feed_failed += 1;
      log(`[ladon delegations] feed: setting read failed org=${orgId} (counted as a failure): ${err && err.message}`);
      continue;
    }
    if (!on) continue;
    try {
      const c = D.stateCounts(orgId);
      // Declared expected (as contactsq/aware.js does), so a Ladon that goes silent reads stale, not not_heard forever.
      if (journal) journal.declareExpected(orgId, [LADON_FEED]);
      const hb = lucid.emit({ org_id: orgId, kind: 'heartbeat', ttl_s: LADON_FEED_TTL_S, source: src });
      const st = lucid.emit({
        org_id: orgId, ledger: 'operational', subject: LADON_STATUS_SUBJECT, kind: 'state', source: src,
        state: { open: c.open, late: c.late, reraised: c.reraised },
        summary: 'Ladon hand-offs', salience: { needs: 'none', gates: [] },
      });
      // emit.js never throws (it logs and returns null), so a null return is the failure signal.
      if (!hb || !st) throw new Error('LUCID emit returned nothing (journal not ready or append failed)');
      out.feed_orgs += 1;
    } catch (err) {
      out.feed_failed += 1;
      log(`[ladon delegations] feed: emit failed org=${orgId} (counted as a failure): ${err && err.message}`);
    }
  }
  return out;
}

/**
 * One sweep pass with the per-org setting gate, then the Ladon LUCID feed.
 * Returns { late, reraised, abandoned, failed, orgs, feed_orgs, feed_failed }.
 */
function runSweepTick({ now = () => Date.now(), getSetting, onReraise, abandonAfterMs, lucid, journal, log } = {}) {
  const D = require('./delegations.js');
  const read = typeof getSetting === 'function' ? getSetting : (org, key) => require('../configResolver.js').getSetting(org, key);
  const decided = new Map();
  const isEnabled = (orgId) => {
    if (!decided.has(orgId)) {
      // A settings read that throws is surfaced to the sweep's failure count, not swallowed as "off".
      const v = read(orgId, SETTING_KEY);
      decided.set(orgId, !!(v && v.on === true));
    }
    return decided.get(orgId);
  };
  const r = D.sweep({ now: now(), isEnabled, onReraise, ...(abandonAfterMs ? { abandonAfterMs } : {}) });
  const orgs = decided.size;
  const realEmit = require('../lucid/emit.js');
  const emitter = lucid || realEmit;
  const feed = emitLadonFeed({
    D, isEnabled,
    lucid: emitter,
    // The expected-feeds declaration goes to the real journal only with the real emitter (an injected test emitter has none).
    journal: journal || (emitter === realEmit ? require('../lucid/journal.js') : null),
    log: typeof log === 'function' ? log : (m) => console.warn(m),
  });
  return { ...r, orgs, ...feed };
}

function createDelegationSweepScheduler({
  runTick,
  intervalMs = 60_000,
  maxIntervalMs = DEFAULT_MAX_INTERVAL_MS,
  settleMs = 2 * 60_000,
  graceMs = 5_000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  nowFn = Date.now,
  log = (m) => console.log(m),
} = {}) {
  if (typeof runTick !== 'function') throw new Error('createDelegationSweepScheduler needs runTick');
  let timer = null;
  let started = false;
  let stopped = false;
  let delay = intervalMs;
  let armedAt = null; // when the armed tick fires (nowFn clock), so a wake can tell whether it is sooner
  const tallies = { ticks: 0, emptyTicks: 0, tickFailures: 0, sweepFailures: 0, feedFailures: 0, late: 0, reraised: 0, abandoned: 0 };

  const arm = (ms) => {
    if (stopped) return;
    timer = setTimeoutFn(loop, ms);
    armedAt = nowFn() + ms;
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  async function loop() {
    if (stopped) return;
    tallies.ticks += 1;
    let progress = false;
    try {
      const r = (await runTick()) || {};
      const moved = (r.late || 0) + (r.reraised || 0) + (r.abandoned || 0);
      progress = moved > 0;
      tallies.late += r.late || 0;
      tallies.reraised += r.reraised || 0;
      tallies.abandoned += r.abandoned || 0;
      tallies.sweepFailures += r.failed || 0;
      tallies.feedFailures += r.feed_failed || 0;
      if (!progress && !(r.failed > 0)) tallies.emptyTicks += 1;
      if (progress || r.failed || r.feed_failed) log(`[ladon delegations] sweep tick: ${JSON.stringify({ orgs: r.orgs, late: r.late || 0, reraised: r.reraised || 0, abandoned: r.abandoned || 0, failed: r.failed || 0, feed_orgs: r.feed_orgs || 0, feed_failed: r.feed_failed || 0 })}`);
    } catch (err) {
      tallies.tickFailures += 1;
      log(`[ladon delegations] sweep tick FAILED (${tallies.tickFailures} so far): ${err && err.message}`);
    }
    delay = progress ? intervalMs : Math.min(delay * 2, maxIntervalMs);
    arm(delay);
  }

  const api = {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      arm(settleMs);
      _active = api;
    },
    stop() {
      stopped = true;
      if (timer) clearTimeoutFn(timer);
      timer = null;
      if (_active === api) _active = null;
    },
    /**
     * A hand-off was opened with this deadline: make sure a tick runs soon after it (deadline + grace),
     * so it is marked late within seconds rather than at the idle backoff cap. Never delays a sooner tick;
     * resets the backoff, since there is new work. No-op before start or after stop.
     */
    wakeAt(deadlineAt) {
      if (!started || stopped || !Number.isFinite(deadlineAt)) return;
      const ms = Math.max(1000, deadlineAt + graceMs - nowFn());
      if (timer && armedAt !== null && armedAt <= nowFn() + ms) return;
      if (timer) clearTimeoutFn(timer);
      delay = intervalMs;
      arm(ms);
    },
    stats() { return { ...tallies, delayMs: delay }; },
  };
  return api;
}

// The running sweep (one per process), so a new hand-off can wake it at its deadline.
let _active = null;
/** Best effort: wake the running sweep for a deadline. Never throws into the hand-off path. */
function wakeForDeadline(deadlineAt) {
  try { if (_active) _active.wakeAt(deadlineAt); } catch (err) { console.warn('[ladon delegations] sweep wake failed (non-fatal):', err && err.message); }
}
function _setActiveSchedulerForTest(s) { _active = s; }

module.exports = { SETTING_KEY, LADON_FEED, LADON_STATUS_SUBJECT, LADON_FEED_TTL_S, runSweepTick, createDelegationSweepScheduler, wakeForDeadline, _setActiveSchedulerForTest };
