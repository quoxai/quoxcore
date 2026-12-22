'use strict';
/**
 * COLLECTOR-RES P1d: the durable job queue (Phase 1, "durable job queue" deliverable).
 *
 * A `jobs` table in collector-runtime.db. The api role enqueues ad-hoc work (a backfill, a re-emit, a verify) instead
 * of running it on the request loop; the worker role claims and runs it. The table, not the process, is the source of
 * truth, so a worker crash, a restart or two workers overlapping during a deploy never runs a job twice or loses it:
 *
 *   - claim() is one conditional UPDATE inside an IMMEDIATE transaction: only one caller wins a row (changes === 1).
 *     A row is claimable while it is queued and due, or leased with a lapsed lease (its holder died).
 *   - complete(), fail() and release() are FENCED: only the current lease holder may move the row. A holder that lost
 *     its lease to a lapse gets false/null back and must not assume its work counted. The fence is the owner PLUS the
 *     per-claim token, the `attempts` value on the row claim() returned: a stale holder with the SAME owner string (a
 *     restarted worker of the same name, or an earlier tick inside one worker) fails the fence once the row was
 *     re-claimed (VULCAN, P1e review). A call without the token fences on the owner alone, which only holds across
 *     workers with distinct names; the drain always passes the token. leaseMs BOUNDS a handler run: there is no
 *     renewal, so a handler that outlives its lease hands the row to the next claimant and its own result is lost.
 *   - the triad (CLAUDE.md, Loop and Restart Hygiene) lives on the row: attempts count claims, an empty claim counts
 *     nothing, fail() backs the row off by min(base * 2^(attempts-1), max), and after retireAfter attempts the row is
 *     RETIRED (a terminal state that survives reboots) with its last error, so the same work is never re-attempted
 *     forever. release() hands the row back without counting the attempt (a graceful shutdown mid-job).
 *     The claim path retires too: a lapsed lease whose row already carries retireAfter attempts is the poison job
 *     (every holder died before it could call fail()), so claim() retires it with 'lease lapsed N times: holder died'
 *     instead of leasing it to the next worker that boots (VULCAN, P1d review).
 *   - singleton enqueue: while a queued or leased row of the same kind and org exists, enqueue returns that row and
 *     creates nothing (the "singleton jobs take a lease" rule of the plan).
 *
 * Scoping: org_id is the job's tenant (NULL for instance-wide work). status(orgId) and claim({ orgId }) see only that
 * org; status() with no org is the operator view. Nothing here is a route; a tenant never reaches this table directly
 * (VULCAN focus from the plan: the lease table cannot be poisoned by a tenant).
 *
 * This slice is the store. The next slice wires enqueue sites in server.js and the worker-role drain through the job
 * runner (collectorJobs.wrap, so the drain itself is attributed and retirable).
 */

const JOB_STATES = Object.freeze(['queued', 'leased', 'done', 'retired']);
const DEFAULT_LEASE_MS = 60_000;

function errText(err) {
  if (err == null) return null;
  const s = err instanceof Error ? (err.message || String(err)) : String(err);
  return s.slice(0, 500);
}

function parsePayload(text) {
  if (text == null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// The per-claim token is the attempts value claim() returned; null (or undefined) means "fence on the owner alone".
// Anything else is a caller bug, and a bug that would WIDEN the fence fails closed (VULCAN, P1e nit 1, P1g): the old
// form turned '2' or 1.5 into null and quietly fenced on the owner alone.
function tokenOf(token) {
  if (token == null) return null;
  if (Number.isInteger(token)) return token;
  throw new TypeError('durable job: token must be the integer claim() returned, or null');
}

function row(r) {
  return r ? { ...r, payload: parsePayload(r.payload) } : null;
}

/**
 * @param {import('better-sqlite3').Database} db an OPEN connection to collector-runtime.db (the runtime store's, or a
 *   peer process's own). Creates the table if missing.
 */
function createDurableJobs(db, { retireAfter = 10, baseBackoffMs = 5_000, maxBackoffMs = 300_000, maxDone = 2_000, now = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      org_id TEXT,
      payload TEXT,
      state TEXT NOT NULL DEFAULT 'queued',
      run_after INTEGER NOT NULL,
      lease_owner TEXT,
      lease_until INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS jobs_claim ON jobs (state, run_after, id);
    CREATE INDEX IF NOT EXISTS jobs_open_kind ON jobs (kind, org_id, state);
  `);

  const st = {
    insert: db.prepare('INSERT INTO jobs (kind, org_id, payload, state, run_after, attempts, created_at, updated_at) VALUES (@kind, @org_id, @payload, \'queued\', @run_after, 0, @now, @now)'),
    openSingleton: db.prepare('SELECT id FROM jobs WHERE kind = ? AND org_id IS ? AND state IN (\'queued\', \'leased\') ORDER BY id LIMIT 1'),
    get: db.prepare('SELECT * FROM jobs WHERE id = ?'),
    // The winner's UPDATE repeats the claimability test so two processes that both SELECTed the same row cannot both win.
    lease: db.prepare(`UPDATE jobs SET state = 'leased', lease_owner = @owner, lease_until = @until, attempts = attempts + 1, updated_at = @now
      WHERE id = @id AND ((state = 'queued' AND run_after <= @now) OR (state = 'leased' AND lease_until < @now))`),
    // The fence: current lease, this owner, and (when the caller passes one) this claim's token, the attempts value.
    complete: db.prepare('UPDATE jobs SET state = \'done\', lease_owner = NULL, lease_until = NULL, last_error = NULL, updated_at = @now, done_at = @now WHERE id = @id AND state = \'leased\' AND lease_owner = @owner AND (@token IS NULL OR attempts = @token)'),
    fail: db.prepare('UPDATE jobs SET state = @state, lease_owner = NULL, lease_until = NULL, last_error = @err, run_after = @run_after, updated_at = @now WHERE id = @id AND state = \'leased\' AND lease_owner = @owner AND (@token IS NULL OR attempts = @token)'),
    release: db.prepare('UPDATE jobs SET state = \'queued\', lease_owner = NULL, lease_until = NULL, attempts = MAX(attempts - 1, 0), updated_at = @now WHERE id = @id AND state = \'leased\' AND lease_owner = @owner AND (@token IS NULL OR attempts = @token)'),
    pruneDone: db.prepare('DELETE FROM jobs WHERE state = \'done\' AND id NOT IN (SELECT id FROM jobs WHERE state = \'done\' ORDER BY done_at DESC, id DESC LIMIT ?)'),
    countsAll: db.prepare('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state'),
    countsOrg: db.prepare('SELECT state, COUNT(*) AS n FROM jobs WHERE org_id IS ? GROUP BY state'),
    retiredAll: db.prepare('SELECT id, kind, org_id, attempts, last_error, updated_at FROM jobs WHERE state = \'retired\' ORDER BY updated_at DESC, id DESC LIMIT ?'),
    retiredOrg: db.prepare('SELECT id, kind, org_id, attempts, last_error, updated_at FROM jobs WHERE state = \'retired\' AND org_id IS ? ORDER BY updated_at DESC, id DESC LIMIT ?'),
    retireLapsed: db.prepare(`UPDATE jobs SET state = 'retired', lease_owner = NULL, lease_until = NULL, last_error = @err, updated_at = @now
      WHERE id = @id AND state = 'leased' AND lease_until < @now`),
  };

  // The candidate query depends on the optional filters (kinds, org); one prepared statement per shape, cached.
  const candidates = new Map();
  function candidate(t, kinds, orgId) {
    const ks = Array.isArray(kinds) && kinds.length ? kinds.map(String) : [];
    const key = `${ks.length}|${orgId !== undefined ? 1 : 0}`;
    let q = candidates.get(key);
    if (!q) {
      const where = ['((state = \'queued\' AND run_after <= ?) OR (state = \'leased\' AND lease_until < ?))'];
      if (ks.length) where.push(`kind IN (${ks.map(() => '?').join(', ')})`);
      if (orgId !== undefined) where.push('org_id IS ?');
      q = db.prepare(`SELECT id, state, attempts FROM jobs WHERE ${where.join(' AND ')} ORDER BY run_after, id LIMIT 1`);
      candidates.set(key, q);
    }
    const args = [t, t, ...ks];
    if (orgId !== undefined) args.push(orgId === null ? null : String(orgId));
    return q.get(...args);
  }

  const claimTx = db.transaction(({ owner, leaseMs, kinds, orgId, t }) => {
    // VULCAN (P1d review, fix 1): a lapsed lease on a row that already carries retireAfter attempts is the poison
    // job. Every holder died before it could call fail() (OOM, segfault, a watchdog restart), so the retirement in
    // fail() never ran, and leasing it again would crash the next worker too. Retire it here, durably, and move to
    // the next candidate. Each pass either returns or retires one row, so the loop ends.
    for (;;) {
      const c = candidate(t, kinds, orgId);
      if (!c) return null;
      if (c.state === 'leased' && c.attempts >= retireAfter) {
        const retired = st.retireLapsed.run({ id: c.id, err: `lease lapsed ${c.attempts} times: holder died`, now: t });
        if (retired.changes !== 1) return null;
        continue;
      }
      const r = st.lease.run({ id: c.id, owner, until: t + leaseMs, now: t });
      return r.changes === 1 ? row(st.get.get(c.id)) : null;
    }
  });

  const enqueueTx = db.transaction(({ kind, org, payload, run_after, singleton, t }) => {
    if (singleton) {
      const open = st.openSingleton.get(kind, org);
      if (open) return { id: open.id, created: false };
    }
    const info = st.insert.run({ kind, org_id: org, payload, run_after, now: t });
    return { id: Number(info.lastInsertRowid), created: true };
  });

  return {
    /** -> { id, created }. created is false when a singleton of this kind+org is already queued or leased. */
    enqueue({ kind, org_id = null, payload = null, run_after, singleton = false } = {}) {
      if (typeof kind !== 'string' || !kind.trim()) throw new TypeError('durable job: kind is required');
      const t = now();
      const org = org_id == null ? null : String(org_id);
      return enqueueTx.immediate({ kind, org, payload: payload == null ? null : JSON.stringify(payload), run_after: Number.isFinite(run_after) ? run_after : t, singleton, t });
    },

    /** -> the leased job (payload parsed) or null when nothing is claimable. An empty claim is not a failure. */
    claim({ owner, leaseMs = DEFAULT_LEASE_MS, kinds = null, orgId } = {}) {
      if (typeof owner !== 'string' || !owner) throw new TypeError('durable job: claim needs an owner');
      return claimTx.immediate({ owner, leaseMs, kinds, orgId, t: now() });
    },

    /** Fenced (owner + claim token). -> true when this holder still held the lease and the job is now done. */
    complete(id, owner, token = null) {
      const t = now();
      const r = st.complete.run({ id, owner, token: tokenOf(token), now: t });
      if (r.changes === 1) st.pruneDone.run(maxDone);
      return r.changes === 1;
    },

    /** Fenced (owner + claim token). -> { state: 'queued' | 'retired', attempts, run_after, last_error } or null when the lease was lost. */
    fail(id, owner, err, token = null) {
      const cur = st.get.get(id);
      const tk = tokenOf(token);
      if (!cur || cur.state !== 'leased' || cur.lease_owner !== owner || (tk !== null && cur.attempts !== tk)) return null;
      const t = now();
      const retire = cur.attempts >= retireAfter;
      const backoff = Math.min(baseBackoffMs * 2 ** Math.max(cur.attempts - 1, 0), maxBackoffMs);
      const r = st.fail.run({ id, owner, token: tk, state: retire ? 'retired' : 'queued', err: errText(err), run_after: retire ? cur.run_after : t + backoff, now: t });
      if (r.changes !== 1) return null;
      const after = st.get.get(id);
      return { state: after.state, attempts: after.attempts, run_after: after.run_after, last_error: after.last_error };
    },

    /** Fenced (owner + claim token). Hands a leased job back to the queue without counting the attempt (graceful shutdown mid-job). */
    release(id, owner, token = null) {
      return st.release.run({ id, owner, token: tokenOf(token), now: now() }).changes === 1;
    },

    /**
     * Operator view with no org (undefined); org view (counts and retired rows of that org only) with one. null is
     * the instance-wide rows (org_id IS NULL), the same meaning null has in claim({ orgId }).
     */
    status(orgId, { retiredLimit = 50 } = {}) {
      const counts = { queued: 0, leased: 0, done: 0, retired: 0 };
      const org = orgId === null ? null : String(orgId);
      const rows = orgId === undefined ? st.countsAll.all() : st.countsOrg.all(org);
      for (const r of rows) if (r.state in counts) counts[r.state] = r.n;
      const retired_jobs = orgId === undefined ? st.retiredAll.all(retiredLimit) : st.retiredOrg.all(org, retiredLimit);
      return { ...counts, retired_jobs };
    },

    get(id) { return row(st.get.get(id)); },
  };
}

module.exports = { createDurableJobs, JOB_STATES, DEFAULT_LEASE_MS };
