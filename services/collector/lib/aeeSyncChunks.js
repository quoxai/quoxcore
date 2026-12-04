'use strict';
/**
 * Chunked, event-loop-yielding batch insert for POST /aee/sync (quox#777).
 * One giant synchronous better-sqlite3 transaction blocked the loop ~4s.
 * Rows are applied in order, CHUNK_SIZE per transaction, yielding via
 * setImmediate between chunks. Earlier chunks stay committed if a later one
 * throws (each insert is idempotent-by-id upstream; the caller returns 500).
 */
const DEFAULT_CHUNK_SIZE = 200;

async function runChunked(db, items, applyOne, { chunkSize = DEFAULT_CHUNK_SIZE, yieldFn } = {}) {
  const doYield = yieldFn || (() => new Promise((r) => setImmediate(r)));
  const applyChunk = db.transaction((slice) => {
    for (const item of slice) applyOne(item);
  });
  for (let i = 0; i < items.length; i += chunkSize) {
    applyChunk(items.slice(i, i + chunkSize));
    if (i + chunkSize < items.length) await doYield();
  }
}

// Post-response WARD witness + VOLT ingest for /aee/sync. These ran as ONE synchronous
// tick over the whole batch (per-row canonical hash + Ed25519 sign + ward.db write), the
// 4-10s LoopWatchdog block (2026-10-24). Now: slices of CHUNK_SIZE, setImmediate yield between
// them. Batches are SERIALIZED through one tail promise so a later request's witness calls can
// never interleave into an earlier batch: WARD chain order stays arrival order, in-batch order
// unchanged. Never rejects (fire-and-forget; fn owns its own error handling).
const WITNESS_CHUNK_SIZE = 100;
let witnessTail = Promise.resolve();

function runSerializedChunks(items, applyChunk, { chunkSize = WITNESS_CHUNK_SIZE, yieldFn } = {}) {
  const doYield = yieldFn || (() => new Promise((r) => setImmediate(r)));
  const job = async () => {
    for (let i = 0; i < items.length; i += chunkSize) {
      try { applyChunk(items.slice(i, i + chunkSize)); } catch (_) { /* fn is fail-soft; keep going */ }
      if (i + chunkSize < items.length) await doYield();
    }
  };
  const run = witnessTail.then(job, job);
  witnessTail = run.catch(() => {});
  return run;
}

module.exports = { runChunked, runSerializedChunks, DEFAULT_CHUNK_SIZE, WITNESS_CHUNK_SIZE };
