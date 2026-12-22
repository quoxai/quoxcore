/**
 * WARD tip publication: ONE publish-and-store for every caller, plus the server-side backfill that retries
 * tips whose publish never landed.
 *
 * FND_01M85RQW698NNFTKPZFB4V3TRC (first live `quox trust audit`, 2026-11-24): the auto-tip publish in
 * hooks.js is fire-and-forget, so a tip whose sinks were down at creation stayed unpublished for good, and
 * POST /ward/tips/publish-all (manual only) kept sink_ref but dropped the RFC 3161 receipt (tsr).
 *
 * publishTipAndStore() is now the only place a publish result is written: sink_ref (every successful sink)
 * and the `tsa` sink's receipt via store.updateTipReceipt (AUDIT-REAL #3). A failed publish is recorded on
 * the tip itself (publish_attempts, publish_last_error, publish_next_at) and the tip is retired
 * (publish_retired_at) after MAX_ATTEMPTS, so it is never retried forever and the reason stays readable.
 * A publish where no sink was even tried (none configured, every circuit open) charges no attempt.
 *
 * The backfill follows the scheduler triad (CLAUDE.md "Loop & Restart Hygiene"):
 *   (a) failed, retired and skipped are counted apart from an empty tick, and a tick that cannot read the
 *       table reports tick_error, never "0 due";
 *   (b) the tick cadence doubles (capped at TICK_MAX_MS) on every tick without a publish, and each failing
 *       tip waits an exponential, capped retry gap before it is selected again;
 *   (c) durable retirement per tip, above.
 * Due = a tip still missing its RFC 3161 anchor (no stored tsr, or no tsa ref; a partial publish where gitea or
 * webhook landed but tsa failed is due). Only the missing sinks are retried.
 * Scope: only tips created within WINDOW_MS (48 h). An RFC 3161 token obtained today for an older tip proves only
 * "existed before today", not when the tip was made, and the pre-tsr history (tens of thousands of tips) would
 * hammer the TSA. Older unanchored tips are never retried; they are counted once per process (out_of_window, in
 * bounded rowid chunks) so the gap is visible. Inside the window the NEWEST due tips go first, so a fresh failure
 * is fixed quickly, and the backfill makes at most TSA_REQUESTS_PER_HOUR TSA requests in any hour (capped).
 * The due scan walks each chain's newest tips through idx_ward_tips_chain (no table scan, no boot-time index).
 * Bounded: at most BATCH due tips per tick, only tips older than GRACE_MS (the same 10 min
 * the trust audit gives a fresh tip to publish). A tick with nothing due does no writes.
 */

import { getDb, updateTipReceipt, updateTipOts, recordTipPublishEvent, getTipPublishEventStats } from './store.js';

export const TIP_PUBLISH_BACKFILL = Object.freeze({
  BATCH: 20,                         // most tips one tick publishes
  GRACE_MS: 10 * 60 * 1000,          // a tip younger than this may still be in its first (live) publish
  MAX_ATTEMPTS: 8,                   // failed publishes before a tip is retired
  RETRY_BASE_MS: 15 * 60 * 1000,     // per-tip retry gap after the first failure, doubling per attempt
  RETRY_MAX_MS: 24 * 60 * 60 * 1000, // per-tip retry gap cap
  TICK_BASE_MS: 5 * 60 * 1000,       // tick cadence while tips are publishing
  INFLIGHT_MAX_MS: 10 * 60 * 1000,   // an in-flight publish older than this is released (sinks time out at 10 s)
  TICK_MAX_MS: 60 * 60 * 1000,       // tick cadence cap on zero-progress ticks
  WINDOW_MS: 48 * 60 * 60 * 1000,    // only tips created this recently are backfilled (see below)
  WINDOW_SCAN_TIPS: 5000,            // per chain, the newest tips walked looking for the window's edge
  TSA_REQUESTS_PER_HOUR: 60,         // hard cap on TSA requests the backfill makes, whatever the batch
  OUT_OF_WINDOW_SCAN_ROWS: 5000,     // rows per tick of the one-time out-of-window count
  MAX_CHAINS: 200,                   // most chains one tick walks
});

let _publisher = null; // test seam (setTipPublisher); null = the real sinks
// tip_id -> { started, token } for publishes running right now (live path, backfill, publish-all). An entry older
// than INFLIGHT_MAX_MS is released (logged, counted): one promise that never settles must not block its tip forever
// (FND_01M8Q0PCFS3WCRQWM2W0BCR06A). The token stops a released publish that settles later from clearing the new entry.
const _inFlight = new Map();
let _inFlightReleased = 0;
export function inFlightReleasedCount() { return _inFlightReleased; }
// Releases whose durable event row could not be written (per process; the release itself still goes ahead).
let _releaseRecordFailures = 0;

/** Point every publish at `fn(tip) => results[]` (tests: a fake sink); null restores the real sinks. */
export function setTipPublisher(fn) { _publisher = typeof fn === 'function' ? fn : null; }

async function defaultPublish(tip, opts) {
  const sinks = await import('./sinks.js');
  return sinks.publishToAllSinks(tip, opts);
}

const errText = (e) => String((e && e.message) || e || 'unknown error').slice(0, 500);

/** Per-tip retry gap after `attempts` failures: RETRY_BASE_MS doubling, capped at RETRY_MAX_MS. */
export function tipRetryGapMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(TIP_PUBLISH_BACKFILL.RETRY_BASE_MS * 2 ** (n - 1), TIP_PUBLISH_BACKFILL.RETRY_MAX_MS);
}

/** The sink type a sink_ref names: its scheme before the first ':' (tsa:, gitea:, webhook:, s3://, ...). */
const refType = (ref) => String(ref).split(':')[0];

/**
 * Publish one tip to the sinks it is still missing and store the result on its row.
 *
 * A sink that already holds a ref for this tip is excluded (no duplicate webhook or gitea posts); `tsa` counts as
 * missing until the tip has a stored receipt (tsr), since the RFC 3161 anchor is what an unpublished tip lacks.
 * New refs are merged into sink_ref (a new tsa ref replaces an old receiptless one) and the tsa receipt is stored.
 * The tip is done ('published') once it holds the tsa anchor, or, when no tsa sink was tried, once a sink took it.
 * A tried tsa that failed is a failed attempt even if another sink succeeded (the partial publish is retried).
 *
 * @returns {Promise<{outcome:'published'|'failed'|'retired'|'skipped'|'store_failed', sink_ref:string|null, tsr_stored:boolean, ots_stored?:boolean, error:string|null, results:Array}>}
 *   skipped = no sink was tried (none configured, every circuit open, nothing missing, already in flight).
 *   store_failed = the sinks answered but the row could not be written (results still returned).
 */
export async function publishTipAndStore(tip, { publish, now = Date.now() } = {}) {
  if (!tip || !tip.tip_id) return { outcome: 'skipped', sink_ref: null, tsr_stored: false, error: 'no tip', results: [] };
  let releasedStale = false;
  const held = _inFlight.get(tip.tip_id);
  if (held) {
    if (now - held.started <= TIP_PUBLISH_BACKFILL.INFLIGHT_MAX_MS) return { outcome: 'skipped', sink_ref: null, tsr_stored: false, error: 'publish already in flight', results: [] };
    _inFlightReleased += 1;
    releasedStale = true;
    const reason = `in-flight publish started ${Math.round((now - held.started) / 60000)} min ago, past the ${Math.round(TIP_PUBLISH_BACKFILL.INFLIGHT_MAX_MS / 60000)} min cap`;
    console.warn(`[WARD] tip ${tip.tip_seq} released a stuck in-flight publish (started ${Math.round((now - held.started) / 60000)} min ago, cap ${Math.round(TIP_PUBLISH_BACKFILL.INFLIGHT_MAX_MS / 60000)} min); publishing again`);
    // Durable event (survives a restart, so a 7-day clean window can be proven). Never throws: a failed insert is
    // counted and logged, and the release goes ahead.
    try {
      recordTipPublishEvent({ tip_id: tip.tip_id, chain_id: tip.chain_id || null, tip_seq: tip.tip_seq, event: 'stuck_released', reason, at: new Date(now).toISOString() });
    } catch (err) {
      _releaseRecordFailures += 1;
      console.warn(`[WARD] tip ${tip.tip_seq} stuck release event not recorded (${errText(err)}); failures so far ${_releaseRecordFailures}`);
    }
  }
  const token = Symbol('publish');
  _inFlight.set(tip.tip_id, { started: now, token });
  try {
    const existing = String(tip.sink_ref || '').split(',').map((r) => r.trim()).filter(Boolean);
    const done = new Set(existing.map(refType));
    if (!tip.tsr) done.delete('tsa');
    if (tip.ots) done.add('ots'); // TRUST-LAYER-PQC: a tip already holding an OTS proof is not posted to the calendars again
    const exclude = [...done];

    const fn = publish || _publisher || defaultPublish;
    let results;
    try {
      results = await fn(tip, exclude.length ? { exclude } : {});
    } catch (err) {
      results = [{ type: 'publish', success: false, sink_ref: null, error: errText(err) }];
    }
    if (!Array.isArray(results)) results = [];

    const succeeded = results.filter((r) => r && r.success && r.sink_ref);
    const tsa = results.find((r) => r && r.type === 'tsa' && r.success && r.tsr_base64);
    const ots = results.find((r) => r && r.type === 'ots' && r.success && r.ots_base64);
    const tried = results.filter((r) => r && r.type !== 'none' && !r.skipped);
    const tsaTried = tried.some((r) => r.type === 'tsa');
    const anchored = !!tsa;

    let sinkRef = existing.length ? existing.join(',') : null;
    let tsrStored = false;
    let otsStored = false;
    try {
      const db = getDb();
      if (succeeded.length > 0) {
        const newTypes = new Set(succeeded.map((r) => r.type));
        const kept = existing.filter((r) => !newTypes.has(refType(r)));
        sinkRef = [...kept, ...succeeded.map((r) => r.sink_ref)].join(',');
        db.prepare('UPDATE ward_tips SET sink_ref = ? WHERE tip_id = ?').run(sinkRef, tip.tip_id);
      }
      // AUDIT-REAL #3: keep the RFC 3161 receipt DER from the `tsa` sink (the only sink returning tsr_base64).
      if (tsa) {
        try { updateTipReceipt(tip.tip_id, tsa.tsr_base64); tsrStored = true; } catch (err) {
          console.warn('[WARD] Failed to persist TSA receipt (non-fatal):', err.message);
        }
      }
      // TRUST-LAYER-PQC: keep the pending OpenTimestamps proof from the `ots` sink beside the receipt.
      if (ots) {
        try { updateTipOts(tip.tip_id, ots.ots_base64); otsStored = true; } catch (err) {
          console.warn('[WARD] Failed to persist OpenTimestamps proof (non-fatal):', err.message);
        }
      }

      if (anchored || (!tsaTried && succeeded.length > 0)) {
        db.prepare('UPDATE ward_tips SET publish_last_error = NULL, publish_next_at = NULL, publish_retired_at = NULL WHERE tip_id = ?').run(tip.tip_id);
        return { released_stale: releasedStale, outcome: 'published', sink_ref: sinkRef, tsr_stored: tsrStored, ots_stored: otsStored, error: null, results };
      }

      const failedTried = tried.filter((r) => !r.success);
      if (failedTried.length === 0) {
        const why = results.map((r) => r && r.error).filter(Boolean).join('; ') || 'no sink tried';
        return { released_stale: releasedStale, outcome: 'skipped', sink_ref: sinkRef, tsr_stored: false, ots_stored: otsStored, error: why, results };
      }

      const error = failedTried.map((r) => `${r.type}: ${r.error || 'failed'}`).join('; ').slice(0, 1000);
      const cur = db.prepare('SELECT publish_attempts FROM ward_tips WHERE tip_id = ?').get(tip.tip_id);
      const attempts = ((cur && Number(cur.publish_attempts)) || 0) + 1;
      const retire = attempts >= TIP_PUBLISH_BACKFILL.MAX_ATTEMPTS;
      db.prepare('UPDATE ward_tips SET publish_attempts = ?, publish_last_error = ?, publish_next_at = ?, publish_retired_at = ? WHERE tip_id = ?')
        .run(attempts, error, retire ? null : new Date(now + tipRetryGapMs(attempts)).toISOString(), retire ? new Date(now).toISOString() : null, tip.tip_id);
      return { released_stale: releasedStale, outcome: retire ? 'retired' : 'failed', sink_ref: sinkRef, tsr_stored: tsrStored, ots_stored: otsStored, error, results };
    } catch (err) {
      // FND_01M8Q0PCFS3WCRQWM2W0BCR06A: the inline caller ignores this outcome, so say it here: a TSA token
      // obtained but not stored is otherwise lost without a trace (the backfill retries the tip from scratch).
      console.warn(`[WARD] tip ${tip.tip_seq} publish result not stored (${errText(err)}); sinks answered: ${results.map((x) => `${x && x.type}:${x && x.success ? 'ok' : 'no'}`).join(',') || 'none'}`);
      return { released_stale: releasedStale, outcome: 'store_failed', sink_ref: null, tsr_stored: false, error: errText(err), results };
    }
  } finally {
    const cur = _inFlight.get(tip.tip_id);
    if (cur && cur.token === token) _inFlight.delete(tip.tip_id);
  }
}

const hasTsaRef = (sinkRef) => (',' + String(sinkRef || '')).includes(',tsa:');

// Light columns: the tsr receipt itself is never read by the scans, only whether one is stored.
const TIP_COLS = 'tip_id, chain_id, tip_seq, tip_chain_hash, entry_count, created_at, sig, key_id, sink_ref, notes, publish_attempts, publish_next_at, publish_retired_at';

// The one-time out-of-window count (per open store) and the TSA request ledger (per process).
let _oow = { db: null, cursor: 0, count: 0, complete: false, windowStartIso: null };
let _tsaRequests = [];

/** Test seam: forget the out-of-window count and the TSA hourly ledger. */
export function resetTipPublishBackfillState() {
  _oow = { db: null, cursor: 0, count: 0, complete: false, windowStartIso: null };
  _tsaRequests = [];
}

function advanceOutOfWindowCount(db, windowStartIso) {
  if (_oow.db !== db) _oow = { db, cursor: 0, count: 0, complete: false, windowStartIso };
  if (_oow.complete) return;
  const rows = db.prepare(`SELECT rowid AS rid, created_at, typeof(tsr) = 'null' AS no_tsr, sink_ref, publish_retired_at
    FROM ward_tips WHERE rowid > ? ORDER BY rowid LIMIT ?`).all(_oow.cursor, TIP_PUBLISH_BACKFILL.OUT_OF_WINDOW_SCAN_ROWS);
  for (const r of rows) {
    if (r.created_at < _oow.windowStartIso && !r.publish_retired_at && (r.no_tsr || !hasTsaRef(r.sink_ref))) _oow.count++;
  }
  if (rows.length) _oow.cursor = rows[rows.length - 1].rid;
  if (rows.length < TIP_PUBLISH_BACKFILL.OUT_OF_WINDOW_SCAN_ROWS) _oow.complete = true;
}

/** Due tips in the window, newest first: unanchored, not retired, past the grace and their retry time. */
function dueTipsInWindow(db, { now, graceMs, windowMs, batch }) {
  const windowStart = new Date(now - windowMs).toISOString();
  const graceCutoff = new Date(now - graceMs).toISOString();
  const nowIso = new Date(now).toISOString();
  const chains = db.prepare('SELECT chain_id FROM ward_chains LIMIT ?').all(TIP_PUBLISH_BACKFILL.MAX_CHAINS);
  const walk = db.prepare(`SELECT ${TIP_COLS}, typeof(tsr) = 'null' AS no_tsr FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT ?`);
  const due = [];
  for (const { chain_id } of chains) {
    for (const r of walk.all(chain_id, TIP_PUBLISH_BACKFILL.WINDOW_SCAN_TIPS)) {
      if (r.created_at < windowStart) break;
      if (r.created_at > graceCutoff || r.publish_retired_at) continue;
      if (r.publish_next_at && r.publish_next_at > nowIso) continue;
      const { no_tsr, ...tip } = r;
      if (!no_tsr && hasTsaRef(tip.sink_ref)) continue; // anchored
      tip.tsr = no_tsr ? null : true; // presence only; publishTipAndStore never reads the receipt bytes
      due.push(tip);
    }
  }
  due.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : b.tip_seq - a.tip_seq));
  return { due: due.slice(0, batch), windowStart };
}

/**
 * One bounded backfill pass. Never throws.
 * @returns {Promise<{selected:number, published:number, failed:number, retired:number, skipped:number, capped:number,
 *   out_of_window:number, out_of_window_complete:boolean, tick_error:string|null}>}
 */
export async function runTipPublishBackfillTick({
  now = Date.now(), batch = TIP_PUBLISH_BACKFILL.BATCH, graceMs = TIP_PUBLISH_BACKFILL.GRACE_MS,
  windowMs = TIP_PUBLISH_BACKFILL.WINDOW_MS, tsaPerHour = TIP_PUBLISH_BACKFILL.TSA_REQUESTS_PER_HOUR, publish,
} = {}) {
  const counts = { selected: 0, published: 0, failed: 0, retired: 0, skipped: 0, capped: 0, out_of_window: 0, out_of_window_complete: false, tick_error: null, skip_reason: null, skip_tip_seq: null, inflight_released: 0 };
  let due;
  try {
    const db = getDb();
    const sel = dueTipsInWindow(db, { now, graceMs, windowMs, batch });
    due = sel.due;
    advanceOutOfWindowCount(db, sel.windowStart);
    counts.out_of_window = _oow.count;
    counts.out_of_window_complete = _oow.complete;
  } catch (err) {
    counts.tick_error = errText(err);
    return counts;
  }
  counts.selected = due.length;
  for (let i = 0; i < due.length; i++) {
    const tip = due[i];
    const wantsTsa = !tip.tsr;
    if (wantsTsa) {
      _tsaRequests = _tsaRequests.filter((t) => t > now - 60 * 60 * 1000 && t <= now);
      if (_tsaRequests.length >= tsaPerHour) { counts.capped += due.length - i; break; }
      _tsaRequests.push(now);
    }
    const r = await publishTipAndStore(tip, { publish, now });
    if (r.released_stale) counts.inflight_released++;
    if (r.outcome === 'store_failed') {
      // The row write itself failed (store closed mid-tick): the rest of the batch waits for the next tick.
      counts.tick_error = r.error;
      counts.skipped += due.length - i;
      break;
    }
    if (r.outcome === 'published') counts.published++;
    else if (r.outcome === 'failed') counts.failed++;
    else if (r.outcome === 'retired') counts.retired++;
    else {
      // No sink was tried (none configured, circuits open, already in flight): the rest of the batch would answer
      // the same. Name why and where, or a stuck tip is invisible (FND_01M8Q0PCFS3WCRQWM2W0BCR06A).
      counts.skip_reason = String(r.error || 'no sink tried').slice(0, 300);
      counts.skip_tip_seq = Number.isInteger(tip.tip_seq) ? tip.tip_seq : null;
      counts.skipped += due.length - i;
      break;
    }
  }
  return counts;
}

/** Next tick delay: back to TICK_BASE_MS after a tick that published, else double (capped at TICK_MAX_MS). */
export function nextTipPublishBackfillDelay(prevMs, counts) {
  const { TICK_BASE_MS: base, TICK_MAX_MS: max } = TIP_PUBLISH_BACKFILL;
  if (counts && !counts.tick_error && counts.published > 0) return base;
  const prev = Number.isFinite(prevMs) && prevMs > 0 ? prevMs : base;
  return Math.min(prev * 2, max);
}

// ── The scheduler (runs inside the collector process; started by the collector after WARD init) ──

const _sched = {
  running: false, timer: null, delayMs: TIP_PUBLISH_BACKFILL.TICK_BASE_MS,
  lastTickAt: null, nextTickAt: null, lastCounts: null,
  totals: { ticks: 0, published: 0, failed: 0, retired: 0, skipped: 0, capped: 0, tick_errors: 0 },
};

function arm(delayMs) {
  if (!_sched.running) return;
  _sched.nextTickAt = new Date(Date.now() + delayMs).toISOString();
  _sched.timer = setTimeout(backfillLoop, delayMs);
  if (_sched.timer.unref) _sched.timer.unref();
}

async function backfillLoop() {
  _sched.timer = null;
  if (!_sched.running) return;
  const counts = await runTipPublishBackfillTick();
  _sched.lastTickAt = new Date().toISOString();
  _sched.lastCounts = counts;
  const t = _sched.totals;
  t.ticks++; t.published += counts.published; t.failed += counts.failed; t.retired += counts.retired; t.skipped += counts.skipped; t.capped += counts.capped;
  if (counts.tick_error) t.tick_errors++;
  _sched.delayMs = nextTipPublishBackfillDelay(_sched.delayMs, counts);
  const next = `next tick in ${Math.round(_sched.delayMs / 60000)}min`;
  if (counts.tick_error) {
    console.warn(`[WARD] tip publish backfill tick FAILED: ${counts.tick_error} (published=${counts.published} failed=${counts.failed} retired=${counts.retired} skipped=${counts.skipped} capped=${counts.capped}); ${next}`);
  } else if (counts.selected > 0 || (counts.out_of_window_complete && !_sched.oowLogged)) {
    const oow = `out_of_window=${counts.out_of_window}${counts.out_of_window_complete ? '' : '+'}`;
    console.log(`[WARD] tip publish backfill: published=${counts.published} failed=${counts.failed} retired=${counts.retired} skipped=${counts.skipped} capped=${counts.capped}${counts.inflight_released ? ` inflight_released=${counts.inflight_released}` : ''} of ${counts.selected} due${counts.skip_reason ? ` (skipped at tip ${counts.skip_tip_seq}: ${counts.skip_reason})` : ''}; ${oow}; ${next}`);
  }
  if (counts.out_of_window_complete) _sched.oowLogged = true;
  arm(_sched.delayMs);
}

/**
 * Start the backfill. The first tick waits `firstDelayMs` (the collector passes a post-boot settle, so a
 * restart never triggers the work). Idempotent.
 */
export function startTipPublishBackfill({ firstDelayMs = TIP_PUBLISH_BACKFILL.TICK_BASE_MS } = {}) {
  if (_sched.running) return getTipPublishBackfillStatus();
  _sched.running = true;
  _sched.delayMs = TIP_PUBLISH_BACKFILL.TICK_BASE_MS;
  arm(Math.max(0, Number(firstDelayMs) || 0));
  return getTipPublishBackfillStatus();
}

export function stopTipPublishBackfill() {
  _sched.running = false;
  if (_sched.timer) clearTimeout(_sched.timer);
  _sched.timer = null;
  _sched.nextTickAt = null;
}

/**
 * FND_01M8Q0PCFS3WCRQWM2W0BCR06A: the durable stuck-release numbers from ward.db (survive restarts), beside the
 * per-process counts. A read failure reports nulls plus stuck_released_error, never a false zero.
 */
function durableStuckReleases() {
  const base = { stuck_released_total: null, stuck_released_last_at: null, stuck_released_7d: null, stuck_released_since: null };
  let out;
  try { out = { ...getTipPublishEventStats({ now: Date.now() }), stuck_released_error: null }; } catch (err) { out = { ...base, stuck_released_error: errText(err) }; }
  return { ...out, stuck_released_record_failures: _releaseRecordFailures };
}

/** For /health: running, cadence, last tick counts, running totals, retired tips (as of the last tick). */
export function getTipPublishBackfillStatus() {
  return {
    running: _sched.running,
    delay_ms: _sched.delayMs,
    last_tick_at: _sched.lastTickAt,
    next_tick_at: _sched.nextTickAt,
    last: _sched.lastCounts ? { ..._sched.lastCounts } : null,
    totals: { ..._sched.totals },
    out_of_window: _sched.lastCounts ? _sched.lastCounts.out_of_window : null,
    out_of_window_complete: _sched.lastCounts ? _sched.lastCounts.out_of_window_complete : false,
    ...durableStuckReleases(),
    limits: { batch: TIP_PUBLISH_BACKFILL.BATCH, grace_ms: TIP_PUBLISH_BACKFILL.GRACE_MS, max_attempts: TIP_PUBLISH_BACKFILL.MAX_ATTEMPTS, window_ms: TIP_PUBLISH_BACKFILL.WINDOW_MS, tsa_requests_per_hour: TIP_PUBLISH_BACKFILL.TSA_REQUESTS_PER_HOUR },
  };
}
