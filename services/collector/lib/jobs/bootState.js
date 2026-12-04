'use strict';
/**
 * COLLECTOR-RES P0c: the collector's boot state machine (GET /health/ready, `quox collector status`).
 *
 *   booting      the port is not open yet, or it is open but the loop has not been quiet for long enough
 *   catching_up  the serving gate was reached and boot catch-up jobs (jobRunner.catchup) are still pending or running
 *   serving      the serving gate was reached and the catch-up queue is drained
 *   degraded     the loop p99 over the last minute is above degradedP99Ms, or a boot catch-up job retired, or a check
 *                registered with addDegradedCheck(name, fn) returns a reason (COLLECTOR-RES P3b: the conversation
 *                summary drain's backlog rule). Checks must be in memory: /health/ready calls state().
 *
 * The serving GATE (what catch-up jobs wait for) is: the port is listening AND every lag sample's p99 stayed under
 * servingP99Ms for servingSustainMs, counted from the moment the port opened. It is sticky once reached; a later lag
 * excursion shows as degraded (and pauses catch-up) instead of sending the collector back to booting.
 *
 * Loop numbers: tick() takes one sample from the lag source every sampleMs (the default source is a
 * monitorEventLoopDelay histogram this module owns and resets per sample). A window's p99 is the WORST sample p99 in
 * the window, its max the worst sample max, its p50 the median of sample p50s. Never touches a database except the
 * two boot marks (listening_at, serving_at) written to the runtime store, whose failure never breaks the machine.
 */
const { monitorEventLoopDelay } = require('perf_hooks');

const WINDOWS = { '1m': 60000, '5m': 5 * 60000, '60m': 60 * 60000 };

function createLoopLagSource({ resolution = 20 } = {}) {
  let hist = null;
  try { hist = monitorEventLoopDelay({ resolution }); hist.enable(); } catch { hist = null; }
  const ms = (ns) => (Number.isFinite(ns) ? Math.round(ns / 1e6) : null);
  return {
    sample() {
      if (!hist) return { p50: null, p99: null, max: null };
      const out = { p50: ms(hist.percentile(50)), p99: ms(hist.percentile(99)), max: ms(hist.max) };
      hist.reset();
      return out;
    },
    stop() { if (hist) { try { hist.disable(); } catch { /* ignore */ } } },
  };
}

function createBootState({
  now = () => Date.now(),
  lagSource = null,
  jobs = null, // jobRunner: catchupStatus(), current()
  store = null, // runtimeStore: markBoot(bootId, { listening_at, serving_at })
  bootId = null,
  startedAt = now(),
  servingP99Ms = 200,
  servingSustainMs = 60000,
  degradedP99Ms = 1000,
  sampleMs = 5000,
  keepMs = WINDOWS['60m'],
  log = (m) => console.warn(m),
  onServing = null,
} = {}) {
  const lag = lagSource || createLoopLagSource();
  const samples = []; // { at, p50, p99, max }, oldest first
  const extraDegraded = new Map(); // name -> () => reason string | null (in memory only)
  let listeningAt = null;
  let servingAt = null;
  let caughtUpAt = null;
  let quietSince = null; // start of the current run of samples under servingP99Ms
  let lastSampleAt = null;

  const mark = (m) => {
    if (!store || typeof store.markBoot !== 'function') return;
    try { store.markBoot(bootId, { listening_at: null, serving_at: null, ...m }); } catch { /* never breaks the boot */ }
  };
  const catchup = () => {
    try { return (jobs && typeof jobs.catchupStatus === 'function' && jobs.catchupStatus()) || {}; } catch { return {}; }
  };

  function windowStats(ms, t = now()) {
    const inWin = samples.filter((s) => s.at > t - ms && s.p99 != null);
    if (!inWin.length) return { p50_ms: null, p99_ms: null, max_ms: null, samples: 0 };
    const p50s = inWin.map((s) => s.p50).filter((v) => v != null).sort((a, b) => a - b);
    return {
      p50_ms: p50s.length ? p50s[Math.floor((p50s.length - 1) / 2)] : null,
      p99_ms: Math.max(...inWin.map((s) => s.p99)),
      max_ms: Math.max(...inWin.map((s) => (s.max == null ? s.p99 : s.max))),
      samples: inWin.length,
    };
  }

  function loopDegraded(t = now()) {
    const w = windowStats(WINDOWS['1m'], t);
    return w.p99_ms != null && w.p99_ms > degradedP99Ms;
  }

  function retiredCatchup() {
    const r = catchup().retired;
    return Array.isArray(r) ? r : [];
  }

  // COLLECTOR-RES P3b: other degraded inputs. A check that throws counts as degraded (fail closed on the signal).
  function addDegradedCheck(name, fn) {
    if (typeof fn === 'function') extraDegraded.set(String(name), fn); else extraDegraded.delete(String(name));
  }

  // Every reason the state is degraded, in plain words, so `quox collector status` can print WHY (2026-11-27: the live
  // build said 'degraded' and the operator had to read /health/ready to learn it was loop lag).
  function degradedReasons(t = now()) {
    const out = [];
    const w = windowStats(WINDOWS['1m'], t);
    if (w.p99_ms != null && w.p99_ms > degradedP99Ms) out.push(`loop p99 ${Math.round(w.p99_ms)} ms over ${degradedP99Ms} ms in the last minute`);
    const retired = retiredCatchup();
    if (retired.length) out.push(`catch-up retired: ${retired.join(', ')}`);
    for (const [name, fn] of extraDegraded) {
      let r = null;
      try { r = fn(); } catch (err) { r = `${name} check failed: ${String((err && err.message) || err).slice(0, 120)}`; }
      if (r) out.push(typeof r === 'string' ? r : name);
    }
    return out;
  }

  function markListening() {
    if (listeningAt != null) return;
    listeningAt = now();
    mark({ listening_at: listeningAt });
  }

  function tick() {
    const t = now();
    let s;
    try { s = lag.sample() || {}; } catch { s = {}; }
    const sample = { at: t, p50: s.p50 ?? null, p99: s.p99 ?? null, max: s.max ?? null };
    samples.push(sample);
    while (samples.length && samples[0].at <= t - keepMs) samples.shift();
    if (sample.p99 != null && sample.p99 < servingP99Ms) {
      if (quietSince == null) quietSince = lastSampleAt != null ? lastSampleAt : t - sampleMs;
    } else {
      quietSince = null;
    }
    lastSampleAt = t;
    if (servingAt == null && listeningAt != null && quietSince != null && t - Math.max(quietSince, listeningAt) >= servingSustainMs) {
      servingAt = t;
      mark({ serving_at: servingAt });
      log(`[BootState] serving: port open ${listeningAt - startedAt} ms after start, loop quiet (p99 < ${servingP99Ms} ms) for ${Math.round(servingSustainMs / 1000)} s; time to serving ${servingAt - startedAt} ms`);
      if (typeof onServing === 'function') { try { onServing(); } catch { /* ignore */ } }
    }
    const c = catchup();
    if (servingAt != null && caughtUpAt == null && !(c.pending > 0) && !c.running) {
      caughtUpAt = t;
      log(`[BootState] boot catch-up drained ${caughtUpAt - startedAt} ms after start`);
    }
  }

  function state() {
    if (loopDegraded() || retiredCatchup().length > 0 || degradedReasons().length > 0) return 'degraded';
    if (servingAt == null) return 'booting';
    const c = catchup();
    return (c.pending > 0 || c.running) ? 'catching_up' : 'serving';
  }

  // The gate boot catch-up jobs wait for: serving reached and the loop not degraded right now.
  function catchupAllowed() {
    return servingAt != null && !loopDegraded();
  }

  function boot() {
    return {
      boot_id: bootId,
      started_at: startedAt,
      listening_at: listeningAt,
      serving_at: servingAt,
      caught_up_at: caughtUpAt,
      time_to_serving_ms: servingAt != null ? servingAt - startedAt : null,
      time_to_caught_up_ms: caughtUpAt != null ? caughtUpAt - startedAt : null,
    };
  }

  function snapshot() {
    const t = now();
    const windows = {};
    for (const [k, ms] of Object.entries(WINDOWS)) windows[k] = windowStats(ms, t);
    const c = catchup();
    return {
      state: state(),
      loop: { p50_ms: windows['1m'].p50_ms, p99_ms: windows['1m'].p99_ms, max_ms: windows['1m'].max_ms, sample_ms: sampleMs, windows },
      boot: boot(),
      catchup: { pending: c.pending || 0, running: c.running || null, retired: retiredCatchup() },
      degraded_reasons: degradedReasons(),
      thresholds: { serving_p99_ms: servingP99Ms, serving_sustain_ms: servingSustainMs, degraded_p99_ms: degradedP99Ms },
    };
  }

  // GET /health/ready is PUBLIC: the boot state and its timestamps only. No counts, org ids, job names or errors
  // (VULCAN, P0c review); those live behind the authenticated /api/v1/collector/runtime. 503 only when degraded or
  // not listening yet.
  function ready() {
    const st = state();
    const body = {
      state: st,
      boot: { started_at: startedAt, listening_at: listeningAt, serving_at: servingAt },
    };
    return { status: st === 'degraded' || listeningAt == null ? 503 : 200, body };
  }

  // loopDegraded: the loop-lag signal alone (COLLECTOR-RES P3 fix: the conv-summary backfill paces on it).
  return { tick, markListening, state, catchupAllowed, snapshot, ready, servingReached: () => servingAt != null, addDegradedCheck, degradedReasons,
    loopDegraded: () => loopDegraded() };
}

module.exports = { createBootState, createLoopLagSource, WINDOWS };
