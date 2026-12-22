'use strict';

/**
 * COLLECTOR-RES P0e: ReflectionMining's AEE reads, off the main thread.
 *
 * 2026-11-24 (collector-runtime.db block log): one 50.97 s main-thread block while `reflection-mining` ran for 4
 * orgs (job_runs max 51.5 s), beside 12.4 s and 5.9 s blocks. Every read the miner made was a synchronous
 * better-sqlite3 call on aee.db (12.8 GB) on the event loop, and orgs mined concurrently still shared that one
 * thread. The worst was the pattern-detection read: queryOrgScoped's `($after IS NULL OR ts >= $after)` is not a
 * range the planner can seek, so it walked idx_envelopes_org_ts on org_id ALONE, newest first, until LIMIT 2000.
 * An org with fewer than 2000 envelopes in the lookback walked its whole history on every pass.
 *
 * createOffThreadStatements() gives server.js statement-shaped objects whose .all/.get run the SAME SQL in the
 * probe worker on its own lane ('reflection-mining') on a read-only connection, so server.js keeps its call sites
 * (same statements, same bindings) and only adds `await`. rowsToEnvelopes() parses payload JSON in time slices
 * with a TIMED yield between them.
 */

const { createPacedYield } = require('./bootYield.js');
const { envelopePayloadFromRow } = require('../utils/fieldEncryption.js');

const LANE = 'reflection-mining';
const READ_TIMEOUT_MS = 120000;
const BATCH = 500;

/**
 * @param {object} deps
 * @param {string} deps.dbPath - aee.db path (opened read-only by the worker)
 * @param {Record<string, string>} deps.sources - statement name -> SQL (a better-sqlite3 statement's .source)
 * @returns {Record<string, {all: Function, get: Function, getMany: Function}>}
 *   all(...params) / get(...params): Promise of what the statement's own .all/.get would return.
 *   getMany([params, ...]): Promise of one .get per params list, in order, in worker round trips of 500.
 */
function createOffThreadStatements({
  dbPath,
  sources,
  runProbe = require('./sqliteProbeWorker.js').runProbe,
  runProbeBatch = require('./sqliteProbeWorker.js').runProbeBatch,
  lane = LANE,
  timeoutMs = READ_TIMEOUT_MS,
} = {}) {
  const out = {};
  for (const [name, sql] of Object.entries(sources || {})) {
    out[name] = {
      source: sql,
      all: (...params) => runProbe(dbPath, sql, params, { mode: 'all', lane, timeoutMs }),
      get: (...params) => runProbe(dbPath, sql, params, { mode: 'get', lane, timeoutMs }),
      async getMany(paramLists) {
        const rows = [];
        for (let i = 0; i < paramLists.length; i += BATCH) {
          const chunk = paramLists.slice(i, i + BATCH);
          rows.push(...await runProbeBatch(dbPath, chunk.map((params) => ({ sql, params, mode: 'get' })), { lane, timeoutMs }));
        }
        return rows;
      },
    };
  }
  return out;
}

// The statements are SELECT *, so a row carries payload and raw: the payload column is encrypted at rest, and new
// rows keep the body only in raw (AEE retention plan step 1). envelopePayloadFromRow reads either shape.
// An undecryptable/unparseable payload is flagged payload_unreadable (runReflectionMining counts it), never a
// silent {} (VULCAN note on 5f503f467).
function rowToEnvelope(row) {
  let payload = {};
  let unreadable = false;
  try { payload = envelopePayloadFromRow(row); } catch { payload = {}; unreadable = true; }
  const env = { id: row.id, ts: row.ts, type: row.type, from: row.from, to: row.to, intent: row.intent, corr: row.corr, reply_to: row.reply_to, payload };
  if (unreadable) env.payload_unreadable = true;
  return env;
}

// Map rows on the main thread in slices of at most `sliceMs`, with a TIMED yield between slices (a setImmediate
// yield gives the loop one poll, not time).
async function rowsToEnvelopes(rows, { sliceMs = 20, yieldFn = createPacedYield() } = {}) {
  const out = new Array(rows.length);
  let start = Date.now();
  for (let i = 0; i < rows.length; i++) {
    out[i] = rowToEnvelope(rows[i]);
    if (i + 1 < rows.length && Date.now() - start >= sliceMs) {
      await yieldFn();
      start = Date.now();
    }
  }
  return out;
}

module.exports = { createOffThreadStatements, rowsToEnvelopes, rowToEnvelope, LANE };
