/**
 * MON-GOV retention for governance_incidents: purge resolved/closed/false_positive incidents
 * older than 730 days so the operational-response table stays bounded. Open, assigned and investigating
 * incidents are never auto-purged.
 *
 * 2026-11-09: the prune was armed by setTimeout(..., 15000) after every boot and froze the collector
 * loop for ~128 s after a boot. Its one synchronous DELETE planned as SCAN governance_incidents
 * (~216k rows on a 4.5 GB volt.db; the only status index is (org_id, status)) on a saturated disk,
 * and most likely deleted nothing. Now:
 *  - a periodic tick asks decideIncidentPruneRun(): its own quiet window (01:00-02:00 UTC, before the
 *    AEE prune 02:00-04:00 and the MON-GOV baseline 04:00-06:00), a jittered 30-60 min settle after
 *    boot, failure backoff, at most once per window; state persisted in governance_incident_prune_state
 *    (lib/persistedSchedule.js), so a boot never resets or triggers it;
 *  - the delete walks rowid in bounded chunks (a rowid range seek, never a table scan), applies the
 *    status/age predicate inside each chunk, yields (paced) between chunks, and persists a rowid
 *    cursor so an interrupted or time-boxed run resumes where it stopped.
 *
 * Triad: completions (rows deleted, 0 included) and failures are recorded distinctly; failures back off
 * (30 min base, capped at 24 h); the cursor retires scanned ranges, so no range is re-walked until a full
 * pass completes. Follow-up (not done here, building it is a full scan of a live DB): an index on
 * (status, resolved_at/updated_at) would let the predicate seek instead of reading every chunk.
 */
const { createPersistedSchedule, HOUR_MS, MIN_MS, DAY_MS } = require('./persistedSchedule.js');
const { createPacedYield } = require('./bootYield.js');

const RETENTION_DAYS = 730;
const STATE_TABLE = 'governance_incident_prune_state';
const CURSOR_KEY = 'incprune_cursor_rowid';

const schedule = createPersistedSchedule({
  table: STATE_TABLE,
  keyPrefix: 'incprune_',
  window: '01:00-02:00',   // UTC, clear of the AEE prune (02:00-04:00) and the MON-GOV baseline (04:00-06:00)
  minGapMs: 20 * HOUR_MS,  // at most once per window
  backoffBaseMs: 30 * MIN_MS,
  backoffCapMs: DAY_MS,
});

const DEFAULTS = {
  ...schedule.DEFAULTS,
  chunkRows: 2000,           // rowids per chunk (a range seek on the table b-tree)
  maxRunMs: 45 * MIN_MS,     // time box per run; the cursor carries the rest to the next window
};

const CHUNK_SQL = `DELETE FROM governance_incidents
  WHERE rowid > ? AND rowid <= ?
    AND status IN ('resolved', 'closed', 'false_positive')
    AND COALESCE(resolved_at, updated_at) < ?`;

function ensureState(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
}

function readCursor(db) {
  ensureState(db);
  const r = db.prepare(`SELECT value FROM ${STATE_TABLE} WHERE key = ?`).get(CURSOR_KEY);
  const n = r ? Number(r.value) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function writeCursor(db, rowid) {
  ensureState(db);
  db.prepare(`INSERT INTO ${STATE_TABLE} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(CURSOR_KEY, String(rowid));
}

/**
 * Chunked, yielding, resumable prune. Returns { ok, complete, rows, chunks, cursor } or, on a
 * failure, { ok: false, reason, rows, chunks, cursor } (rows deleted before the failure stay deleted,
 * the cursor stays at the last finished chunk).
 */
async function pruneGovernanceIncidentsChunked(db, {
  now = Date.now(),
  retentionDays = RETENTION_DAYS,
  chunkRows = DEFAULTS.chunkRows,
  maxRunMs = DEFAULTS.maxRunMs,
  yieldFn = createPacedYield(),
  clock = Date.now,
  onChunk = null,
} = {}) {
  let rows = 0;
  let chunks = 0;
  let cursor = 0;
  try {
    const cutoff = new Date(now - retentionDays * DAY_MS).toISOString();
    const step = Math.max(1, Number(chunkRows) | 0);
    const stmt = db.prepare(CHUNK_SQL);
    cursor = readCursor(db);
    // MAX(rowid) is a b-tree edge read, not a scan. Rows inserted during the run are new, so not eligible.
    const maxRowid = db.prepare('SELECT MAX(rowid) AS m FROM governance_incidents').get().m || 0;
    if (cursor >= maxRowid) cursor = 0;
    const started = clock();
    while (cursor < maxRowid) {
      const from = cursor;
      const to = Math.min(maxRowid, from + step);
      const t0 = clock();
      rows += stmt.run(from, to, cutoff).changes;
      chunks += 1;
      cursor = to;
      writeCursor(db, cursor);
      if (onChunk) onChunk({ from, to, ms: clock() - t0 });
      if (cursor >= maxRowid) break;
      if (clock() - started >= maxRunMs) return { ok: true, complete: false, rows, chunks, cursor };
      await yieldFn();
    }
    // A full pass: the next run starts from the beginning.
    writeCursor(db, 0);
    return { ok: true, complete: true, rows, chunks, cursor: 0 };
  } catch (err) {
    return { ok: false, reason: `error: ${String(err && err.message || err).slice(0, 200)}`, rows, chunks, cursor };
  }
}

module.exports = {
  decideIncidentPruneRun: (opts) => schedule.decide(opts),
  recordIncidentPruneOutcome: (db, opts) => schedule.recordOutcome(db, opts),
  readIncidentPruneState: (db) => schedule.readState(db),
  pruneGovernanceIncidentsChunked,
  readCursor,
  CHUNK_SQL,
  RETENTION_DAYS,
  DEFAULTS,
  KEYS: { ...schedule.KEYS, cursor: CURSOR_KEY },
};
