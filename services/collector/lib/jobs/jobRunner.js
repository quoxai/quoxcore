'use strict';
/**
 * COLLECTOR-RES P0b: one runner every background job goes through.
 *
 * Why: LoopWatchdog could only name requests. Every block caused by a timer logged "no request started during the
 * block (likely a timer/background job)", so the worst boot block on 2026-11-24 (116 s) stayed unattributed. A job
 * wrapped here is visible: the watchdog asks which jobs overlapped a block, `quox collector jobs` lists runs, and the
 * house scheduler triad is enforced in one place:
 *   - failure accounting: a throw is a FAILURE, counted apart from an empty run (result { processed: 0 });
 *   - backoff: failures and zero-progress runs push next_allowed_at out (capped), so a broken dependency is not
 *     hammered every tick;
 *   - retirement: after retireAfter consecutive failures the job is retired until the next boot and says so.
 *
 * wrap(name, fn, { org, cls }) returns a function to hand to setInterval/setTimeout: it never throws, and skips while
 * retired or backing off. run(name, fn) attributes the heavy call inside an existing callback and is transparent
 * (returns/rethrows what fn does, no gating). Neither creates timers. Async jobs are tracked until they settle.
 *
 * COLLECTOR-RES P0c: catchup(name, fn, { org, attempts }) queues a boot catch-up job. Nothing in the queue starts
 * until the gate set by setCatchupGate() (lib/jobs/bootState.js catchupAllowed: serving reached, loop not degraded)
 * says so; one runs at a time with catchupGapMs between them; each run is attributed and recorded (cls 'catchup').
 * A failure is retried up to `attempts` (default 1: a one-shot boot job is not replayed), then the job is retired,
 * its promise rejects and catchupStatus().retired names it (bootState reports degraded). The pump is the runner's
 * only timer: one pending setTimeout at most, unref'd. A run(name) made by the catch-up job whose turn it is, with
 * the same name, is the same run (not counted twice).
 *
 * COLLECTOR-RES P1a: role (lib/jobs/collectorRole.js). In role 'api' the runner arms nothing: wrap() returns a no-op
 * that counts the skip and logs once per job, catchup() resolves { skipped: 'role' } without running or arming the
 * pump; run() stays transparent because it attributes inline request work. 'all' (default) and 'worker' run as before.
 */

function createJobRunner({
  now = () => Date.now(),
  log = (m) => console.warn(m),
  record = null, // (run) => void, persists one finished run (lib/jobs/runtimeStore.js)
  baseBackoffMs = 30000,
  maxBackoffMs = 30 * 60000,
  retireAfter = 10,
  maxHistory = 200,
  setTimeoutFn = setTimeout,
  catchupGapMs = 2000,
  catchupPollMs = 5000,
  role = 'all',
} = {}) {
  const { COLLECTOR_ROLES, armsBackgroundJobs } = require('./collectorRole.js');
  if (!COLLECTOR_ROLES.includes(role)) throw new Error(`job runner role must be one of ${COLLECTOR_ROLES.join(', ')} (got "${role}")`);
  const armsJobs = armsBackgroundJobs(role);
  let roleSkipped = 0;
  const roleLogged = new Set();
  const jobs = new Map(); // name -> state
  const running = new Map(); // runId -> { name, org, startedAt }
  const history = []; // finished runs, newest last
  let runSeq = 0;

  function stateOf(name, cls, org) {
    let s = jobs.get(name);
    if (!s) {
      s = { name, cls, org, runs: 0, failures: 0, empty_runs: 0, skipped: 0, consecutive_failures: 0,
        zero_streak: 0, last_outcome: null, last_ms: null, last_error: null, last_started_at: null,
        next_allowed_at: 0, retired: false };
      jobs.set(name, s);
    }
    return s;
  }

  function finish(s, id, startedAt, outcome, err) {
    const org = running.get(id)?.org ?? s.org;
    running.delete(id);
    const t = now();
    const ms = t - startedAt;
    s.last_ms = ms;
    s.last_outcome = outcome;
    if (outcome === 'failed') {
      s.failures++;
      s.consecutive_failures++;
      s.zero_streak = 0;
      s.last_error = String((err && err.message) || err).slice(0, 300);
      s.next_allowed_at = t + Math.min(baseBackoffMs * 2 ** (s.consecutive_failures - 1), maxBackoffMs);
      if (s.consecutive_failures >= retireAfter && !s.retired) {
        s.retired = true;
        log(`[Jobs] ${s.name} retired after ${s.consecutive_failures} consecutive failures (last: ${s.last_error}); it will not run again until the next boot`);
      }
    } else if (outcome === 'empty') {
      s.empty_runs++;
      s.consecutive_failures = 0;
      s.zero_streak++;
      s.next_allowed_at = t + Math.min(baseBackoffMs * 2 ** (s.zero_streak - 1), s.maxEmptyBackoffMs ?? maxBackoffMs);
    } else {
      s.consecutive_failures = 0;
      s.zero_streak = 0;
      s.next_allowed_at = 0;
    }
    const run = { name: s.name, org, cls: s.cls, started_at: startedAt, ended_at: t, ms, outcome,
      error: outcome === 'failed' ? s.last_error : null };
    history.push(run);
    if (history.length > maxHistory) history.splice(0, history.length - maxHistory);
    if (record) { try { record(run); } catch { /* the runtime store must never break a job */ } }
  }

  function execute(s, fn, thisArg, args, rethrow, org = s.org) {
    const t = now();
    const id = ++runSeq;
    s.runs++;
    s.last_started_at = t;
    running.set(id, { name: s.name, org, startedAt: t });
    const failed = (err) => { finish(s, id, t, 'failed', err); log(`[Jobs] ${s.name} failed: ${s.last_error}`); };
    let out;
    try {
      out = fn.apply(thisArg, args);
    } catch (err) {
      failed(err);
      if (rethrow) throw err;
      return undefined;
    }
    const settle = (v) => finish(s, id, t, v && typeof v === 'object' && v.processed === 0 ? 'empty' : 'ok');
    if (out && typeof out.then === 'function') {
      return out.then(
        (v) => { settle(v); return v; },
        (err) => { failed(err); if (rethrow) throw err; return undefined; },
      );
    }
    settle(out);
    return out;
  }

  // A timer callback: skipped while retired or backing off; never throws.
  // COLLECTOR-RES P3b: maxEmptyBackoffMs caps the zero-progress backoff for this job only (a drain that must pick up
  // new work within a minute); failures keep the runner's cap.
  function wrap(name, fn, { org = null, cls = 'background', maxEmptyBackoffMs = null } = {}) {
    const s = stateOf(name, cls, org);
    if (maxEmptyBackoffMs != null) s.maxEmptyBackoffMs = maxEmptyBackoffMs;
    if (!armsJobs) {
      return function roleSkip() {
        s.skipped++;
        roleSkipped++;
        if (!roleLogged.has(name)) {
          roleLogged.add(name);
          log(`[Jobs] role ${role}: background job ${name} not run here (the worker role owns background jobs)`);
        }
        return undefined;
      };
    }
    return function runJob(...args) {
      if (s.retired || now() < s.next_allowed_at) { s.skipped++; return undefined; }
      return execute(s, fn, this, args, false);
    };
  }

  // The heavy call INSIDE an existing timer callback (the timer line and its own error handling stay as they are):
  // runs now, is attributed and accounted, and returns or rethrows exactly what fn does. No gating.
  function run(name, fn, { org = null, cls = 'background' } = {}) {
    if (catchupTurn && catchupTurn.name === name) return fn(); // already attributed by the catch-up turn
    return execute(stateOf(name, cls, null), fn, undefined, [], true, org);
  }

  // ---- boot catch-up class (COLLECTOR-RES P0c) ----
  const catchupQueue = []; // { name, fn, org, attempts, tries, resolve, reject }
  const catchupRetired = [];
  let catchupTurn = null; // the item whose run is in progress
  let catchupGate = () => false;
  let catchupTimer = null;
  let catchupDone = 0;

  function setCatchupGate(fn) { catchupGate = typeof fn === 'function' ? fn : () => false; }

  function scheduleCatchup(ms) {
    if (catchupTimer) return;
    catchupTimer = setTimeoutFn(() => { catchupTimer = null; pumpCatchup(); }, ms);
    if (catchupTimer && typeof catchupTimer.unref === 'function') catchupTimer.unref();
  }

  function pumpCatchup() {
    if (catchupTurn || !catchupQueue.length) return;
    let open = false;
    try { open = !!catchupGate(); } catch { open = false; }
    if (!open) { scheduleCatchup(catchupPollMs); return; }
    const item = catchupQueue.shift();
    catchupTurn = item;
    item.tries++;
    let p;
    try {
      p = Promise.resolve(execute(stateOf(item.name, 'catchup', null), item.fn, undefined, [], true, item.org));
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      (v) => { catchupDone++; item.resolve(v); },
      (err) => {
        if (item.tries < item.attempts) { catchupQueue.unshift(item); return; }
        const s = stateOf(item.name, 'catchup', null);
        s.retired = true;
        catchupRetired.push(item.name);
        log(`[Jobs] catch-up job ${item.name} retired after ${item.tries} attempt(s) (last: ${s.last_error}); it will not run again until the next boot`);
        item.reject(err);
      },
    ).then(() => {
      catchupTurn = null;
      if (catchupQueue.length) scheduleCatchup(catchupGapMs);
    });
  }

  function catchup(name, fn, { org = null, attempts = 1 } = {}) {
    if (!armsJobs) {
      const s = stateOf(name, 'catchup', org);
      s.skipped++;
      roleSkipped++;
      if (!roleLogged.has(name)) {
        roleLogged.add(name);
        log(`[Jobs] role ${role}: catch-up job ${name} not run here (the worker role owns background jobs)`);
      }
      return Promise.resolve({ skipped: 'role' });
    }
    return new Promise((resolve, reject) => {
      catchupQueue.push({ name, fn, org, attempts: Math.max(1, attempts | 0), tries: 0, resolve, reject });
      pumpCatchup();
    });
  }

  function catchupStatus() {
    return {
      pending: catchupQueue.length,
      running: catchupTurn ? catchupTurn.name : null,
      done: catchupDone,
      retired: [...catchupRetired],
      queue: catchupQueue.map((i) => i.name),
    };
  }

  // Jobs whose run overlapped [blockStart, blockEnd]: still running, or finished after the block began.
  function jobsDuring(blockStart, blockEnd = now()) {
    const names = new Set();
    const label = (name, org) => (org ? `${name} org=${org}` : name);
    for (const r of running.values()) if (r.startedAt <= blockEnd) names.add(label(r.name, r.org));
    for (let i = history.length - 1; i >= 0; i--) {
      const r = history[i];
      if (r.ended_at < blockStart) break;
      if (r.started_at <= blockEnd) names.add(label(r.name, r.org));
    }
    return [...names];
  }

  function current() {
    let newest = null;
    for (const r of running.values()) if (!newest || r.startedAt > newest.startedAt) newest = r;
    return newest ? { name: newest.name, org: newest.org, started_at: newest.startedAt, age_ms: now() - newest.startedAt } : null;
  }

  function snapshot() {
    return {
      role,
      role_skipped: roleSkipped,
      running: [...running.values()].map((r) => ({ name: r.name, org: r.org, started_at: r.startedAt, age_ms: now() - r.startedAt })),
      jobs: [...jobs.values()].map((s) => ({ ...s, running: [...running.values()].some((r) => r.name === s.name) })),
      recent_runs: history.slice(-50).reverse(),
      catchup: catchupStatus(),
    };
  }

  return { wrap, run, jobsDuring, current, snapshot, catchup, setCatchupGate, pumpCatchup, catchupStatus };
}

module.exports = { createJobRunner };
