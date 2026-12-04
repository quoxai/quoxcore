'use strict';
/**
 * COLLECTOR-RES Phase 3 slice 2: the conv-summary-drain job.
 *
 * Design: quoxon-work/collector-res/phase3-read-model.md sections 3 and 14 (VULCAN, binding). The envelopes
 * triggers (migration 084) only append to conversation_summary_delta; this job folds those deltas, in seq order,
 * into conversation_summary and conversation_intent_counts.
 *
 * The COUNTED RULE (section 3): a delta row counts iff
 *   rid > epoch(org)  OR  org state is ready (or stale: it was ready)  OR  (corr, ts, rid) <= the org's backfill cursor.
 * epoch(org) is the org's backfill row, else the '*' row. A delta for an org with no backfill row whose rid is at or
 * below the '*' epoch is a pre-epoch row that moved into a new org (an org_id UPDATE): it is NOT counted, and the
 * org gets a 'building' backfill row so the backfill job counts it from the table.
 *
 * Coordination with the backfill (lib/conversationSummary/backfill.js): every backfill chunk and every rebuild
 * folds all pending deltas inside its own transaction BEFORE it moves a cursor or an epoch. So every delta still in
 * the table was written after its org's cursor last moved, and evaluating the rule now equals evaluating it at
 * trigger time.
 *
 * Counted +1: insert-if-absent, count + 1, min/max merges of first_ts/first_id/last_ts, error_count and
 * last_error_ts for type 'error', intent count + 1. Not counted +1: nothing (the backfill merges that row).
 * -1 (counted): count - 1 (row deleted at 0), intent count - 1 (deleted at 0), error_count - 1.
 * -1 (any): when the row still exists and OLD touched a bound, first/last are recomputed with one seek on
 * idx_envelopes_org_corr_ts; an error at or past last_error_ts sets it NULL when no counted error is left, else
 * queues a conversation_summary_dirty row. COLLECTOR-RES P3d: the drain only queues it; the conv-summary-repair job
 * (lib/conversationSummary/repair.js) drains that table (MAX(ts) of the corr's error rows).
 *
 * Triad (house rule): a throw is a failure (the job runner counts it apart from { processed: 0 }); the runner backs
 * off (capped); after retireAfter consecutive failures drainStatus().retired is true and the collector reports
 * degraded. drainStatus() is IN MEMORY (bootState reads it from /health/ready, which must never touch a DB):
 * observe() refreshes it with one O(1) MIN/MAX(seq) read, called by the drain timer every tick.
 */

const { createPacedYield } = require('../bootYield.js');
const sqlm = require('./sql.js');

const T = { S: sqlm.SUMMARY_TABLE, I: sqlm.INTENT_COUNTS_TABLE, B: sqlm.BACKFILL_TABLE, D: sqlm.DIRTY_TABLE, Q: sqlm.DELTA_TABLE };

const DEGRADED_BACKLOG_AGE_MS = 30 * 60000;

function prepareFold(db) {
  return {
    deltas: db.prepare(`SELECT seq, org_id, corr, ts, type, intent, id, rid, sign FROM ${T.Q} ORDER BY seq LIMIT ?`),
    delUpTo: db.prepare(`DELETE FROM ${T.Q} WHERE seq <= ?`),
    states: db.prepare(`SELECT org_id, state, epoch_rowid, cur_corr, cur_ts, cur_rowid FROM ${T.B}`),
    addOrg: db.prepare(`INSERT OR IGNORE INTO ${T.B} (org_id, state, epoch_rowid, started_at, updated_at)
      VALUES (?, 'building', ?, datetime('now'), datetime('now'))`),
    sumInsert: db.prepare(`INSERT OR IGNORE INTO ${T.S}
      (org_id, corr, family, dash_excluded, legacy_hidden, first_ts, last_ts, count, first_id, error_count, last_error_ts)
      SELECT @org, c, ${sqlm.FAMILY_CASE('c')}, ${sqlm.DASH_EXCLUDED('c')}, ${sqlm.LEGACY_HIDDEN('c')}, @ts, @ts, 0, @id, 0, NULL
      FROM (SELECT @corr AS c)`),
    sumGet: db.prepare(`SELECT first_ts, last_ts, count, first_id, error_count, last_error_ts FROM ${T.S} WHERE org_id = ? AND corr = ?`),
    sumSet: db.prepare(`UPDATE ${T.S} SET first_ts = @first_ts, last_ts = @last_ts, count = @count, first_id = @first_id,
      error_count = @error_count, last_error_ts = @last_error_ts WHERE org_id = @org AND corr = @corr`),
    sumDel: db.prepare(`DELETE FROM ${T.S} WHERE org_id = ? AND corr = ?`),
    intentAdd: db.prepare(`INSERT INTO ${T.I} (org_id, corr, intent, type, n) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (org_id, corr, intent, type) DO UPDATE SET n = n + excluded.n`),
    intentGet: db.prepare(`SELECT n FROM ${T.I} WHERE org_id = ? AND corr = ? AND intent = ? AND type = ?`),
    intentDec: db.prepare(`UPDATE ${T.I} SET n = n - 1 WHERE org_id = ? AND corr = ? AND intent = ? AND type = ?`),
    intentDel: db.prepare(`DELETE FROM ${T.I} WHERE org_id = ? AND corr = ? AND intent = ? AND type = ? AND n <= 0`),
    firstSeek: db.prepare('SELECT ts, id FROM envelopes WHERE org_id = ? AND corr = ? ORDER BY ts, id LIMIT 1'),
    lastSeek: db.prepare('SELECT ts FROM envelopes WHERE org_id = ? AND corr = ? ORDER BY ts DESC LIMIT 1'),
    dirtyAdd: db.prepare(`INSERT OR REPLACE INTO ${T.D} (org_id, corr, reason, at) VALUES (?, ?, ?, datetime('now'))`),
    dirtyList: db.prepare(`SELECT org_id, corr FROM ${T.D} LIMIT ?`),
    dirtyDel: db.prepare(`DELETE FROM ${T.D} WHERE org_id = ? AND corr = ?`),
    lastErrorSeek: db.prepare("SELECT MAX(ts) AS ts FROM envelopes WHERE org_id = ? AND corr = ? AND type = 'error'"),
    errorSet: db.prepare(`UPDATE ${T.S} SET last_error_ts = ? WHERE org_id = ? AND corr = ?`),
    headTail: db.prepare(`SELECT MIN(seq) AS lo, MAX(seq) AS hi FROM ${T.Q}`),
  };
}

// (a, b, c) <= (x, y, z) with SQLite's ordering for the TEXT/INTEGER values these columns hold.
function keyLE(corr, ts, rid, st) {
  if (st.cur_corr == null) return false;
  if (corr !== st.cur_corr) return corr < st.cur_corr;
  if (ts !== st.cur_ts) return ts < st.cur_ts;
  return rid <= st.cur_rowid;
}

function isCounted(d, states, st, addOrg, ctx) {
  const own = states.get(d.org_id);
  if (own && (own.state === 'ready' || own.state === 'stale')) return true;
  const key = own ? d.org_id : '*';
  const epoch = own ? own.epoch_rowid : (states.get('*') || { epoch_rowid: 0 }).epoch_rowid;
  if (d.rid > epoch) {
    // Rowid reuse: the epoch guard lowered this epoch after the row was removed (the max row was deleted, then an
    // insert took its rowid). A removal whose rid sat at or below the epoch we last saw is then ambiguous (it was
    // counted only if the cursor had passed it). Count it and flag the org: the drain rebuilds it from the table.
    if (ctx && d.sign < 0) {
      const seen = ctx.seenEpoch.get(key);
      if (seen != null && seen > epoch && d.rid <= seen) ctx.flagged.add(d.org_id);
    }
    return true;
  }
  if (own) return keyLE(d.corr, d.ts, d.rid, own);
  // A pre-epoch row now under an org nobody discovered: the backfill must count it from the table.
  addOrg.run(d.org_id, epoch);
  states.set(d.org_id, { org_id: d.org_id, state: 'building', epoch_rowid: epoch, cur_corr: null, cur_ts: null, cur_rowid: null });
  return false;
}

function applyPlus(st, d) {
  st.sumInsert.run({ org: d.org_id, corr: d.corr, ts: d.ts, id: d.id });
  const s = st.sumGet.get(d.org_id, d.corr);
  s.count += 1;
  if (d.ts < s.first_ts || (d.ts === s.first_ts && (s.first_id == null || (d.id != null && d.id < s.first_id)))) {
    s.first_ts = d.ts; s.first_id = d.id;
  }
  if (d.ts > s.last_ts) s.last_ts = d.ts;
  if (d.type === 'error') {
    s.error_count += 1;
    if (s.last_error_ts == null || d.ts > s.last_error_ts) s.last_error_ts = d.ts;
  }
  st.sumSet.run({ org: d.org_id, corr: d.corr, ...s });
  st.intentAdd.run(d.org_id, d.corr, d.intent, d.type, 1);
}

function applyMinus(st, d, counted) {
  if (counted) {
    const n = st.intentGet.get(d.org_id, d.corr, d.intent, d.type);
    if (n) { st.intentDec.run(d.org_id, d.corr, d.intent, d.type); st.intentDel.run(d.org_id, d.corr, d.intent, d.type); }
  }
  const s = st.sumGet.get(d.org_id, d.corr);
  if (!s) return;
  if (counted) {
    s.count -= 1;
    if (d.type === 'error') s.error_count = Math.max(0, s.error_count - 1);
    if (s.count <= 0) { st.sumDel.run(d.org_id, d.corr); st.dirtyDel.run(d.org_id, d.corr); return; }
  }
  if (d.ts <= s.first_ts || d.id === s.first_id) {
    const f = st.firstSeek.get(d.org_id, d.corr);
    if (f) { s.first_ts = f.ts; s.first_id = f.id; }
  }
  if (d.ts >= s.last_ts) {
    const l = st.lastSeek.get(d.org_id, d.corr);
    if (l) s.last_ts = l.ts;
  }
  if (d.type === 'error' && s.last_error_ts != null && d.ts >= s.last_error_ts) {
    if (s.error_count === 0) s.last_error_ts = null;
    else st.dirtyAdd.run(d.org_id, d.corr, 'last_error_ts');
  }
  st.sumSet.run({ org: d.org_id, corr: d.corr, ...s });
}

/**
 * Fold up to `limit` deltas, oldest first. Call INSIDE a write transaction (the caller owns it).
 * Returns the number of delta rows folded (and deleted).
 */
function foldBatch(db, limit, stmts = prepareFold(db), ctx = null) {
  const rows = stmts.deltas.all(limit);
  const states = new Map(stmts.states.all().map((r) => [r.org_id, r]));
  for (const d of rows) {
    if (d.org_id == null || d.org_id === '' || d.corr == null || d.ts == null) continue; // the trigger never writes these
    const counted = isCounted(d, states, stmts, stmts.addOrg, ctx);
    if (d.sign > 0) { if (counted) applyPlus(stmts, d); } else applyMinus(stmts, d, counted);
  }
  if (rows.length) stmts.delUpTo.run(rows[rows.length - 1].seq);
  // Outbox empty: every removal written before any epoch change is folded, so the epochs seen are now current.
  if (ctx && rows.length < limit) for (const r of stmts.states.all()) ctx.seenEpoch.set(r.org_id, r.epoch_rowid);
  return rows.length;
}

// Reset one org for a rebuild. Call inside a write transaction AFTER folding every pending delta (a pending removal
// of a row above the new epoch would otherwise be counted against the rebuilt org).
function resetOrgInTx(db, orgId) {
  db.prepare(`DELETE FROM ${T.S} WHERE org_id = ?`).run(orgId);
  db.prepare(`DELETE FROM ${T.I} WHERE org_id = ?`).run(orgId);
  db.prepare(`DELETE FROM ${T.D} WHERE org_id = ?`).run(orgId);
  db.prepare(`INSERT INTO ${T.B} (org_id, state, epoch_rowid, started_at, updated_at)
      VALUES (@org, 'building', (SELECT COALESCE(MAX(rowid), 0) FROM envelopes), datetime('now'), datetime('now'))
      ON CONFLICT (org_id) DO UPDATE SET state = 'building', epoch_rowid = excluded.epoch_rowid, cur_corr = NULL,
        cur_ts = NULL, cur_rowid = NULL, rows_done = 0, generation = generation + 1, started_at = excluded.started_at,
        updated_at = excluded.updated_at, ready_at = NULL, last_error = NULL`).run({ org: orgId });
}

// Repair last_error_ts for dirty rows (bounded per call). Call inside a write transaction. COLLECTOR-RES P3d: called by
// the conv-summary-repair job (lib/conversationSummary/repair.js), never by the drain's tick.
function repairDirty(db, limit, stmts = prepareFold(db)) {
  const rows = stmts.dirtyList.all(limit);
  for (const r of rows) {
    const e = stmts.lastErrorSeek.get(r.org_id, r.corr);
    stmts.errorSet.run(e ? e.ts : null, r.org_id, r.corr);
    stmts.dirtyDel.run(r.org_id, r.corr);
  }
  return rows.length;
}

// Fold EVERYTHING pending, in bounded batches, inside the caller's transaction. Returns { folded, complete }.
function foldAllPending(db, { batch = 500, max = 5000 } = {}, stmts = prepareFold(db), ctx = null) {
  let folded = 0;
  for (;;) {
    const n = foldBatch(db, Math.min(batch, max - folded), stmts, ctx);
    folded += n;
    if (n === 0) return { folded, complete: true };
    if (folded >= max) return { folded, complete: stmts.headTail.get().lo == null };
  }
}

function createConvSummaryDrain({
  db,
  now = () => Date.now(),
  chunkTargetMs = 50,
  initialLimit = 200,
  minLimit = 20,
  maxLimit = 5000,
  maxBatchesPerTick = 20,
  retireAfter = 10,
  degradedAgeMs = DEGRADED_BACKLOG_AGE_MS,
  yieldFactory = () => createPacedYield({ ratio: 2 }),
  clock = () => Date.now(), // wall clock for chunk timing
  onStateChange = () => {},
  // COLLECTOR-RES 2026-12-01 (host I/O stall, collector unhealthy, this job named in 16 of 15 minutes' loop blocks): the
  // same two gates the backfill has. isPaused (server.js: read model mode === 'off') makes `quox collector read-model
  // set off` the governed pause of ALL read-model work; loopDegraded (bootState: 1-minute loop-lag p99 over the degraded
  // threshold) skips the tick while the loop is already behind, so a write stall is not made worse by small fold
  // commits every 5 s. A skipped tick is reported, never silent; the delta outbox keeps the work for the next tick.
  isPaused = () => false,
  loopDegraded = () => false,
} = {}) {
  const stmts = prepareFold(db);
  const ctx = { seenEpoch: new Map(stmts.states.all().map((r) => [r.org_id, r.epoch_rowid])), flagged: new Set() };
  let limit = initialLimit;
  let rebuilds = 0;
  const status = { backlog: 0, oldest_delta_age_ms: null, last_fold_at: null, consecutive_failures: 0, retired: false };
  let head = null; // { seq, seenAt }: when the current oldest delta was first observed

  function observe() {
    const r = stmts.headTail.get();
    const t = now();
    if (!r || r.lo == null) { head = null; status.backlog = 0; status.oldest_delta_age_ms = null; return status; }
    status.backlog = r.hi - r.lo + 1; // the drain deletes a prefix, so the pending seqs are contiguous
    if (!head || head.seq !== r.lo) head = { seq: r.lo, seenAt: t };
    status.oldest_delta_age_ms = t - head.seenAt;
    return status;
  }

  // COLLECTOR-RES P3d: the fold only. Dirty rows are the conv-summary-repair job's (lib/conversationSummary/repair.js).
  const batchTx = db.transaction((n) => foldBatch(db, n, stmts, ctx));

  // One job tick. A throw is a failure (the runner counts it); { processed: 0 } when idle.
  async function tick() {
    const flag = (fn) => { try { return !!fn(); } catch { return false; } };
    if (flag(isPaused)) { status.last_skip = 'paused'; status.skipped_ticks = (status.skipped_ticks || 0) + 1; return { processed: 0, skipped: 'paused' }; }
    if (flag(loopDegraded)) { status.last_skip = 'loop_degraded'; status.skipped_ticks = (status.skipped_ticks || 0) + 1; return { processed: 0, skipped: 'loop_degraded' }; }
    try {
      const pace = yieldFactory();
      let processed = 0;
      for (let i = 0; i < maxBatchesPerTick; i++) {
        const t0 = clock();
        const asked = limit;
        const folded = batchTx(asked);
        processed += folded;
        const took = clock() - t0;
        if (took > chunkTargetMs) limit = Math.max(minLimit, Math.floor(limit * chunkTargetMs / Math.max(1, took)));
        else if (took < chunkTargetMs / 2 && folded === asked) limit = Math.min(maxLimit, limit * 2);
        if (folded < asked) break; // the outbox is empty
        await pace();
      }
      if (ctx.flagged.size) processed += rebuildFlagged();
      status.consecutive_failures = 0;
      if (processed > 0) status.last_fold_at = now();
      observe();
      return { processed };
    } catch (err) {
      status.consecutive_failures += 1;
      if (status.consecutive_failures >= retireAfter) status.retired = true;
      throw err;
    }
  }

  // Fold everything pending with this drain's reuse detection. Call inside a write transaction (backfill chunks).
  function foldPending(opts = {}) { return foldAllPending(db, opts, stmts, ctx); }

  const rebuildTx = db.transaction((orgId) => {
    while (!foldAllPending(db, { max: 5000 }, stmts, ctx).complete) { /* fold to empty first */ }
    resetOrgInTx(db, orgId);
  });

  // Rebuild one org from the table (parity mismatch, or an ambiguous removal after rowid reuse).
  function rebuildOrg(orgId) {
    if (typeof orgId !== 'string' || orgId === '' || orgId === '*') throw new Error('rebuildOrg needs a real org id');
    rebuildTx(orgId);
    ctx.flagged.delete(orgId);
    rebuilds += 1;
    try { onStateChange(); } catch { /* the ready view refreshes on its next change */ }
    return orgId;
  }

  function rebuildFlagged() {
    let n = 0;
    for (const org of [...ctx.flagged]) { rebuildOrg(org); n += 1; }
    return n;
  }

  function drainStatus() {
    return { ...status, limit, rebuilds };
  }

  // The degraded rule (VULCAN): the oldest pending delta has waited longer than degradedAgeMs, or the drain retired.
  function degradedReason() {
    if (status.retired) return 'conv-summary-drain retired';
    if (status.oldest_delta_age_ms != null && status.oldest_delta_age_ms > degradedAgeMs) return 'conv-summary backlog older than 30 min';
    return null;
  }

  return { tick, observe, drainStatus, degradedReason, foldPending, rebuildOrg };
}

module.exports = {
  createConvSummaryDrain, foldBatch, foldAllPending, repairDirty, prepareFold, keyLE, resetOrgInTx, DEGRADED_BACKLOG_AGE_MS,
};

/**
 * The first-arming gate for the conversation summary jobs (drain and backfill): never boot-armed (finding E6).
 * Every timer tick inside the settle window (boot + settleMs, default 15 min) is a no-op.
 */
function decideConvSummaryRun({ bootMs, nowMs = Date.now(), settleMs = 15 * 60000 } = {}) {
  return Number.isFinite(bootMs) && nowMs - bootMs >= settleMs;
}

module.exports.decideConvSummaryRun = decideConvSummaryRun;
