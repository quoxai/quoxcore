'use strict';
/**
 * COLLECTOR-RES P1e: the worker-side drain of the durable job queue (Phase 1, "durable job queue" deliverable).
 *
 * The store (lib/jobs/durableJobs.js, P1d) holds the rows. This is the loop body that claims them, runs the handler
 * registered for each kind, and completes or fails the row. It is deliberately a thin layer over two things that
 * already carry the house rules:
 *
 *   - the job runner (lib/jobs/jobRunner.js, P0b/P1a): job() returns runner.wrap(DRAIN_JOB_NAME, tick), so the drain
 *     is attributed in `quox collector jobs`, the api role gets the role no-op (nothing drains there), a tick that
 *     found no work is EMPTY and backs off to maxEmptyBackoffMs (a drain must pick new work up within a minute), and
 *     a store that throws on claim is a FAILURE of the drain (counted, backed off, retired after retireAfter). Each
 *     job runs inside runner.run('durable:<kind>', fn, { org, cls: 'durable' }) so per-kind attribution and failure
 *     counts show next to the timer jobs.
 *   - the row (P1d): a handler that throws or rejects fails the ROW (fenced, backoff, attempts, last_error, retired
 *     after the store's retireAfter). A handler whose lease lapsed and was taken by another claimant loses: complete()
 *     returns false, its result is discarded and counted as `lost`. The fence is owner + the claim token (the row's
 *     attempts value), so a restarted worker with the same name, or a later tick in this worker, is "another
 *     claimant" too. Per-job failures never fail the drain. leaseMs bounds a handler run (no renewal); job() runs one
 *     tick at a time and skips a tick while one is in flight (stats().skipped_in_flight).
 *
 * Known gap (VULCAN, P1e review, note 2): runner.run('durable:<kind>') attributes each job but is not gated, so after
 * retireAfter consecutive failures of one kind the runner's snapshot and log call durable:<kind> retired while the
 * drain keeps claiming rows of that kind (each row retires on its own after the store's retireAfter). Named in STATUS.
 *
 * tick() is exported UNGUARDED (tests and a future one-shot operator drain call it directly): it has none of job()'s
 * guards, no runner.wrap attribution or role gate and no in-flight skip, so never arm tick() on a timer; job() is the
 * only thing to arm (VULCAN, P1e nit 2, P1g).
 *
 * Only registered kinds are claimed (the store's kinds filter), so a worker image that does not know a kind yet
 * leaves the row for one that does. Timer-free: the wiring slice (server.js, worker role) chooses the interval.
 */

const DRAIN_JOB_NAME = 'durable_jobs.drain';

function describe(job) {
  return `${job.kind}#${job.id}${job.org_id ? ` org=${job.org_id}` : ''}`;
}

function errText(err) {
  return String((err && err.message) || err).slice(0, 300);
}

function createJobDrain({
  jobs,
  runner,
  owner,
  leaseMs = 60_000,
  maxPerTick = 10,
  maxEmptyBackoffMs = 60_000,
  log = (m) => console.warn(m),
  now = () => Date.now(),
} = {}) {
  if (!jobs || typeof jobs.claim !== 'function' || typeof jobs.complete !== 'function' || typeof jobs.fail !== 'function') {
    throw new TypeError('job drain: jobs must be the durable jobs store (claim, complete, fail)');
  }
  if (!runner || typeof runner.wrap !== 'function' || typeof runner.run !== 'function') {
    throw new TypeError('job drain: runner must be the job runner (wrap, run)');
  }
  if (typeof owner !== 'string' || !owner) throw new TypeError('job drain: owner is required (the worker identity on the lease)');

  const handlers = new Map(); // kind -> fn(job) -> any

  function register(kind, fn) {
    if (typeof kind !== 'string' || !kind.trim()) throw new TypeError('job drain: kind is required');
    if (typeof fn !== 'function') throw new TypeError(`job drain: handler for ${kind} must be a function`);
    if (handlers.has(kind)) throw new Error(`job drain: kind ${kind} is already registered`);
    handlers.set(kind, fn);
  }

  function kinds() { return [...handlers.keys()]; }

  async function runOne(job) {
    const fn = handlers.get(job.kind);
    let result;
    try {
      result = await runner.run(`durable:${job.kind}`, () => fn(job), { org: job.org_id, cls: 'durable' });
    } catch (err) {
      const after = jobs.fail(job.id, owner, err, job.attempts);
      if (!after) {
        log(`[Jobs] durable ${describe(job)} failed after its lease was lost (${errText(err)}); the row belongs to another worker now`);
        return 'lost';
      }
      if (after.state === 'retired') {
        log(`[Jobs] durable ${describe(job)} RETIRED after ${after.attempts} attempts (last: ${after.last_error}); it will not run again until an operator re-queues it`);
      } else {
        log(`[Jobs] durable ${describe(job)} failed on attempt ${after.attempts} (${after.last_error}); next try at ${new Date(after.run_after).toISOString()}`);
      }
      return 'failed';
    }
    if (!jobs.complete(job.id, owner, job.attempts)) {
      log(`[Jobs] durable ${describe(job)} finished but its lease lost; result discarded (another worker holds or finished the row)`);
      return 'lost';
    }
    void result;
    return 'completed';
  }

  // One pass: claim up to maxPerTick registered jobs, oldest first, and run them one at a time. A claim error
  // propagates (the drain failed), a job error stays on its row. `processed` counts every job this tick handled,
  // whatever its outcome, so the runner reads a tick that only failed rows as progress, not as an EMPTY tick.
  async function tick() {
    const out = { processed: 0, completed: 0, failed: 0, lost: 0 };
    const ks = kinds();
    if (!ks.length) return out;
    for (let i = 0; i < maxPerTick; i++) {
      const job = jobs.claim({ owner, leaseMs, kinds: ks });
      if (!job) break;
      out.processed++;
      out[await runOne(job)]++;
    }
    return out;
  }

  // The function to hand to setInterval in the worker role; the api role gets the runner's role no-op.
  // VULCAN (P1e review, fix 1a): one tick at a time. runner.wrap has no in-flight guard, so a timer could start tick B
  // while tick A was still inside a handler; B would re-claim A's lapsed row under the same owner and run it twice.
  // A tick that finds one in flight is skipped outright (no claim, no runner run) and counted here.
  let inFlight = false;
  let skippedInFlight = 0;
  function job() {
    const wrapped = runner.wrap(DRAIN_JOB_NAME, async () => {
      inFlight = true;
      try { return await tick(); } finally { inFlight = false; }
    }, { cls: 'background', maxEmptyBackoffMs });
    return () => {
      if (inFlight) { skippedInFlight++; return undefined; }
      return wrapped();
    };
  }

  function stats() { return { in_flight: inFlight, skipped_in_flight: skippedInFlight }; }

  return { register, kinds, tick, job, stats, runner, owner, leaseMs, maxPerTick };
}

module.exports = { createJobDrain, DRAIN_JOB_NAME };
