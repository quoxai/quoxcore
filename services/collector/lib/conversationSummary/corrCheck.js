'use strict';
/**
 * COLLECTOR-RES 2026-12-01: one corr's read-model state against its envelopes, read-only, in one snapshot batch on the
 * aee-parity lane. Born from parity run 75e4cc73: a corr with 14 envelopes had no summary row and no pending delta,
 * and nothing in the product could say why without opening the live database. Every statement binds the org first.
 *
 * verdict: match (summary equals the recompute), pending (a delta or dirty row still explains the difference),
 *          missing (envelopes, no summary row, nothing pending: the fold dropped it), orphan (a summary row with no
 *          envelopes, nothing pending), stale (both exist, differ, nothing pending), absent (neither side knows it).
 */
const { runProbeBatch: defaultRunProbeBatch } = require('../sqliteProbeWorker.js');
const { SUMMARY_TABLE, INTENT_COUNTS_TABLE, BACKFILL_TABLE, DIRTY_TABLE, DELTA_TABLE, CORR_RECOMPUTE_SQL, CORR_INTENTS_SQL } = require('./sql.js');

const CORR_CHECK_SQL = {
  summary: `SELECT corr, family, dash_excluded, legacy_hidden, first_ts, last_ts, count, first_id, error_count, last_error_ts FROM ${SUMMARY_TABLE} WHERE org_id = ? AND corr = ?`,
  intents: `SELECT intent, type, n FROM ${INTENT_COUNTS_TABLE} WHERE org_id = ? AND corr = ? ORDER BY intent, type`,
  pending: `SELECT seq, ts, type, intent, rid, sign FROM ${DELTA_TABLE} WHERE org_id = ? AND corr = ? ORDER BY seq LIMIT 50`,
  dirty: `SELECT reason, at FROM ${DIRTY_TABLE} WHERE org_id = ? AND corr = ?`,
  backfill: `SELECT state, epoch_rowid, generation, rows_done, rows_estimate, ready_at, updated_at FROM ${BACKFILL_TABLE} WHERE org_id = ?`,
  rowids: `SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM envelopes INDEXED BY idx_envelopes_org_corr_ts WHERE org_id = ? AND corr = ?`,
};
const MAX_CORR = 200;

function createCorrCheck({ dbPath, runProbeBatch = defaultRunProbeBatch, timeoutMs = 30000 } = {}) {
  if (!dbPath) throw new Error('createCorrCheck needs dbPath');
  async function check(orgId, corr) {
    if (typeof orgId !== 'string' || !orgId) throw new Error('org required');
    if (typeof corr !== 'string' || !corr || corr.length > MAX_CORR) throw new Error('corr required (at most 200 characters)');
    const q = [
      { tag: 'summary', sql: CORR_CHECK_SQL.summary, params: [orgId, corr], mode: 'get' },
      { tag: 'intents', sql: CORR_CHECK_SQL.intents, params: [orgId, corr], mode: 'all' },
      { tag: 'pending', sql: CORR_CHECK_SQL.pending, params: [orgId, corr], mode: 'all' },
      { tag: 'dirty', sql: CORR_CHECK_SQL.dirty, params: [orgId, corr], mode: 'get' },
      { tag: 'backfill', sql: CORR_CHECK_SQL.backfill, params: [orgId], mode: 'get' },
      { tag: 'recompute', sql: CORR_RECOMPUTE_SQL, params: [orgId, corr], mode: 'get' },
      { tag: 'recompute_intents', sql: CORR_INTENTS_SQL, params: [orgId, corr], mode: 'all' },
      { tag: 'rowids', sql: CORR_CHECK_SQL.rowids, params: [orgId, corr], mode: 'get' },
    ];
    const res = await runProbeBatch(dbPath, q, { lane: 'aee-parity', timeoutMs, snapshot: true });
    const by = Object.fromEntries(q.map((x, i) => [x.tag, res[i]]));
    const summary = by.summary || null;
    const recompute = by.recompute || null;
    const envelopes = (recompute && recompute.count) || 0;
    const pending = by.pending || [];
    const dirty = by.dirty || null;
    const inFlight = pending.length > 0 || !!dirty;
    let verdict;
    if (!envelopes && !summary) verdict = 'absent';
    else if (!summary) verdict = inFlight ? 'pending' : 'missing';
    else if (!envelopes) verdict = inFlight ? 'pending' : 'orphan';
    else {
      const same = summary.count === recompute.count && summary.first_ts === recompute.first_ts && summary.last_ts === recompute.last_ts
        && (summary.error_count || 0) === (recompute.error_count || 0);
      verdict = same ? 'match' : (inFlight ? 'pending' : 'stale');
    }
    const backfill = by.backfill || null;
    const rowids = by.rowids && by.rowids.lo != null ? by.rowids : null;
    return {
      org_id: orgId, corr, verdict, summary, intents: by.intents || [], pending, dirty, recompute, recompute_intents: by.recompute_intents || [],
      rowids, backfill,
      // The counted rule the drain applies: a row above the epoch counts through the drain, at or below it through the backfill.
      rows_above_epoch: rowids && backfill ? rowids.lo > backfill.epoch_rowid : null,
    };
  }
  return { check };
}

module.exports = { createCorrCheck, CORR_CHECK_SQL };
