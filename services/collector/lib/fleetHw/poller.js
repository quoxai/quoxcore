'use strict';

/**
 * Fleet hardware poller (HYPERION-NEXT P10). Collects bare-metal hardware health for the instance operator org on
 * an interval (default 30 min). OFF by default: it only arms when FLEET_HW_POLL=1, so a deploy is inert until an
 * operator turns it on. Its state (enabled, interval, totals, backoff) is reported by GET /api/v1/fleet/hw.
 *
 * Loop hygiene (the triad, house reference: quoxbrain embeddingBackfillScheduler / proxmoxPoolScheduler):
 *   1. Failures are counted DISTINCTLY from empty ticks. "No operator org" or "no bare-metal hosts" is a noop; a
 *      thrown collection, a refused registry read or a host that stopped answering is a failure.
 *   2. A tick that failed with zero hosts reported backs off for a growing, CAPPED number of ticks (1, 2, 4 .. max).
 *   3. No infinite retries: a host that misses MAX_HOST_MISSES ticks in a row is retired from the automatic set and
 *      only comes back on a manual refresh (POST /api/v1/fleet/hw/refresh), which clears its retirement.
 * Not boot-triggered: start() only arms the interval (unref()'d), so a restart never fires a collection.
 */

const TICK_MS = 30 * 60 * 1000;
const MAX_BACKOFF_TICKS = 8;   // 4h at the default cadence
const MAX_HOST_MISSES = 6;     // 3h of misses at the default cadence

function pollEnabled(env = process.env) { return env.FLEET_HW_POLL === '1'; }

function createFleetHwPoller({ collect, resolveOrg, tickMs = TICK_MS, maxBackoffTicks = MAX_BACKOFF_TICKS, maxHostMisses = MAX_HOST_MISSES, logger, enabled = pollEnabled() } = {}) {
  if (typeof collect !== 'function') throw new Error('createFleetHwPoller requires collect');
  if (typeof resolveOrg !== 'function') throw new Error('createFleetHwPoller requires resolveOrg');
  const log = logger || ((m) => console.log(m));
  const totals = { ticks: 0, noop: 0, progress: 0, failed_ticks: 0, failures: 0, skipped_backoff: 0 };
  const state = { streak: 0, backoff: 0, last_tick_at: null, last_outcome: null, last_error: null };
  const misses = new Map(); // host -> consecutive misses
  const retired = new Set();
  let timer = null;
  let running = false;

  async function tick() {
    if (running) { log('[FleetHw] tick skipped: previous tick still running'); return { outcome: 'busy' }; }
    running = true;
    totals.ticks += 1;
    state.last_tick_at = new Date().toISOString();
    try {
      if (state.backoff > 0) {
        state.backoff -= 1;
        totals.skipped_backoff += 1;
        log(`[FleetHw] tick skipped: backing off after ${state.streak} failing tick(s), ${state.backoff} remaining`);
        return (state.last_outcome = 'backoff', { outcome: 'backoff' });
      }
      let orgId;
      try { orgId = await resolveOrg(); } catch (e) { orgId = undefined; state.last_error = `operator org lookup failed: ${e && e.message}`; }
      if (orgId === undefined) return fail(state.last_error || 'operator org could not be confirmed (auth did not answer)');
      if (!orgId) { totals.noop += 1; state.last_outcome = 'noop'; log('[FleetHw] tick noop: no fleet operator org configured'); return { outcome: 'noop', reason: 'no_operator_org' }; }

      let r;
      try { r = await collect(orgId, { exclude: [...retired] }); } catch (e) { r = { success: false, error: e && e.message ? e.message : String(e) }; }
      if (!r || r.success === false) return fail((r && r.error) || 'collection failed');

      for (const h of r.hosts || []) misses.delete(h.host);
      for (const u of r.unreachable || []) {
        const n = (misses.get(u.host) || 0) + 1;
        misses.set(u.host, n);
        if (n >= maxHostMisses && !retired.has(u.host)) {
          retired.add(u.host);
          log(`[FleetHw] host ${u.host} retired from polling after ${n} missed ticks (a manual refresh brings it back)`);
        }
      }
      totals.failures += r.failures || 0;
      const reported = (r.hosts || []).length;
      if (reported === 0 && (r.failures || 0) > 0) return fail(`no host reported, ${r.failures} failure(s)`);
      state.streak = 0; state.backoff = 0; state.last_error = null;
      if (reported === 0) { totals.noop += 1; state.last_outcome = 'noop'; log('[FleetHw] tick noop: no bare-metal hosts answered IPMI'); return { outcome: 'noop', ...r }; }
      totals.progress += 1;
      state.last_outcome = (r.failures || 0) > 0 ? 'partial' : 'progress';
      log(`[FleetHw] tick ${state.last_outcome}: ${reported} host(s) reported, ${r.failures || 0} failure(s), ${r.reads} read(s)`);
      return { outcome: state.last_outcome, ...r };
    } finally { running = false; }
  }

  function fail(msg) {
    totals.failures += 1;
    totals.failed_ticks += 1;
    state.streak += 1;
    state.backoff = Math.min(2 ** (state.streak - 1), maxBackoffTicks);
    state.last_outcome = 'failed';
    state.last_error = String(msg).slice(0, 240);
    log(`[FleetHw] tick FAILED (streak ${state.streak}, backing off ${state.backoff} tick(s)): ${state.last_error}`);
    return { outcome: 'failed', error: state.last_error };
  }

  /** A manual refresh brings retired hosts back into the automatic set. */
  function unretire(hosts) {
    for (const h of hosts || []) { retired.delete(h); misses.delete(h); }
  }

  function start() {
    if (!enabled) { log('[FleetHw] poller not armed (set FLEET_HW_POLL=1 to enable)'); return false; }
    if (timer) return true;
    timer = setInterval(() => { tick().catch((e) => log(`[FleetHw] tick crashed: ${e && e.message}`)); }, tickMs);
    if (timer.unref) timer.unref();
    log(`[FleetHw] poller armed (every ${Math.round(tickMs / 1000)}s, operator org only, no boot-time tick)`);
    return true;
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  function status() {
    return { enabled, armed: !!timer, interval_ms: tickMs, totals: { ...totals }, state: { ...state }, retired_hosts: [...retired].sort(), env_flag: 'FLEET_HW_POLL' };
  }

  return { start, stop, tick, status, unretire, totals };
}

module.exports = { createFleetHwPoller, pollEnabled, TICK_MS, MAX_BACKOFF_TICKS, MAX_HOST_MISSES };
