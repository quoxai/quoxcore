'use strict';

/**
 * aeeRetentionBoundary.js: the explicit, durable AEE retention floor (AEE retention plan step 3a,
 * VULCAN gate "Reconciler boundary").
 *
 * The evidence reconciler treats a witnessed WARD entry whose AEE source is missing as out-of-retention
 * only when the entry is older than this floor. The floor lives in aee_retention_boundary
 * (migrations/aee/085) and NEVER follows the live MIN(ts) of envelopes: if old rows vanish, the floor
 * stays put, so a deletion between the floor and the new oldest row raises an incident instead of
 * passing as retention.
 *
 *   - First use with no row: freeze the current MIN(ts) (source 'frozen-min-ts'). MIN(ts) seeks idx_ts,
 *     so this is bounded on a large table. Empty envelopes table: no row, floor null.
 *   - advanceArchivedBoundary({ floorTs, manifestRef }): the ONLY way to move the floor. Refuses without a
 *     manifestRef, refuses to move backwards, records source 'archive-manifest'. Called by the archive job
 *     (a later plan step) after the archived range is sealed and its manifest witnessed.
 */

const CACHE_MS = 60 * 60 * 1000;

function createRetentionBoundary({ db, now = () => Date.now() } = {}) {
  if (!db) throw new Error('aeeRetentionBoundary: db is required');
  let cached; // undefined = not loaded; null = no boundary
  let cachedAt = 0;

  function readRow() {
    return db.prepare(
      'SELECT floor_ts, source, manifest_ref, set_at FROM aee_retention_boundary WHERE id = 1'
    ).get() || null;
  }

  function loadOrFreeze() {
    const existing = readRow();
    if (existing) return existing;
    const min = db.prepare('SELECT MIN(ts) m FROM envelopes').get();
    const floorTs = min && min.m ? min.m : null;
    if (!floorTs) return null;
    // INSERT OR IGNORE: a concurrent freeze (or an advance) that landed first wins; re-read the row.
    db.prepare(
      `INSERT OR IGNORE INTO aee_retention_boundary (id, floor_ts, source, manifest_ref, set_at)
       VALUES (1, ?, 'frozen-min-ts', NULL, ?)`
    ).run(floorTs, new Date(now()).toISOString());
    return readRow();
  }

  function getBoundary() {
    if (cached === undefined || cached === null || now() - cachedAt > CACHE_MS) {
      cached = loadOrFreeze();
      cachedAt = now();
    }
    return cached ? { ...cached } : null;
  }

  function getFloorTs() {
    const b = getBoundary();
    return b ? b.floor_ts : null;
  }

  function advanceArchivedBoundary({ floorTs, manifestRef } = {}) {
    if (typeof manifestRef !== 'string' || manifestRef.trim() === '') {
      throw new Error('advanceArchivedBoundary refused: a WARD-witnessed archive manifestRef is required');
    }
    const nextMs = typeof floorTs === 'string' ? Date.parse(floorTs) : NaN;
    if (!Number.isFinite(nextMs)) {
      throw new Error(`advanceArchivedBoundary refused: floorTs is not a timestamp (${floorTs})`);
    }
    const tx = db.transaction(() => {
      const current = loadOrFreeze();
      if (current) {
        const curMs = Date.parse(current.floor_ts);
        if (Number.isFinite(curMs) && nextMs < curMs) {
          throw new Error(`advanceArchivedBoundary refused: would move the boundary backward (${current.floor_ts} -> ${floorTs})`);
        }
      }
      db.prepare(
        `INSERT INTO aee_retention_boundary (id, floor_ts, source, manifest_ref, set_at)
         VALUES (1, ?, 'archive-manifest', ?, ?)
         ON CONFLICT (id) DO UPDATE SET floor_ts = excluded.floor_ts, source = excluded.source,
           manifest_ref = excluded.manifest_ref, set_at = excluded.set_at`
      ).run(floorTs, manifestRef, new Date(now()).toISOString());
      return readRow();
    });
    const row = tx();
    cached = row;
    cachedAt = now();
    return { ...row };
  }

  return { getBoundary, getFloorTs, advanceArchivedBoundary };
}

module.exports = { createRetentionBoundary };
