'use strict';
/**
 * QUOXTRUST D3 (2026-09-29) — witnessed-source-EXEMPT AEE retention GC.
 *
 * The bug: runRetentionGc deleted envelopes purely by per-intent TTL
 * (`DELETE FROM envelopes WHERE intent=? AND ts<cutoff`) with NO check for
 * whether the envelope had been WITNESSED into the append-only WARD chain. With
 * TTLs as short as 1 day (heartbeats) / 3 days (ops-sync) / 7 days (aocl.layer),
 * witnessed source envelopes were deleted within days while their WARD receipts
 * lived forever — leaving ~27K within-retention WARD entries whose source the
 * evidence reconciler could no longer read. retentionPolicy.js's own doc said
 * witnessed envelopes "should be skipped by the caller regardless — retention is
 * a floor, not a ceiling." The caller never implemented it. This does.
 *
 * A witness is a promise the source can be reproduced. So: delete an expired
 * envelope ONLY IF it is not present in ward_entries (matched on the same
 * source_kind the witness fork uses: aocl.* → 'AOCL', else 'AEE' — index-seek
 * via idx_ward_entries_source(source_kind, source_id)).
 *
 * FAIL-SAFE: this must be called only with `wardAttached === true` (the ward.db
 * ATTACHed to the aee connection as `warddb`). If ward cannot be attached the
 * caller MUST NOT fall back to an unguarded delete — over-retain rather than
 * delete witnessed evidence blind.
 *
 * `resolveRetention` is injected (retentionPolicy.js) to keep this unit-testable
 * without the ESM policy module.
 */

const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

const DEFAULTS = {
  batchSize: 200,          // MAX rows scanned per batch (actual size adapts to measured cost)
  minBatch: 8,             // floor for the adaptive batch size
  sliceMs: 50,             // max synchronous time before yielding to the event loop
  maxRows: 200000,         // max rows deleted per run (resume next run)
  maxWallMs: 10 * 60 * 1000,
  // VULCAN review: envelope ts is sender-supplied, so a row can land late BELOW
  // a cursor. Cursors restart from the beginning once they are this old, so such
  // rows are deleted within one reset period (bounded, never unbounded growth).
  cursorResetMs: 7 * 24 * 60 * 60 * 1000,
  // An intent that errors this many runs in a row is retired (skipped) until its
  // last failure is older than cursorResetMs, so one bad intent cannot keep the
  // whole pass failing forever; it is reported in retired_intents every run.
  maxIntentFailures: 3,
};

// Keyset page over (ts, rowid) within one intent, seeking on idx_envelopes_intent_ts.
// Collector wedge 2026-11-12: the page had no ts LOWER bound, so every page
// re-walked the intent's whole expired range from its start (O(n^2) over 220k+
// witnessed rows, 9.8 s slices on a cold 11.5 GB file). `ts >= ?` makes it a
// true range seek from the cursor. Params: intent, cutoff, curTs, curTs, curTs, curRid, limit.
const PAGE_SQL = `SELECT rowid AS rid, ts FROM envelopes
      WHERE intent = ? AND ts < ? AND ts >= ? AND (ts > ? OR (ts = ? AND rowid > ?))
      ORDER BY ts, rowid LIMIT ?`;

const CURSOR_PREFIX = 'cursor:';
const FAIL_PREFIX = 'fail:';

/**
 * INCIDENT-700 (2026-10-06): incremental, cooperative GC. The old version ran one
 * unbounded synchronous DELETE per intent over a 3.4M row table and blocked the
 * event loop for minutes. Now: skip-scan the intent list over idx_intent, walk
 * each intent's expired range in small keyset-paged batches, yield between
 * slices, and stop at a row/wall cap (the next run resumes, expired rows that
 * were deleted are simply gone).
 *
 * Collector wedge 2026-11-12: a run scanned 1104 batches for 10 min, deleted
 * nothing (all witnessed-exempt) and was capped, so it repeated nightly. Now:
 *  - a per-intent cursor (aee_gc_state 'cursor:<intent>') persists, in the same
 *    transaction as each batch's DELETE, how far the expired range has been
 *    checked. Every row at or below it was deleted or is witnessed, and WARD is
 *    append-only, so it can never become deletable: re-checking it is pure cost.
 *    (A row later inserted with a ts at or below the cursor is over-retained,
 *    the fail-safe direction.)
 *  - before any batch scan, one index seek per intent asks whether an expired
 *    row exists past its cursor. If none: { skipped: 'nothing_deletable' }.
 *  - batch size adapts to measured per-row cost so one batch stays near sliceMs.
 *
 * @param {object}   opts
 * @param {import('better-sqlite3').Database} opts.aeeDb  connection with `warddb` ATTACHed
 * @param {(intent:string)=>{ttlMs:number,ruleName:string}} opts.resolveRetention
 * @param {boolean}  opts.wardAttached  MUST be true or the GC is skipped (fail-safe)
 * @param {number}   [opts.now]         epoch ms (default Date.now())
 * @param {Function} [opts.yieldFn]     async yield (default setImmediate)
 * @param {Function} [opts.clock]       ms clock for slice/wall accounting (default Date.now)
 * @returns {Promise<{total_deleted?:number, by_intent?:Array, ran_at?:string, batches?:number,
 *   wall_ms?:number, max_slice_ms?:number, capped?:boolean, completed?:boolean, skipped?:string, error?:string}>}
 */
async function runWitnessedExemptGc({
  aeeDb, resolveRetention, wardAttached, now = Date.now(), yieldFn = yieldToLoop, clock = Date.now,
  batchSize = DEFAULTS.batchSize, minBatch = DEFAULTS.minBatch, sliceMs = DEFAULTS.sliceMs,
  maxRows = DEFAULTS.maxRows, maxWallMs = DEFAULTS.maxWallMs,
  cursorResetMs = DEFAULTS.cursorResetMs, maxIntentFailures = DEFAULTS.maxIntentFailures,
}) {
  if (!aeeDb) return { error: 'AEE storage not available' };
  if (!wardAttached) return { skipped: 'ward_unavailable' };

  ensureState(aeeDb);
  const nextIntent = aeeDb.prepare('SELECT MIN(intent) AS intent FROM envelopes WHERE intent > ?');
  const page = aeeDb.prepare(PAGE_SQL);
  const anyPast = aeeDb.prepare(
    `SELECT 1 AS x FROM envelopes
      WHERE intent = ? AND ts < ? AND ts >= ? AND (ts > ? OR (ts = ? AND rowid > ?)) LIMIT 1`
  );
  const getState = aeeDb.prepare('SELECT value FROM aee_gc_state WHERE key = ?');
  const putState = aeeDb.prepare(
    'INSERT INTO aee_gc_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  // NOT EXISTS pins source_kind so the (source_kind, source_id) index seeks.
  const del = aeeDb.prepare(`
    DELETE FROM envelopes
     WHERE rowid IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (
         SELECT 1 FROM warddb.ward_entries w
          WHERE w.source_kind = ? AND w.source_id = envelopes.id
       )
  `);
  const dropState = aeeDb.prepare('DELETE FROM aee_gc_state WHERE key = ?');
  // A cursor older than cursorResetMs (or without `since`) restarts from the
  // beginning: late-inserted rows with an old ts are re-found on that pass.
  const readCursor = (intent) => {
    try {
      const r = getState.get(CURSOR_PREFIX + intent);
      const c = r ? JSON.parse(r.value) : null;
      if (c && typeof c.ts === 'string' && Number.isFinite(c.rid) && Number.isFinite(c.since)
          && now - c.since <= cursorResetMs) return c;
    } catch { /* unreadable cursor: start from the beginning (safe, only slower) */ }
    return { ts: '', rid: 0, since: now };
  };
  const readFail = (intent) => {
    try {
      const r = getState.get(FAIL_PREFIX + intent);
      const f = r ? JSON.parse(r.value) : null;
      if (f && Number.isFinite(f.n) && Number.isFinite(f.at)) return f;
    } catch { /* unreadable: treat as no failures */ }
    return null;
  };
  // DELETE + cursor advance are one transaction: the cursor never passes a row
  // that was neither deleted nor proven witnessed.
  const deleteBatch = aeeDb.transaction((ridsJson, kind, intent, cur) => {
    const r = del.run(ridsJson, kind);
    putState.run(CURSOR_PREFIX + intent, JSON.stringify(cur));
    return r.changes || 0;
  });

  const started = clock();
  let sliceStart = started;
  let maxSlice = 0;
  let batches = 0;
  let totalDeleted = 0;
  let keptWitnessed = 0;
  let errors = 0;
  let capped = false;
  const perIntent = [];

  const endSlice = () => { maxSlice = Math.max(maxSlice, clock() - sliceStart); };
  const maybeYield = async () => {
    if (clock() - sliceStart >= sliceMs) {
      endSlice();
      await yieldFn();
      sliceStart = clock();
    }
  };

  // ---- phase 1: which intents have an expired row past their cursor? -------
  const candidates = [];
  const retired = [];
  let intent = '';
  for (;;) {
    const row = nextIntent.get(intent);
    if (!row || row.intent == null) break;
    intent = row.intent;
    if (!intent) continue;
    const { ttlMs, ruleName } = resolveRetention(intent);
    if (!Number.isFinite(ttlMs)) continue; // retained forever
    const fail = readFail(intent);
    if (fail && fail.n >= maxIntentFailures && now - fail.at <= cursorResetMs) { retired.push(intent); continue; }
    const cutoff = new Date(now - ttlMs).toISOString();
    const cur = readCursor(intent);
    if (anyPast.get(intent, cutoff, cur.ts, cur.ts, cur.ts, cur.rid)) {
      candidates.push({ intent, ruleName, ttlMs, cutoff, cur, fail });
    }
    await maybeYield();
  }
  if (candidates.length === 0) {
    endSlice();
    return {
      skipped: 'nothing_deletable', total_deleted: 0, kept_witnessed: 0, errors: 0, retired_intents: retired,
      by_intent: [], ran_at: new Date(now).toISOString(), batches: 0, wall_ms: clock() - started, max_slice_ms: maxSlice, capped: false, completed: true,
    };
  }

  // ---- phase 2: adaptive keyset batches from each cursor -------------------
  let size = Math.max(minBatch, Math.min(batchSize, minBatch * 4)); // start small, learn the cost
  for (const c of candidates) {
    const kind = c.intent.startsWith('aocl.') ? 'AOCL' : 'AEE';
    let deleted = 0;
    let curTs = c.cur.ts;
    let curRid = c.cur.rid;
    const since = c.cur.since;
    let failed = false;
    try {
      for (;;) {
        const limit = Math.max(1, Math.min(size, maxRows - totalDeleted));
        const t0 = clock();
        const rows = page.all(c.intent, c.cutoff, curTs, curTs, curTs, curRid, limit);
        if (rows.length === 0) break;
        const last = rows[rows.length - 1];
        curTs = last.ts; curRid = last.rid;
        const n = deleteBatch(JSON.stringify(rows.map((x) => x.rid)), kind, c.intent, { ts: curTs, rid: curRid, since });
        const elapsed = clock() - t0;
        deleted += n;
        totalDeleted += n;
        keptWitnessed += rows.length - n; // expired but witnessed: exempt
        batches++;
        // adapt: aim one batch at ~sliceMs given the measured per-row cost
        const perRow = elapsed / rows.length;
        size = perRow > 0
          ? Math.max(minBatch, Math.min(batchSize, Math.floor(sliceMs / perRow)))
          : batchSize;
        if (totalDeleted >= maxRows || clock() - started >= maxWallMs) { capped = true; break; }
        await maybeYield();
        if (rows.length < limit) break;
      }
    } catch (err) {
      // Surface per-intent, never abort the whole pass. Counted as a failure
      // (the run is NOT completed) and accounted toward this intent's retirement.
      failed = true;
      errors++;
      perIntent.push({ intent: c.intent, rule: c.ruleName, error: err.message });
      try {
        putState.run(FAIL_PREFIX + c.intent, JSON.stringify({ n: ((c.fail && c.fail.n) || 0) + 1, at: now, error: err.message }));
      } catch { /* accounting is best-effort; the error is already surfaced */ }
    }
    if (!failed && c.fail) { try { dropState.run(FAIL_PREFIX + c.intent); } catch { /* best-effort */ } }
    if (deleted > 0) perIntent.push({ intent: c.intent, rule: c.ruleName, deleted, ttl_days: Math.round(c.ttlMs / 86400000) });
    if (capped) break;
    await maybeYield(); // cooperative between intents too
  }
  endSlice();
  return {
    total_deleted: totalDeleted, kept_witnessed: keptWitnessed, errors, retired_intents: retired,
    by_intent: perIntent, ran_at: new Date(now).toISOString(),
    batches, wall_ms: clock() - started, max_slice_ms: maxSlice, capped, completed: !capped && errors === 0,
  };
}

// ---- scheduling (never because of a boot) -------------------------------------

const LAST_KEY = 'last_completed_ms';
const DAY_MS = 24 * 60 * 60 * 1000;

function ensureState(db) {
  db.exec('CREATE TABLE IF NOT EXISTS aee_gc_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
}
function getLastCompletedMs(db) {
  ensureState(db);
  const r = db.prepare('SELECT value FROM aee_gc_state WHERE key = ?').get(LAST_KEY);
  const n = r ? Number(r.value) : NaN;
  return Number.isFinite(n) ? n : null;
}
function setLastCompletedMs(db, ms) {
  ensureState(db);
  db.prepare('INSERT INTO aee_gc_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(LAST_KEY, String(ms));
}

// Failure accounting + capped exponential backoff for the scheduled tick
// (scheduler triad). A capped run is progress, not a failure.
const FAILS_KEY = 'run_failures';
const BACKOFF_BASE_MS = 30 * 60 * 1000;
function getGcFailures(db) {
  ensureState(db);
  try {
    const r = db.prepare('SELECT value FROM aee_gc_state WHERE key = ?').get(FAILS_KEY);
    const f = r ? JSON.parse(r.value) : null;
    if (f && Number.isFinite(f.consecutive)) return f;
  } catch { /* unreadable: no failures recorded */ }
  return { consecutive: 0, last_failed_ms: null };
}
function recordGcOutcome(db, res, now = Date.now()) {
  ensureState(db);
  const failed = !!(res && (res.error || res.errors > 0));
  const prev = getGcFailures(db);
  let next = prev;
  if (failed) next = { consecutive: prev.consecutive + 1, last_failed_ms: now };
  else if (res && res.completed) next = { consecutive: 0, last_failed_ms: null };
  db.prepare('INSERT INTO aee_gc_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(FAILS_KEY, JSON.stringify(next));
  return next;
}
function backoffMs(consecutive) {
  if (!consecutive) return 0;
  return Math.min(BACKOFF_BASE_MS * Math.pow(2, Math.min(consecutive, 20) - 1), DAY_MS);
}

/** Parse "03:00-05:00" (UTC, may wrap midnight). Returns {start,end} minutes or null for invalid. */
function parseWindow(spec) {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(String(spec || '03:00-05:00').trim());
  if (!m) return parseWindow('03:00-05:00');
  return { start: (+m[1]) * 60 + (+m[2]), end: (+m[3]) * 60 + (+m[4]) };
}
function inWindowUtc(now, spec) {
  const { start, end } = parseWindow(spec);
  const d = new Date(now);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (start === end) return true;
  return start < end ? (mins >= start && mins < end) : (mins >= start || mins < end);
}

/**
 * Decide whether a periodic tick should run the GC. Pure aside from the state read.
 * Never true just because the process booted: requires >=24h since the last
 * COMPLETED run (persisted) and the quiet window.
 */
function shouldRunGc({ db, now = Date.now(), env = process.env }) {
  if (env.AEE_GC_ENABLED === '0') return { run: false, reason: 'disabled' };
  if (!inWindowUtc(now, env.AEE_GC_WINDOW_UTC)) return { run: false, reason: 'outside_window' };
  const fails = getGcFailures(db);
  if (fails.consecutive > 0 && fails.last_failed_ms != null && now - fails.last_failed_ms < backoffMs(fails.consecutive)) {
    return { run: false, reason: 'backoff' };
  }
  const last = getLastCompletedMs(db);
  if (last != null && now - last < DAY_MS) return { run: false, reason: 'ran_within_24h' };
  return { run: true, reason: last == null ? 'never_run' : 'due' };
}

module.exports = {
  runWitnessedExemptGc, shouldRunGc, getLastCompletedMs, setLastCompletedMs, inWindowUtc, DEFAULTS, PAGE_SQL,
  recordGcOutcome, getGcFailures,
};
