'use strict';
/**
 * COLLECTOR-RES Phase 3 slice 2: the conv-summary-backfill job (design section 5).
 *
 * Counts every envelope that existed before an org's epoch (rid <= epoch_rowid) into conversation_summary and
 * conversation_intent_counts, walking idx_envelopes_org_corr_ts (INDEXED BY) on a (corr, ts, rowid) cursor. Rows
 * above the epoch reached the summary through the delta outbox (lib/conversationSummary/drain.js) and are skipped.
 *
 *   discovery   SELECT MIN(org_id) FROM envelopes WHERE org_id > ? (a skip-scan; the '*' row's cur_corr holds the
 *               discovery cursor). A new org gets a 'building' row at the '*' epoch. When discovery passes the last
 *               org, '*' becomes ready: an org nobody discovered has only post-epoch rows.
 *   order       most recently active building org first (one MAX(ts) seek per org), sentinel orgs ('default',
 *               '__default__') last.
 *   chunk       READ up to `limit` rows past the cursor through readRows, OFF the write transaction (server.js: a
 *               read-only probe-lane worker, so a cold SELECT never holds the event loop; incident 2026-11-28).
 *               Then ONE write transaction: fold every pending delta first (so the drain's counted rule, evaluated
 *               later, equals the rule at trigger time); re-check the org row (state, generation, epoch, cursor)
 *               is unchanged since the read, else discard; run ONE indexed range COUNT of rid <= epoch rows over the
 *               key range the read covered (cursor, last] (to the end of the org for a short read) and discard when
 *               it differs from the rows read (a row deleted, moved or reused in between: the next tick re-reads);
 *               aggregate rid <= epoch, merge, advance the cursor and rows_done. Cursor and aggregates commit
 *               together, so a crash or a redeploy resumes exactly where it stopped. A short chunk marks the org ready.
 *               The write transaction never runs the chunk SELECT.
 *   pacing      chunk size adapts toward ~50 ms of main-thread write (minLimit 10 rows); createPacedYield between chunks;
 *               a tick starts no new chunk past tickBudgetMs (250 ms). Skipped ({ processed: 0, skipped }, so the
 *               runner backs off) while isPaused() ('paused': server.js, read model mode off), while loopDegraded()
 *               ('loop_degraded': the event loop's 1 min lag p99, bootState), or while host load1 per core is above
 *               loadThreshold ('host_load'); a pause or a degraded loop mid-tick ends the chunk loop.
 *               { processed: 0 } when done.
 *   stale       parity marks a mismatching org 'stale' (reads fall back at once); the next tick rebuilds it.
 *   rebuildOrg  (after a parity mismatch) one transaction: fold pending deltas, delete the org's summary, intent
 *               and dirty rows, epoch = MAX(rowid), cursor NULL, state building, generation + 1.
 *
 *   triggers    (COLLECTOR-RES P3d) while the delta triggers are off (lib/conversationSummary/triggers.js) the tick
 *               does nothing: { processed: 0, skipped: 'triggers_off' }.
 *   estimate    (COLLECTOR-RES P3d) rows_estimate is filled ONCE per org by ONE COUNT(*) over the org's envelopes,
 *               run through the injected probe (lib/sqliteProbeWorker.js runProbe, lane 'aee-backfill', long timeout)
 *               on the worker's read-only connection, never on this connection. At most one is in flight; a tick
 *               starts the next one and does not wait for it. A failed count is logged, not stored, and that org is
 *               asked again only after retryMs. No probe wired: no estimate (the column stays NULL).
 *
 * isReady(org) for the read switch comes from createReadyRegistry (an in-memory Set refreshed by these jobs).
 */

const { createPacedYield, hostLoadPerCore } = require('../bootYield.js');
const sqlm = require('./sql.js');
const { foldAllPending, prepareFold, resetOrgInTx } = require('./drain.js');

const T = { S: sqlm.SUMMARY_TABLE, I: sqlm.INTENT_COUNTS_TABLE, B: sqlm.BACKFILL_TABLE, D: sqlm.DIRTY_TABLE };
const SENTINEL_ORGS = new Set(['default', '__default__']);
// COLLECTOR-RES P3d: the one-off progress estimate, an index-only count on idx_envelopes_org (probe lane only).
const ESTIMATE_SQL = 'SELECT COUNT(*) AS n FROM envelopes WHERE org_id = ?';

// The chunk read. It runs OFF the write transaction (readRows; server.js: a read-only probe-lane worker), never inside it.
const CHUNK_FIRST_SQL = `SELECT rowid AS rid, corr, ts, id, type, intent FROM envelopes INDEXED BY idx_envelopes_org_corr_ts
      WHERE org_id = ? ORDER BY corr, ts, rowid LIMIT ?`;
const CHUNK_NEXT_SQL = `SELECT rowid AS rid, corr, ts, id, type, intent FROM envelopes INDEXED BY idx_envelopes_org_corr_ts
      WHERE org_id = ? AND (corr, ts, rowid) > (?, ?, ?) ORDER BY corr, ts, rowid LIMIT ?`;
const COUNT_HEAD = 'SELECT COUNT(*) AS n FROM envelopes INDEXED BY idx_envelopes_org_corr_ts';

function prepareBackfill(db) {
  return {
    star: db.prepare(`SELECT * FROM ${T.B} WHERE org_id = '*'`),
    org: db.prepare(`SELECT * FROM ${T.B} WHERE org_id = ?`),
    nextOrg: db.prepare('SELECT MIN(org_id) AS o FROM envelopes WHERE org_id > ?'),
    addOrg: db.prepare(`INSERT OR IGNORE INTO ${T.B} (org_id, state, epoch_rowid, started_at, updated_at)
      VALUES (?, 'building', ?, datetime('now'), datetime('now'))`),
    starCursor: db.prepare(`UPDATE ${T.B} SET cur_corr = ?, updated_at = datetime('now') WHERE org_id = '*'`),
    starReady: db.prepare(`UPDATE ${T.B} SET state = 'ready', ready_at = datetime('now'), updated_at = datetime('now') WHERE org_id = '*'`),
    building: db.prepare(`SELECT org_id FROM ${T.B} WHERE state = 'building' AND org_id <> '*'`),
    activity: db.prepare('SELECT MAX(ts) AS ts FROM envelopes WHERE org_id = ?'),
    // The same text as CHUNK_FIRST_SQL / CHUNK_NEXT_SQL, written out here because the plan test reads the `next:`
    // literal from this source; the off-thread test pins both copies equal.
    first: db.prepare(`SELECT rowid AS rid, corr, ts, id, type, intent FROM envelopes INDEXED BY idx_envelopes_org_corr_ts
      WHERE org_id = ? ORDER BY corr, ts, rowid LIMIT ?`),
    next: db.prepare(`SELECT rowid AS rid, corr, ts, id, type, intent FROM envelopes INDEXED BY idx_envelopes_org_corr_ts
      WHERE org_id = ? AND (corr, ts, rowid) > (?, ?, ?) ORDER BY corr, ts, rowid LIMIT ?`),
    // The race check (see chunk): rid <= epoch rows in the key range the read covered, on the covering index.
    countAll: db.prepare(`${COUNT_HEAD} WHERE org_id = ? AND rowid <= ?`),
    countUpTo: db.prepare(`${COUNT_HEAD} WHERE org_id = ? AND (corr, ts, rowid) <= (?, ?, ?) AND rowid <= ?`),
    countAfter: db.prepare(`${COUNT_HEAD} WHERE org_id = ? AND (corr, ts, rowid) > (?, ?, ?) AND rowid <= ?`),
    countBetween: db.prepare(`${COUNT_HEAD} WHERE org_id = ? AND (corr, ts, rowid) > (?, ?, ?) AND (corr, ts, rowid) <= (?, ?, ?)
      AND rowid <= ?`),
    advance: db.prepare(`UPDATE ${T.B} SET cur_corr = ?, cur_ts = ?, cur_rowid = ?, rows_done = rows_done + ?,
      updated_at = datetime('now') WHERE org_id = ?`),
    ready: db.prepare(`UPDATE ${T.B} SET state = 'ready', ready_at = datetime('now'), updated_at = datetime('now') WHERE org_id = ?`),
    stale: db.prepare(`UPDATE ${T.B} SET state = 'stale', last_error = ?, updated_at = datetime('now') WHERE org_id = ? AND state = 'ready'`),
    all: db.prepare(`SELECT org_id, state, generation, rows_done, rows_estimate, started_at, updated_at, ready_at, last_error FROM ${T.B} ORDER BY org_id`),
    anyBuilding: db.prepare(`SELECT org_id FROM ${T.B} WHERE state = 'building' LIMIT 1`),
    staleOne: db.prepare(`SELECT org_id FROM ${T.B} WHERE state = 'stale' AND org_id <> '*' LIMIT 1`),
    needEstimate: db.prepare(`SELECT org_id FROM ${T.B} WHERE rows_estimate IS NULL AND org_id <> '*' ORDER BY org_id`),
    setEstimate: db.prepare(`UPDATE ${T.B} SET rows_estimate = ? WHERE org_id = ? AND rows_estimate IS NULL`),
  };
}

function mergeAgg(fold, orgId, corr, a) {
  fold.sumInsert.run({ org: orgId, corr, ts: a.first_ts, id: a.first_id });
  const s = fold.sumGet.get(orgId, corr);
  s.count += a.count;
  if (a.first_ts < s.first_ts || (a.first_ts === s.first_ts && (s.first_id == null || (a.first_id != null && a.first_id < s.first_id)))) {
    s.first_ts = a.first_ts; s.first_id = a.first_id;
  }
  if (a.last_ts > s.last_ts) s.last_ts = a.last_ts;
  s.error_count += a.error_count;
  if (a.last_error_ts != null && (s.last_error_ts == null || a.last_error_ts > s.last_error_ts)) s.last_error_ts = a.last_error_ts;
  fold.sumSet.run({ org: orgId, corr, ...s });
  for (const [k, n] of a.intents) {
    const [intent, type] = JSON.parse(k);
    fold.intentAdd.run(orgId, corr, intent, type, n);
  }
}

function aggregate(rows, epoch) {
  const by = new Map();
  for (const r of rows) {
    if (r.rid > epoch) continue; // already counted through the delta outbox
    let a = by.get(r.corr);
    if (!a) { a = { count: 0, first_ts: r.ts, first_id: r.id, last_ts: r.ts, error_count: 0, last_error_ts: null, intents: new Map() }; by.set(r.corr, a); }
    a.count += 1;
    if (r.ts < a.first_ts || (r.ts === a.first_ts && r.id < a.first_id)) { a.first_ts = r.ts; a.first_id = r.id; }
    if (r.ts > a.last_ts) a.last_ts = r.ts;
    if (r.type === 'error') { a.error_count += 1; if (a.last_error_ts == null || r.ts > a.last_error_ts) a.last_error_ts = r.ts; }
    const k = JSON.stringify([r.intent, r.type]);
    a.intents.set(k, (a.intents.get(k) || 0) + 1);
  }
  return by;
}

function createConvSummaryBackfill({
  db,
  loadFn = hostLoadPerCore,
  loadThreshold = 1.0,
  chunkTargetMs = 50,
  initialLimit = 500,
  minLimit = 10,
  maxLimit = 5000,
  maxChunksPerTick = 10,
  tickBudgetMs = 250, // wall budget per tick, from the first chunk's write: no new chunk starts past it
  discoverPerTick = 200,
  foldCap = 5000,
  yieldFactory = () => createPacedYield({ ratio: 2 }),
  clock = () => Date.now(),
  onStateChange = () => {},
  drain = null, // the drain instance: its fold carries the rowid-reuse detection and its rebuild
  // async ({ orgId, cursor, n, sql, params }) -> rows: the chunk read, run OFF the write transaction. Default: the same
  // SQL synchronously on db. server.js passes a read-only probe-lane reader (lane 'aee-backfill').
  readRows = null,
  // Pacing by the event loop, not only the host: server.js passes bootState.loopDegraded (1 min loop-lag p99 over the
  // degraded threshold) and () => read model mode === 'off' (so `quox collector read-model set off` pauses the job).
  loopDegraded = () => false,
  isPaused = () => false,
  // COLLECTOR-RES P3d: { runProbe, dbPath, lane = 'aee-backfill', timeoutMs = 600000, retryMs = 10 min } or null.
  estimate = null,
  log = (m) => console.warn(m),
  // COLLECTOR-RES P3d: false while the delta triggers are not all present (break-glass off): every tick is a no-op,
  // since a rebuild or a chunk would miss the writes nobody is tracking. `on` resets every org, then work resumes.
  triggersOn = () => true,
} = {}) {
  const st = prepareBackfill(db);
  const fold = prepareFold(db);
  const foldPending = (max) => (drain ? drain.foldPending({ max }) : foldAllPending(db, { max }, fold));
  let limit = initialLimit;
  const activity = new Map(); // org -> MAX(ts) at first look (ordering only)
  const estimateFailedAt = new Map(); // org -> clock() of its last failed count
  let estimateInFlight = null; // the one pending count, or null

  // Start the next rows_estimate count, if any org lacks one; never awaited by tick().
  function kickEstimate() {
    if (!estimate || typeof estimate.runProbe !== 'function' || estimateInFlight) return;
    const retryMs = estimate.retryMs ?? 10 * 60000;
    const t = clock();
    const next = st.needEstimate.all().map((r) => r.org_id)
      .find((o) => !estimateFailedAt.has(o) || t - estimateFailedAt.get(o) > retryMs);
    if (next == null) return;
    let p;
    try {
      p = Promise.resolve(estimate.runProbe(estimate.dbPath, ESTIMATE_SQL, [next], {
        lane: estimate.lane || 'aee-backfill', timeoutMs: estimate.timeoutMs ?? 600000, mode: 'get',
      }));
    } catch (err) { p = Promise.reject(err); }
    estimateInFlight = p.then((row) => {
      const n = row && Number.isFinite(Number(row.n)) ? Number(row.n) : null;
      if (n == null) throw new Error('the count returned no number');
      st.setEstimate.run(n, next);
      estimateFailedAt.delete(next);
    }).catch((err) => {
      estimateFailedAt.set(next, clock());
      log(`[ConvSummary] rows_estimate for org ${next} failed: ${String((err && err.message) || err).slice(0, 200)}; retried after ${retryMs} ms`);
    }).finally(() => { estimateInFlight = null; });
  }

  const discover = db.transaction(() => {
    const star = st.star.get();
    if (!star || star.state === 'ready') return 0;
    let cursor = star.cur_corr ?? '';
    let found = 0;
    for (let i = 0; i < discoverPerTick; i++) {
      const next = st.nextOrg.get(cursor).o;
      if (next == null) { st.starReady.run(); break; }
      st.addOrg.run(next, star.epoch_rowid);
      cursor = next;
      found += 1;
    }
    st.starCursor.run(cursor);
    return found;
  });

  function pickOrg() {
    const orgs = st.building.all().map((r) => r.org_id);
    if (!orgs.length) return null;
    for (const o of orgs) if (!activity.has(o)) activity.set(o, st.activity.get(o).ts || '');
    orgs.sort((a, b) => {
      const sa = SENTINEL_ORGS.has(a) ? 1 : 0;
      const sb = SENTINEL_ORGS.has(b) ? 1 : 0;
      if (sa !== sb) return sa - sb;
      const ta = activity.get(a); const tb = activity.get(b);
      if (ta !== tb) return ta < tb ? 1 : -1;
      return a < b ? -1 : 1;
    });
    return orgs[0];
  }

  // The default reader: the same statements, synchronously on db (tests; server.js injects the probe-lane reader).
  const defaultReadRows = ({ sql, params }) => (sql === CHUNK_FIRST_SQL ? st.first : st.next).all(...params);
  const read = readRows || defaultReadRows;

  const sameRow = (a, b) => a.state === b.state && a.generation === b.generation && a.epoch_rowid === b.epoch_rowid
    && a.cur_corr === b.cur_corr && a.cur_ts === b.cur_ts && a.cur_rowid === b.cur_rowid;

  // rid <= epoch rows now in the key range the read covered: past the cursor (or from the start), up to the last row
  // read, or to the end of the org when the read came back short (it saw every row past the cursor).
  function countCovered(orgId, row, rows, n) {
    const e = row.epoch_rowid;
    const short = rows.length < n;
    const last = rows[rows.length - 1];
    if (row.cur_corr == null) {
      return (short ? st.countAll.get(orgId, e) : st.countUpTo.get(orgId, last.corr, last.ts, last.rid, e)).n;
    }
    const c = [row.cur_corr, row.cur_ts, row.cur_rowid];
    return (short ? st.countAfter.get(orgId, ...c, e) : st.countBetween.get(orgId, ...c, last.corr, last.ts, last.rid, e)).n;
  }

  // The write half of one chunk, given the rows read off the transaction from `seen` (the org row at read time).
  // -> { scanned, folded, ready, blocked, discarded }
  const write = db.transaction((orgId, n, seen, rows) => {
    const f = foldPending(foldCap);
    if (!f.complete) return { scanned: 0, folded: f.folded, ready: false, blocked: true, discarded: null };
    const row = st.org.get(orgId);
    if (!row || row.state !== 'building') return { scanned: 0, folded: f.folded, ready: false, blocked: false, discarded: null };
    // Another chunk, a rebuild or the epoch guard moved the org between the read and this write: the rows are stale.
    if (!sameRow(row, seen)) return { scanned: 0, folded: f.folded, ready: false, blocked: false, discarded: 'moved' };
    // A row deleted, moved out of (or into) the org, or reused between the read and this write changes the count of
    // pre-epoch rows in the range the read covered: discard, the next tick re-reads.
    const want = rows.reduce((k, r) => k + (r.rid <= row.epoch_rowid ? 1 : 0), 0);
    if (countCovered(orgId, row, rows, n) !== want) return { scanned: 0, folded: f.folded, ready: false, blocked: false, discarded: 'changed' };
    for (const [corr, a] of aggregate(rows, row.epoch_rowid)) mergeAgg(fold, orgId, corr, a);
    if (rows.length) {
      const last = rows[rows.length - 1];
      st.advance.run(last.corr, last.ts, last.rid, rows.length, orgId);
    }
    const ready = rows.length < n;
    if (ready) st.ready.run(orgId);
    return { scanned: rows.length, folded: f.folded, ready, blocked: false, discarded: null };
  });

  // One chunk for one org: read off the transaction, then the short write transaction.
  async function chunk(orgId, n) {
    const seen = st.org.get(orgId);
    if (!seen || seen.state !== 'building') return { scanned: 0, folded: 0, ready: false, blocked: false, discarded: null, t0: null, t1: null };
    const cursor = seen.cur_corr == null ? null : { corr: seen.cur_corr, ts: seen.cur_ts, rowid: seen.cur_rowid };
    const sql = cursor ? CHUNK_NEXT_SQL : CHUNK_FIRST_SQL;
    const params = cursor ? [orgId, cursor.corr, cursor.ts, cursor.rowid, n] : [orgId, n];
    const rows = await read({ orgId, cursor, n, sql, params });
    const t0 = clock();
    const r = write(orgId, n, seen, Array.isArray(rows) ? rows : []);
    return { ...r, t0, t1: clock() };
  }

  const flag = (fn) => { try { return !!fn(); } catch { return false; } };

  async function tick() {
    if (flag(isPaused)) return { processed: 0, skipped: 'paused' };
    if (flag(loopDegraded)) return { processed: 0, skipped: 'loop_degraded' };
    let on = true;
    try { on = triggersOn() !== false; } catch { on = false; }
    if (!on) return { processed: 0, skipped: 'triggers_off' };
    let load = 0;
    try { load = loadFn(); } catch { load = 0; }
    if (load > loadThreshold) return { processed: 0, skipped: 'host_load' };
    // A stale org (parity mismatch) is rebuilt first; the state is durable, so a restart cannot lose the request.
    const stale = st.staleOne.get();
    if (stale) rebuildOrg(stale.org_id);
    const discovered = discover() + (stale ? 1 : 0);
    if (discovered) onStateChange();
    const pace = yieldFactory();
    let processed = discovered;
    let discarded = 0;
    let tickStart = null;
    for (let i = 0; i < maxChunksPerTick; i++) {
      if (i > 0 && (flag(isPaused) || flag(loopDegraded))) break; // the loop degraded (or a pause) mid-tick
      const orgId = pickOrg();
      if (!orgId) break;
      const asked = limit;
      const r = await chunk(orgId, asked);
      const took = r.t0 == null ? 0 : r.t1 - r.t0; // the main-thread write transaction (the read ran off the loop)
      if (tickStart == null && r.t0 != null) tickStart = r.t0;
      const overBudget = tickStart != null && r.t1 != null && r.t1 - tickStart >= tickBudgetMs;
      processed += r.scanned + r.folded;
      if (r.blocked) break; // the drain owns a large outbox; resume next tick
      if (r.discarded) {
        discarded += 1;
        if (r.discarded === 'changed' || overBudget) break; // the table moved under the read; the next tick re-reads
        await pace();
        continue;
      }
      if (took > chunkTargetMs) limit = Math.max(minLimit, Math.floor(limit * chunkTargetMs / Math.max(1, took)));
      else if (took < chunkTargetMs / 2 && r.scanned === asked) limit = Math.min(maxLimit, limit * 2);
      if (r.ready) { activity.delete(orgId); onStateChange(); }
      if (overBudget) break; // the tick's wall budget is spent; the runner calls again
      await pace();
    }
    kickEstimate();
    // '*' may become ready only through discovery; report it when it did.
    return discarded ? { processed, discarded } : { processed };
  }

  const rebuildTx = db.transaction((orgId) => {
    while (!foldPending(foldCap).complete) { /* fold to empty first */ }
    resetOrgInTx(db, orgId);
  });

  function rebuildOrg(orgId) {
    if (typeof orgId !== 'string' || orgId === '' || orgId === '*') throw new Error('rebuildOrg needs a real org id');
    if (drain) drain.rebuildOrg(orgId); else rebuildTx(orgId);
    activity.delete(orgId);
    onStateChange();
    return st.org.get(orgId);
  }

  function markStale(orgId, reason = 'parity mismatch') {
    if (typeof orgId !== 'string' || orgId === '' || orgId === '*') return false;
    const ok = st.stale.run(String(reason).slice(0, 300), orgId).changes > 0;
    if (ok) onStateChange();
    return ok;
  }

  return {
    tick,
    rebuildOrg,
    markStale,
    orgStates: () => st.all.all(),
    orgState: (orgId) => (typeof orgId === 'string' && orgId !== '' ? (st.all.all().find((r) => r.org_id === orgId) || null) : null),
    anyBuilding: () => !!st.anyBuilding.get(),
    // The pending rows_estimate count (resolves when it is stored or has failed), or null when none is in flight.
    estimating: () => estimateInFlight,
    _limit: () => limit,
  };
}

/**
 * The read switch's readiness view: an in-memory Set loaded from conversation_summary_backfill and refreshed by the
 * jobs (onStateChange) and parity. An org with no row is ready iff '*' is ready.
 */
function createReadyRegistry(db) {
  const q = db.prepare(`SELECT org_id, state FROM ${T.B}`);
  let ready = new Set();
  let known = new Set();
  let starReady = false;
  function refresh() {
    const rows = q.all();
    ready = new Set(rows.filter((r) => r.state === 'ready' && r.org_id !== '*').map((r) => r.org_id));
    known = new Set(rows.map((r) => r.org_id));
    starReady = rows.some((r) => r.org_id === '*' && r.state === 'ready');
    return { ready: ready.size, known: known.size, star_ready: starReady };
  }
  function isReady(orgId) {
    if (typeof orgId !== 'string' || orgId === '' || orgId === '*') return false;
    if (known.has(orgId)) return ready.has(orgId);
    return starReady;
  }
  refresh();
  return { refresh, isReady };
}

module.exports = { createConvSummaryBackfill, createReadyRegistry, SENTINEL_ORGS, CHUNK_FIRST_SQL, CHUNK_NEXT_SQL, ESTIMATE_SQL };
