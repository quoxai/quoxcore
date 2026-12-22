/**
 * WARD Store — SQLite storage for chains, entries, and tips.
 * Schema per CHAIN_STRUCTURE.md §2.1
 */

import Database from 'better-sqlite3';
import { genesisHash, chainHashForEntry } from './crypto.js';

let db = null;

// Page cache / mmap sizing. ward.db is multi-GB with random-key unique
// indexes; the better-sqlite3 default 16 MB cache makes every append do
// several random reads. Negative cache_size = KiB.
export const WARD_CACHE_SIZE_KIB = -262144; // 256 MB
export const WARD_MMAP_SIZE = 1073741824; // 1 GB

// Prepared statements are compiled once per db handle (appendEntry used to
// re-prepare on every call, synchronously, on the collector main thread).
let _stmtDb = null;
const _stmts = new Map();
function prep(sql) {
  const d = rawDb();
  if (_stmtDb !== d) {
    _stmts.clear();
    _stmtDb = d;
  }
  let st = _stmts.get(sql);
  if (!st) {
    st = d.prepare(sql);
    _stmts.set(sql, st);
  }
  return st;
}

/**
 * Initialise the WARD SQLite database.
 * @param {string} dbPath - Path to SQLite file
 * @returns {Database} The database instance
 */
export function initWardStore(dbPath, { autoBackfill = true } = {}) {
  // Re-init without a close: write whatever the old handle accepted before it is replaced.
  dropQueueBeforeReopen();
  hookProcessExit();
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma(`cache_size = ${WARD_CACHE_SIZE_KIB}`);
  db.pragma(`mmap_size = ${WARD_MMAP_SIZE}`);
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS ward_entries (
      ward_entry_id   TEXT PRIMARY KEY,
      chain_id        TEXT NOT NULL,
      seq             INTEGER NOT NULL,
      witnessed_at    TEXT NOT NULL,
      source_kind     TEXT NOT NULL CHECK (source_kind IN ('AEE','AOCL','VOLT','WARD','EXTERNAL')),
      source_id       TEXT NOT NULL,
      payload_hash    TEXT NOT NULL,
      prev_chain_hash TEXT NOT NULL,
      chain_hash      TEXT NOT NULL,
      issuer_id       TEXT NOT NULL,
      ward_version    TEXT NOT NULL DEFAULT '0.1',
      source_ts       TEXT,
      tags            TEXT,
      sig             TEXT,
      org_id          TEXT,
      UNIQUE(chain_id, seq),
      UNIQUE(chain_id, source_kind, source_id)
    );

    CREATE INDEX IF NOT EXISTS idx_ward_entries_chain ON ward_entries(chain_id, seq);
    CREATE INDEX IF NOT EXISTS idx_ward_entries_source ON ward_entries(source_kind, source_id);

    CREATE TABLE IF NOT EXISTS ward_chains (
      chain_id        TEXT PRIMARY KEY,
      genesis_hash    TEXT NOT NULL,
      scope           TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      entry_count     INTEGER NOT NULL DEFAULT 0,
      head_seq        INTEGER NOT NULL DEFAULT 0,
      head_chain_hash TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','sealed','archived'))
    );

    CREATE TABLE IF NOT EXISTS ward_tips (
      tip_id          TEXT PRIMARY KEY,
      chain_id        TEXT NOT NULL REFERENCES ward_chains(chain_id),
      tip_seq         INTEGER NOT NULL,
      tip_chain_hash  TEXT NOT NULL,
      entry_count     INTEGER NOT NULL,
      created_at      TEXT NOT NULL,
      sig             TEXT,
      key_id          TEXT,
      sink_ref        TEXT,
      notes           TEXT,
      tsr             TEXT,
      ots             TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ward_tips_chain ON ward_tips(chain_id, tip_seq);
  `);

  // AUDIT-REAL #3: `tsr` (base64 RFC 3161 timestamp receipt DER, from the
  // `tsa` sink) added post-launch. WARD has no file-based versioned
  // migration runner of its own (unlike services/collector/lib/
  // runMigrations.js) — the schema here is owned entirely by
  // `CREATE TABLE IF NOT EXISTS` above, so pre-existing on-disk databases
  // never see new columns added to that DDL. Apply the same idempotent,
  // tolerated-no-op pattern collector's runMigrations.js uses for exactly
  // this SQLite limitation (no `ADD COLUMN IF NOT EXISTS`): try the ALTER,
  // swallow only "duplicate column name" (already-migrated DB), and let any
  // other error propagate loudly.
  try {
    db.exec('ALTER TABLE ward_tips ADD COLUMN tsr TEXT');
  } catch (err) {
    if (!/duplicate column name/i.test(err.message)) throw err;
  }

  // TRUST-LAYER-PQC: `ots` (base64 of the PENDING OpenTimestamps .ots file from the `ots` sink; upgraded to a
  // Bitcoin attestation at verify time by the reference client). Same tolerated-no-op ALTER as `tsr` above.
  try {
    db.exec('ALTER TABLE ward_tips ADD COLUMN ots TEXT');
  } catch (err) {
    if (!/duplicate column name/i.test(err.message)) throw err;
  }

  // FND_01M85RQW698NNFTKPZFB4V3TRC: per-tip publish accounting for the publish backfill (lib/tipPublish.js).
  // publish_attempts counts failed publishes, publish_last_error keeps the reason, publish_next_at is the
  // earliest retry, publish_retired_at marks a tip the backfill stopped retrying. Same tolerated-no-op ALTER.
  for (const col of [
    'publish_attempts INTEGER NOT NULL DEFAULT 0',
    'publish_last_error TEXT',
    'publish_next_at TEXT',
    'publish_retired_at TEXT',
  ]) {
    try {
      db.exec(`ALTER TABLE ward_tips ADD COLUMN ${col}`);
    } catch (err) {
      if (!/duplicate column name/i.test(err.message)) throw err;
    }
  }
  // No index for the backfill: its due scan walks each chain's newest tips through idx_ward_tips_chain, so boot
  // never builds an index over the whole tips table (a CREATE INDEX here is a full scan on the collector main
  // thread). Forward migration: drop the partial indexes an earlier cut of this branch created.
  db.exec('DROP INDEX IF EXISTS idx_ward_tips_unpublished');
  db.exec('DROP INDEX IF EXISTS idx_ward_tips_unanchored');
  db.exec('DROP INDEX IF EXISTS idx_ward_tips_publish_retired');

  // ORG-VIEW-SCOPE: `org_id` (nullable) added post-launch so a witnessed
  // count can be VIEW-scoped per org without partitioning the chain itself
  // (the chain/seq/hash linkage stays global — org_id is a row attribute
  // only). Same idempotent tolerated-no-op ALTER pattern as `tsr` above:
  // the column is already in the CREATE TABLE IF NOT EXISTS DDL for brand
  // new DBs, so this ALTER is a no-op there (swallowed as "duplicate column
  // name"); for pre-existing on-disk DBs it actually adds the column.
  try {
    db.exec('ALTER TABLE ward_entries ADD COLUMN org_id TEXT');
  } catch (err) {
    if (!/duplicate column name/i.test(err.message)) throw err;
  }
  // Safe to create unconditionally after the ALTER above — org_id exists
  // on every DB by this point (new or migrated), and IF NOT EXISTS makes
  // this idempotent across restarts.
  db.exec('CREATE INDEX IF NOT EXISTS idx_ward_entries_org ON ward_entries(org_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_ward_chains_created ON ward_chains(created_at)');

  // INCIDENT quox#700: status-bar probes (/ward/stats) re-counted the whole
  // ward_entries / ward_tips tables per call (COUNT(*) is O(n) in SQLite, even
  // over an index). Counts are now maintained by triggers in a tiny counter
  // table, so reads are O(#orgs). Keys: 'entries:<org_id>' ('entries:' for
  // untagged legacy rows) and 'tips'. Backfilled once, when the table is first
  // created on an existing database.
  const hadCounts = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ward_counts'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS ward_counts (k TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS trg_ward_counts_entry_ins AFTER INSERT ON ward_entries BEGIN
      INSERT INTO ward_counts (k, n) VALUES ('entries:' || COALESCE(NEW.org_id, ''), 1)
      ON CONFLICT(k) DO UPDATE SET n = n + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ward_counts_entry_del AFTER DELETE ON ward_entries BEGIN
      UPDATE ward_counts SET n = n - 1 WHERE k = 'entries:' || COALESCE(OLD.org_id, '');
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ward_counts_entry_org AFTER UPDATE OF org_id ON ward_entries
      WHEN COALESCE(OLD.org_id, '') <> COALESCE(NEW.org_id, '') BEGIN
      UPDATE ward_counts SET n = n - 1 WHERE k = 'entries:' || COALESCE(OLD.org_id, '');
      INSERT INTO ward_counts (k, n) VALUES ('entries:' || COALESCE(NEW.org_id, ''), 1)
      ON CONFLICT(k) DO UPDATE SET n = n + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ward_counts_tip_ins AFTER INSERT ON ward_tips BEGIN
      INSERT INTO ward_counts (k, n) VALUES ('tips', 1) ON CONFLICT(k) DO UPDATE SET n = n + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_ward_counts_tip_del AFTER DELETE ON ward_tips BEGIN
      UPDATE ward_counts SET n = n - 1 WHERE k = 'tips';
    END;
  `);
  if (!hadCounts) {
    db.exec(`
      INSERT OR REPLACE INTO ward_counts (k, n)
        SELECT 'entries:' || COALESCE(org_id, ''), COUNT(*) FROM ward_entries GROUP BY org_id;
      INSERT OR REPLACE INTO ward_counts (k, n)
        SELECT 'tips', COUNT(*) FROM ward_tips HAVING COUNT(*) > 0;
    `);
  }

  // FND_01M8Q0PCFS3WCRQWM2W0BCR06A: every stuck in-flight tip publish released by lib/tipPublish.js is a durable
  // row here, so "zero releases for 7 days" survives a restart (the per-process counter does not). The one-row
  // since table records when the event log first existed, so a reader knows how long the window really is.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ward_tip_publish_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tip_id TEXT, chain_id TEXT, tip_seq INTEGER,
      event TEXT NOT NULL, reason TEXT, at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ward_tip_publish_events_at ON ward_tip_publish_events(event, at);
    CREATE TABLE IF NOT EXISTS ward_tip_publish_events_since (id INTEGER PRIMARY KEY CHECK (id = 1), since TEXT NOT NULL);
  `);
  db.prepare('INSERT OR IGNORE INTO ward_tip_publish_events_since (id, since) VALUES (1, ?)').run(new Date().toISOString());

  initSourceCounts(db);
  if (autoBackfill) startSourceCountsBackfill();

  return db;
}

/** FND_01M8Q0PCFS3WCRQWM2W0BCR06A: append one tip publish event (e.g. 'stuck_released'). Throws on failure. */
export function recordTipPublishEvent({ tip_id = null, chain_id = null, tip_seq = null, event, reason = null, at }) {
  prep('INSERT INTO ward_tip_publish_events (tip_id, chain_id, tip_seq, event, reason, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(tip_id, chain_id, Number.isInteger(tip_seq) ? tip_seq : null, event, reason, at);
}

/**
 * Durable stuck-release numbers for /health: total, last time, count in the last 7 days, and since (when the event
 * log first existed). Throws when the table cannot be read.
 */
export function getTipPublishEventStats({ now = Date.now(), event = 'stuck_released' } = {}) {
  const cutoff = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const agg = prep('SELECT COUNT(*) AS total, MAX(at) AS last_at, SUM(at >= ?) AS d7 FROM ward_tip_publish_events WHERE event = ?').get(cutoff, event);
  const since = prep('SELECT since FROM ward_tip_publish_events_since WHERE id = 1').get();
  return {
    stuck_released_total: agg.total,
    stuck_released_last_at: agg.last_at || null,
    stuck_released_7d: agg.d7 || 0,
    stuck_released_since: since ? since.since : null,
  };
}

/**
 * VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5: open an EXISTING WARD database read-only, with no schema work,
 * triggers or backfill. Used by the verify worker thread (lib/verifyWorker.js), which runs the same
 * verifyChain() code off the collector main thread on its own connection.
 */
export function openWardStoreReadOnly(dbPath) {
  dropQueueBeforeReopen();
  db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma(`cache_size = ${WARD_CACHE_SIZE_KIB}`);
  db.pragma(`mmap_size = ${WARD_MMAP_SIZE}`);
  return db;
}

// 2026-11-06 collector freeze: GET /ward/source-breakdown ran a synchronous
// `COUNT(*) ... GROUP BY source_kind` over every ward_entries row on the
// collector main thread (~140 s on the live ledger). The breakdown now reads
// ward_source_counts, a (chain_id, source_kind, org_id) rollup kept exact by
// triggers. A database that already holds rows when the rollup is created is
// backfilled in bounded rowid chunks (backfillSourceCountsStep), time-sliced
// off the request path, never in one boot-time scan. ward_source_backfill
// holds the frozen high-water rowid (hi) and the scan cursor (scanned): rows in
// (scanned, hi] belong to the backfill, every other row to the triggers, so a
// write landing mid-backfill is counted exactly once.
const SRC_IN_SCOPE = (ref) => `(SELECT ${ref}.rowid > hi OR ${ref}.rowid <= scanned FROM ward_source_backfill WHERE id = 1)`;
function initSourceCounts(d) {
  const hadSrc = !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ward_source_backfill'").get();
  if (hadSrc) return;
  d.transaction(() => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS ward_source_counts (
        chain_id TEXT NOT NULL, source_kind TEXT NOT NULL, org_id TEXT NOT NULL, n INTEGER NOT NULL,
        PRIMARY KEY (chain_id, source_kind, org_id)
      ) WITHOUT ROWID;
      CREATE TABLE ward_source_backfill (id INTEGER PRIMARY KEY CHECK (id = 1), hi INTEGER NOT NULL, scanned INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS trg_ward_src_ins AFTER INSERT ON ward_entries WHEN ${SRC_IN_SCOPE('NEW')} BEGIN
        INSERT INTO ward_source_counts (chain_id, source_kind, org_id, n) VALUES (NEW.chain_id, NEW.source_kind, COALESCE(NEW.org_id, ''), 1)
        ON CONFLICT(chain_id, source_kind, org_id) DO UPDATE SET n = n + 1;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_ward_src_del AFTER DELETE ON ward_entries WHEN ${SRC_IN_SCOPE('OLD')} BEGIN
        UPDATE ward_source_counts SET n = n - 1
          WHERE chain_id = OLD.chain_id AND source_kind = OLD.source_kind AND org_id = COALESCE(OLD.org_id, '');
      END;
      CREATE TRIGGER IF NOT EXISTS trg_ward_src_upd AFTER UPDATE OF chain_id, source_kind, org_id ON ward_entries
        WHEN ${SRC_IN_SCOPE('OLD')} AND (OLD.chain_id <> NEW.chain_id OR OLD.source_kind <> NEW.source_kind
          OR COALESCE(OLD.org_id, '') <> COALESCE(NEW.org_id, '')) BEGIN
        UPDATE ward_source_counts SET n = n - 1
          WHERE chain_id = OLD.chain_id AND source_kind = OLD.source_kind AND org_id = COALESCE(OLD.org_id, '');
        INSERT INTO ward_source_counts (chain_id, source_kind, org_id, n) VALUES (NEW.chain_id, NEW.source_kind, COALESCE(NEW.org_id, ''), 1)
        ON CONFLICT(chain_id, source_kind, org_id) DO UPDATE SET n = n + 1;
      END;
    `);
    // MAX(rowid) is an O(log n) b-tree seek, not a scan.
    const hi = d.prepare('SELECT COALESCE(MAX(rowid), 0) AS hi FROM ward_entries').get().hi;
    d.prepare('INSERT INTO ward_source_backfill (id, hi, scanned) VALUES (1, ?, 0)').run(hi);
  })();
}

/** Progress of the one-time rollup backfill: { scanned, hi, done }. */
export function getSourceBackfillProgress() {
  const r = prep('SELECT hi, scanned FROM ward_source_backfill WHERE id = 1').get();
  if (!r) return { scanned: 0, hi: 0, done: false };
  return { scanned: r.scanned, hi: r.hi, done: r.scanned >= r.hi };
}

/** True once ward_source_counts is exact (backfill finished). */
export function sourceBreakdownReady() {
  return getSourceBackfillProgress().done;
}

/**
 * Fold at most `maxRows` rowids of pre-existing ward_entries into the rollup,
 * atomically with the cursor advance. A rowid range scan, bounded per call.
 */
export function backfillSourceCountsStep(maxRows = 5000) {
  const d = rawDb();
  return d.transaction(() => {
    const p = getSourceBackfillProgress();
    if (p.done) return p;
    const upper = Math.min(p.hi, p.scanned + Math.max(1, maxRows));
    // Plain rowid-range read, aggregated in JS. A SQL GROUP BY here lets the planner pick
    // idx_ward_entries_chain to satisfy the grouping and walk the WHOLE index filtering on rowid
    // (measured: one 5000-row step took 17.9 s on a 2M-row ledger). This form can only plan as a
    // rowid range on the table b-tree.
    const agg = new Map();
    for (const r of prep('SELECT chain_id, source_kind, org_id FROM ward_entries WHERE rowid > ? AND rowid <= ?').iterate(p.scanned, upper)) {
      const k = `${r.chain_id}\u0000${r.source_kind}\u0000${r.org_id ?? ''}`;
      agg.set(k, (agg.get(k) || 0) + 1);
    }
    const up = prep(`INSERT INTO ward_source_counts (chain_id, source_kind, org_id, n) VALUES (?, ?, ?, ?)
      ON CONFLICT(chain_id, source_kind, org_id) DO UPDATE SET n = n + excluded.n`);
    for (const [k, c] of agg) { const [chain, kind, org] = k.split('\u0000'); up.run(chain, kind, org, c); }
    prep('UPDATE ward_source_backfill SET scanned = ? WHERE id = 1').run(upper);
    return { scanned: upper, hi: p.hi, done: upper >= p.hi };
  })();
}

// Time-sliced driver: ~15 ms of backfill per tick, then yield the event loop for 50 ms.
// Failure accounting + capped backoff + retirement after repeated failures;
// progress is durable (the cursor), so a restart resumes and never redoes work.
const SRC_TICK_BUDGET_MS = 15;
const SRC_TICK_GAP_MS = 50;
const SRC_MAX_FAILURES = 20;
export function startSourceCountsBackfill({ startDelayMs = 15000 } = {}) {
  const myDb = db;
  if (!myDb || sourceBreakdownReady()) return;
  let failures = 0;
  const schedule = (ms) => { const t = setTimeout(tick, ms); if (t.unref) t.unref(); };
  function tick() {
    if (db !== myDb) return; // store closed or re-opened: this driver retires
    try {
      const t0 = Date.now();
      let r;
      do { r = backfillSourceCountsStep(2000); } while (!r.done && Date.now() - t0 < SRC_TICK_BUDGET_MS);
      failures = 0;
      if (r.done) { console.log(`[WARD] source-breakdown rollup backfill complete (${r.hi} rowids)`); return; }
      schedule(SRC_TICK_GAP_MS);
    } catch (err) {
      failures++;
      console.warn(`[WARD] source-breakdown rollup backfill failed (${failures}/${SRC_MAX_FAILURES}): ${err.message}`);
      if (failures >= SRC_MAX_FAILURES) { console.warn('[WARD] source-breakdown rollup backfill retired after repeated failures'); return; }
      schedule(Math.min(60000, 1000 * 2 ** failures));
    }
  }
  console.log(`[WARD] source-breakdown rollup backfill scheduled (${JSON.stringify(getSourceBackfillProgress())})`);
  schedule(startDelayMs);
}

/**
 * Breakdown of witnessed entries by source_kind from the rollup, or null while
 * the backfill is still running. Org scope is the same as before: an org sees
 * its own tagged rows plus untagged legacy rows (org_id ''); no org = all rows.
 */
export function getSourceBreakdown({ chainId = null, orgId = null } = {}) {
  flushPendingEntries();
  if (!sourceBreakdownReady()) return null;
  const where = []; const params = [];
  if (chainId) { where.push('chain_id = ?'); params.push(chainId); }
  if (orgId) { where.push("org_id IN (?, '')"); params.push(orgId); }
  // VULCAN FND_01M786XG5S4PXGMY9TXKYRZZ7W: with no chain named, an org's breakdown never counts another org's
  // plugin chain (ward:plugin/<p>/org/<org>[/...]), whose untagged rows would otherwise read as this org's.
  if (orgId && !chainId) {
    where.push("(chain_id NOT LIKE 'ward:plugin/%' OR chain_id = 'ward:plugin/' || substr(chain_id, 13, instr(substr(chain_id, 13), '/') - 1) || '/org/' || ? OR chain_id LIKE 'ward:plugin/' || substr(chain_id, 13, instr(substr(chain_id, 13), '/') - 1) || '/org/' || ? || '/%')");
    params.push(orgId, orgId);
  }
  const sql = 'SELECT source_kind, SUM(n) AS count FROM ward_source_counts'
    + (where.length ? ' WHERE ' + where.join(' AND ') : '')
    + ' GROUP BY source_kind HAVING SUM(n) > 0 ORDER BY count DESC';
  return prep(sql).all(...params);
}

/**
 * Get the database instance (must call initWardStore first).
 * Group commit: an outside caller taking the raw handle (API routes, the verify route before it
 * hands the file to the worker thread) must see every accepted append, so this flushes first.
 */
export function getDb() {
  const d = rawDb();
  flushPendingEntries();
  return d;
}

function rawDb() {
  if (!db) throw new Error('WARD store not initialised — call initWardStore() first');
  return db;
}

/**
 * Close the database. Every accepted append is written first.
 */
export function closeWardStore() {
  if (db) {
    if (_queue.length) {
      flushPendingEntries({ force: true });
      if (_queue.length) {
        console.error(`[WARD] closing with ${_queue.length} witnessed entries that could not be written: ${_qstats.lastError}`);
      }
    }
    resetQueueState();
    db.close();
    db = null;
    _stmts.clear();
    _stmtDb = null;
  }
}

// --- Chain operations ---

const _createChain = () => prep(`
  INSERT INTO ward_chains (chain_id, genesis_hash, scope, created_at, entry_count, head_seq, head_chain_hash)
  VALUES (?, ?, ?, ?, 0, 0, ?)
`);

const _getChain = () => prep('SELECT * FROM ward_chains WHERE chain_id = ?');

const _updateChainHead = () => prep(`
  UPDATE ward_chains SET entry_count = ?, head_seq = ?, head_chain_hash = ? WHERE chain_id = ?
`);

/**
 * Create a new chain. CHAIN_STRUCTURE §3.2
 */
export function createChain(chainId, scope) {
  const genesis = genesisHash(chainId);
  const now = new Date().toISOString();
  _createChain().run(chainId, genesis, scope, now, genesis);
  return { chain_id: chainId, genesis_hash: genesis, scope, created_at: now, entry_count: 0, head_seq: 0, head_chain_hash: genesis, status: 'active' };
}

/**
 * Get a chain descriptor, optionally auto-creating it.
 */
export function getChain(chainId, { autoCreate = false, scope = '' } = {}) {
  flushPendingEntries();
  let chain = _getChain().get(chainId);
  if (!chain && autoCreate) {
    chain = createChain(chainId, scope);
  }
  return chain || null;
}

// --- Entry operations ---

const _insertEntry = () => prep(`
  INSERT INTO ward_entries (ward_entry_id, chain_id, seq, witnessed_at, source_kind, source_id, payload_hash, prev_chain_hash, chain_hash, issuer_id, ward_version, source_ts, tags, sig, org_id)
  VALUES (@ward_entry_id, @chain_id, @seq, @witnessed_at, @source_kind, @source_id, @payload_hash, @prev_chain_hash, @chain_hash, @issuer_id, @ward_version, @source_ts, @tags, @sig, @org_id)
`);

const _getEntry = () => prep('SELECT * FROM ward_entries WHERE ward_entry_id = ?');

const _getEntryBySeq = () => prep('SELECT * FROM ward_entries WHERE chain_id = ? AND seq = ?');

const _getEntries = () => prep('SELECT * FROM ward_entries WHERE chain_id = ? ORDER BY seq ASC');

const _getEntriesRange = () => prep('SELECT * FROM ward_entries WHERE chain_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC');

const _checkDuplicate = () => prep('SELECT 1 FROM ward_entries WHERE chain_id = ? AND source_kind = ? AND source_id = ?');

// WARD-RECEIPT-GAP: look an entry up by the same (chain_id, source_kind,
// source_id) triple the UNIQUE constraint enforces, so a caller holding a
// source event (e.g. a VOLT bundle_id) can find its witness receipt after
// the fact instead of only being able to append. Uses idx_ward_entries_source.
const _getEntryBySource = () => prep('SELECT * FROM ward_entries WHERE chain_id = ? AND source_kind = ? AND source_id = ?');

/**
 * Append an entry to a chain. Returns the entry or null if duplicate.
 * SPEC §11.2, §6.3 uniqueness constraint
 */
export function appendEntry(entry) {
  const d = getDb(); // flushes queued entries first, so a caller-computed seq lands after them
  // Use a transaction for atomicity (seq assignment + insert + chain update)
  const txn = d.transaction(() => {
    // Check uniqueness
    if (_checkDuplicate().get(entry.chain_id, entry.source_kind, entry.source_id)) {
      return null; // duplicate — expected on retry, not an error
    }
    _insertEntry().run({
      ...entry,
      tags: entry.tags ? JSON.stringify(entry.tags) : null,
      sig: entry.sig || null,
      source_ts: entry.source_ts || null,
      // ORG-VIEW-SCOPE: nullable attribute/tag on the row only — never
      // fabricated. The chain_id/seq/hash linkage above is untouched, so
      // the witness chain stays a single global append-only ledger.
      org_id: entry.org_id || null
    });
    _updateChainHead().run(entry.seq, entry.seq, entry.chain_hash, entry.chain_id);
    _headVersions.set(entry.chain_id, entry.ward_version || '0.1');
    return entry;
  });
  return txn();
}

export function getEntry(entryId) {
  flushPendingEntries();
  return _getEntry().get(entryId) || null;
}

export function getEntryBySeq(chainId, seq) {
  flushPendingEntries();
  return _getEntryBySeq().get(chainId, seq) || null;
}

/**
 * WARD-RECEIPT-GAP: fetch the witness entry for a source event by its
 * (chain_id, source_kind, source_id) triple. Read-back counterpart to
 * appendEntry's duplicate check — lets a caller (e.g. the AEE bundle
 * export route) prove a VOLT bundle was actually witnessed instead of
 * trusting a field nothing ever wrote onto the bundle JSON.
 */
export function getEntryBySource(chainId, sourceKind, sourceId) {
  flushPendingEntries();
  return _getEntryBySource().get(chainId, sourceKind, sourceId) || null;
}

/**
 * #622: find a witness entry by (source_kind, source_id) WITHOUT knowing its
 * chain. An auditor holding only an AEE envelope id (from `quox aee get`) has
 * no chain id to pass — the idx_ward_entries_source index is not chain-scoped,
 * so this resolves the chain for them. Returns the single entry (source ids are
 * effectively unique across the ledger; LIMIT 1 by chain_id for determinism).
 */
export function getEntryBySourceAnyChain(sourceKind, sourceId) {
  return getDb().prepare(
    'SELECT * FROM ward_entries WHERE source_kind = ? AND source_id = ? ORDER BY chain_id ASC LIMIT 1'
  ).get(sourceKind, sourceId) || null;
}

export function getEntries(chainId) {
  flushPendingEntries();
  return _getEntries().all(chainId);
}

export function getEntriesRange(chainId, fromSeq, toSeq) {
  flushPendingEntries();
  return _getEntriesRange().all(chainId, fromSeq, toSeq);
}

// --- Group commit (VULCAN 2026-11-13) ---
//
// Live profile: ~14.6 s of 92 s of collector main-thread time was appendEntry, one implicit
// transaction (one fsync) per witness; with the host write cache off a commit costs ~150 ms.
// witness() still computes seq / prev hash / chain hash SYNCHRONOUSLY from an in-memory head
// (seeded from ward_chains), so every caller keeps its return value. Only the INSERTs are
// deferred: they are written in acceptance order, in ONE transaction, on the next setImmediate
// or as soon as WARD_APPEND_FLUSH_CAP entries are queued. Every read path (getChain, getEntries*,
// getEntry*, getStats, getDb, ...) flushes first, so a read always sees every accepted append.
// closeWardStore() and process 'exit' flush too. Crash window: FIRE-AND-FORGET entries accepted in
// the current tick (at most WARD_APPEND_FLUSH_CAP) are lost if the process dies before the tick
// ends. A caller that hands out a receipt passes durable:true to witness(), which flushes the
// queue (its own entry included) before returning, so a receipt only ever names a committed row.
//
// Bounded: at WARD_APPEND_QUEUE_MAX queued entries (a flush failing and backing off), the next
// append forces a synchronous flush (backpressure). If that flush fails too the append is refused
// (enqueueEntry throws, witness() counts an error, stats.refused counts it) instead of growing.
//
// A failed flush keeps the queue intact and in order, is counted apart from witness errors
// (getAppendQueueStats), and is retried by a timer with capped backoff. A head that moved under
// us (another connection appended) is detected inside the flush transaction and the queued
// entries are re-linked onto it (seq/prev/hash recomputed, counted as `rebased`), never forked.
export const WARD_APPEND_FLUSH_CAP = 200;
export const WARD_APPEND_QUEUE_MAX = 2000;
const RETRY_BASE_MS = 100;
const RETRY_MAX_MS = 30000;

const _queue = [];
const _pendingKeys = new Set();
const _heads = new Map(); // chain_id -> chain row with the in-memory head (only while entries are queued)
let _flushScheduled = false;
let _flushing = false;
let _retryTimer = null;
let _exitHooked = false;
const _qstats = {
  flushes: 0, flushed: 0, flushFailures: 0, consecutiveFailures: 0,
  lastError: null, lastFailureAt: null, rebased: 0, skippedDuplicates: 0,
  backpressureFlushes: 0, refused: 0,
};

const pendingKey = (chainId, kind, sourceId) => `${chainId}\u0000${kind}\u0000${sourceId}`;

function hookProcessExit() {
  if (_exitHooked) return;
  _exitHooked = true;
  process.on('exit', () => {
    try {
      if (db && _queue.length) flushPendingEntries({ force: true });
      if (_queue.length) console.error(`[WARD] exiting with ${_queue.length} witnessed entries unwritten: ${_qstats.lastError}`);
    } catch { /* exiting */ }
  });
}

// The queue and in-memory heads belong to the CURRENT handle. Flush them to it before a new handle
// replaces it; if that fails they are dropped (logged), never carried onto a handle that may be a
// different file.
function dropQueueBeforeReopen() {
  if (db && _queue.length) flushPendingEntries({ force: true });
  if (_queue.length) {
    console.error(`[WARD] store re-opened with ${_queue.length} witnessed entries that could not be written to the previous handle; dropped: ${_qstats.lastError}`);
  }
  resetQueueState();
}

function resetQueueState() {
  _queue.length = 0;
  _pendingKeys.clear();
  _heads.clear();
  _headVersions.clear();
  _flushScheduled = false;
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
}

/**
 * The chain descriptor as appends see it: the in-memory head when entries for the chain are
 * queued, else the stored row. Never flushes (the witness hot path calls this per append).
 */
export function getChainHead(chainId, { autoCreate = false, scope = '' } = {}) {
  const h = _heads.get(chainId);
  if (h) return h;
  let chain = _getChain().get(chainId);
  if (!chain && autoCreate) chain = createChain(chainId, scope);
  return chain || null;
}

// TRUST-LAYER P1: chain_id -> ward_version of the stored head entry, so the
// witness hot path does not query the head row on every append. Belongs to the
// current handle (cleared with the queue state); a head written by ANOTHER
// connection is re-checked on the group-commit re-link (writeQueue).
const _headVersions = new Map();
const _headVersionStmt = () => prep('SELECT ward_version FROM ward_entries WHERE chain_id = ? ORDER BY seq DESC LIMIT 1');

/** ward_version of the chain's head entry (queued or stored), or null for an empty or unknown chain. */
export function getChainHeadWardVersion(chainId) {
  const h = _heads.get(chainId);
  if (h && h.head_ward_version) return h.head_ward_version;
  if (_headVersions.has(chainId)) return _headVersions.get(chainId);
  rawDb();
  const row = _headVersionStmt().get(chainId);
  const v = row ? row.ward_version : null;
  if (v) _headVersions.set(chainId, v);
  return v;
}

/**
 * Accept an entry whose seq / prev_chain_hash / chain_hash the caller computed from
 * getChainHead(). Returns the entry, or null when (chain, source) is already witnessed or queued.
 * The row is written by the next flush.
 */
export function enqueueEntry(entry) {
  rawDb();
  const k = pendingKey(entry.chain_id, entry.source_kind, entry.source_id);
  if (_pendingKeys.has(k)) return null;
  if (_checkDuplicate().get(entry.chain_id, entry.source_kind, entry.source_id)) return null;
  if (_queue.length >= WARD_APPEND_QUEUE_MAX) {
    _qstats.backpressureFlushes++;
    flushPendingEntries({ force: true });
    if (_queue.length >= WARD_APPEND_QUEUE_MAX) {
      _qstats.refused++;
      throw new Error(`WARD append queue full (${_queue.length} entries unwritten: ${_qstats.lastError}); append refused`);
    }
  }
  const base = _heads.get(entry.chain_id) || _getChain().get(entry.chain_id) || { chain_id: entry.chain_id, status: 'active' };
  _queue.push(entry);
  _pendingKeys.add(k);
  _heads.set(entry.chain_id, { ...base, head_seq: entry.seq, head_chain_hash: entry.chain_hash, entry_count: entry.seq, head_ward_version: entry.ward_version });
  if (_queue.length >= WARD_APPEND_FLUSH_CAP && !_retryTimer) flushPendingEntries();
  else scheduleFlush();
  return entry;
}

function scheduleFlush() {
  if (_flushScheduled || _retryTimer) return;
  _flushScheduled = true;
  setImmediate(() => { _flushScheduled = false; flushPendingEntries(); });
}

function scheduleRetry() {
  if (_retryTimer) return;
  const ms = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(_qstats.consecutiveFailures, 20));
  _retryTimer = setTimeout(() => { _retryTimer = null; flushPendingEntries({ force: true }); }, ms);
  if (_retryTimer.unref) _retryTimer.unref(); // process 'exit' flushes whatever is left
}

function writeQueue(d) {
  const batch = _queue.slice();
  let rebased = 0;
  let skipped = 0;
  d.transaction(() => {
    const heads = new Map();
    for (const e of batch) {
      let h = heads.get(e.chain_id);
      if (!h) {
        const row = _getChain().get(e.chain_id);
        h = row ? { seq: row.head_seq, hash: row.head_chain_hash, dirty: false } : { seq: 0, hash: genesisHash(e.chain_id), dirty: false };
        heads.set(e.chain_id, h);
      }
      if (_checkDuplicate().get(e.chain_id, e.source_kind, e.source_id)) {
        skipped++;
        console.warn(`[WARD] queued witness ${e.source_kind}/${e.source_id} on ${e.chain_id} was already written by another connection; not written twice`);
        continue;
      }
      if (e.seq !== h.seq + 1 || e.prev_chain_hash !== h.hash) {
        e.seq = h.seq + 1;
        e.prev_chain_hash = h.hash;
        // TRUST-LAYER P1: never 0.2 then 0.1, even onto a head another connection wrote.
        const headVersion = h.version !== undefined ? h.version : ((_headVersionStmt().get(e.chain_id) || {}).ward_version || null);
        if (headVersion === '0.2') e.ward_version = '0.2';
        e.chain_hash = chainHashForEntry(e);
        rebased++;
      }
      _insertEntry().run({
        ...e,
        tags: e.tags ? JSON.stringify(e.tags) : null,
        sig: e.sig || null,
        source_ts: e.source_ts || null,
        org_id: e.org_id || null,
      });
      h.seq = e.seq;
      h.hash = e.chain_hash;
      h.version = e.ward_version;
      h.dirty = true;
      _headVersions.set(e.chain_id, e.ward_version);
    }
    for (const [chainId, h] of heads) if (h.dirty) _updateChainHead().run(h.seq, h.seq, h.hash, chainId);
  })();
  if (rebased) console.warn(`[WARD] ${rebased} queued witness entries re-linked onto a head another connection advanced`);
  _qstats.rebased += rebased;
  _qstats.skippedDuplicates += skipped;
  return batch.length - skipped;
}

/**
 * Write every queued append in one transaction. Returns the number of rows written.
 * While a failed flush is backing off only the retry timer (or force) attempts again.
 * throwOnError: re-raise after accounting (used inside wardBatch's own transaction).
 */
export function flushPendingEntries({ force = false, throwOnError = false } = {}) {
  if (!db || _queue.length === 0 || _flushing) return 0;
  if (_retryTimer && !force) return 0;
  _flushing = true;
  try {
    const n = writeQueue(db);
    _queue.length = 0;
    _pendingKeys.clear();
    _heads.clear();
    _qstats.flushes++;
    _qstats.flushed += n;
    if (_qstats.consecutiveFailures) console.log(`[WARD] append queue flushed after ${_qstats.consecutiveFailures} failed attempts`);
    _qstats.consecutiveFailures = 0;
    if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
    return n;
  } catch (err) {
    _qstats.flushFailures++;
    _qstats.consecutiveFailures++;
    _qstats.lastError = err.message;
    _qstats.lastFailureAt = new Date().toISOString();
    console.error(`[WARD] append flush failed (${_qstats.consecutiveFailures} in a row, ${_queue.length} entries kept queued in order): ${err.message}`);
    scheduleRetry();
    if (throwOnError) throw err;
    return 0;
  } finally {
    _flushing = false;
  }
}

/**
 * Drop every queued (unwritten) append and the in-memory heads. Only for a caller whose own
 * enclosing transaction rolled back (wardBatch), so the queue holds only that batch's entries.
 */
export function discardPendingEntries() {
  const n = _queue.length;
  _queue.length = 0;
  _pendingKeys.clear();
  _heads.clear();
  if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
  return n;
}

/** True while the entry is accepted but not yet committed. */
export function isEntryPending(entry) {
  return _pendingKeys.has(pendingKey(entry.chain_id, entry.source_kind, entry.source_id));
}

/** Group-commit observability: queue depth and flush failure accounting (distinct from witness errors). */
export function getAppendQueueStats() {
  return { pending: _queue.length, cap: WARD_APPEND_FLUSH_CAP, max: WARD_APPEND_QUEUE_MAX, backingOff: !!_retryTimer, ..._qstats };
}

// --- Tip operations ---

const _insertTip = () => prep(`
  INSERT INTO ward_tips (tip_id, chain_id, tip_seq, tip_chain_hash, entry_count, created_at, sig, key_id, sink_ref, notes, tsr)
  VALUES (@tip_id, @chain_id, @tip_seq, @tip_chain_hash, @entry_count, @created_at, @sig, @key_id, @sink_ref, @notes, @tsr)
`);

const _getTips = () => prep('SELECT * FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq ASC');

const _getLatestTip = () => prep('SELECT * FROM ward_tips WHERE chain_id = ? ORDER BY tip_seq DESC LIMIT 1');

const _getTipById = () => prep('SELECT * FROM ward_tips WHERE tip_id = ?');

const _updateTipReceipt = () => prep('UPDATE ward_tips SET tsr = ? WHERE tip_id = ?');
const _updateTipOts = () => prep('UPDATE ward_tips SET ots = ? WHERE tip_id = ?');

export function insertTip(tip) {
  _insertTip().run({
    ...tip,
    sig: tip.sig || null,
    key_id: tip.key_id || null,
    sink_ref: tip.sink_ref || null,
    notes: tip.notes || null,
    tsr: tip.tsr || null
  });
  return tip;
}

export function getTips(chainId) {
  return _getTips().all(chainId);
}

// ONE-BRAIN CX1: windowed reads so a bounded verify never loads the whole tip
// table (idx_ward_tips_chain covers chain_id + tip_seq).
const _getTipsInRange = () => prep('SELECT * FROM ward_tips WHERE chain_id = ? AND tip_seq BETWEEN ? AND ? ORDER BY tip_seq ASC');
const _firstTipBelow = () => prep('SELECT * FROM ward_tips WHERE chain_id = ? AND tip_seq < ? ORDER BY tip_seq ASC LIMIT 1');
const _firstTipAbove = () => prep('SELECT * FROM ward_tips WHERE chain_id = ? AND tip_seq > ? ORDER BY tip_seq ASC LIMIT 1');
const _countTipsOutside = () => prep('SELECT COUNT(*) AS n FROM ward_tips WHERE chain_id = ? AND (tip_seq < ? OR tip_seq > ?)');

export function getTipsInRange(chainId, fromSeq, toSeq) {
  return _getTipsInRange().all(chainId, fromSeq, toSeq);
}
export function firstTipBelow(chainId, seq) {
  return _firstTipBelow().get(chainId, seq) || null;
}
export function firstTipAbove(chainId, seq) {
  return _firstTipAbove().get(chainId, seq) || null;
}
export function countTipsOutside(chainId, fromSeq, toSeq) {
  return _countTipsOutside().get(chainId, fromSeq, toSeq).n;
}

export function getLatestTip(chainId) {
  return _getLatestTip().get(chainId) || null;
}

export function getTipById(tipId) {
  return _getTipById().get(tipId) || null;
}

/**
 * quox#515: the earliest SIGNED tip covering a given entry seq (tip_seq >=
 * seq). This is what a receipt reader needs to verify an individual entry:
 * entries are unsigned by design, the covering tip carries the Ed25519 sig
 * (and, when published, the RFC-3161 TSA receipt in `tsr`). Unsigned tips
 * are skipped — a tip without a sig cannot vouch for anything.
 */
export function getCoveringTip(chainId, seq) {
  return getDb().prepare(
    'SELECT * FROM ward_tips WHERE chain_id = ? AND tip_seq >= ? AND sig IS NOT NULL ORDER BY tip_seq ASC LIMIT 1'
  ).get(chainId, seq) || null;
}

/**
 * AUDIT-REAL #3: persist the RFC 3161 timestamp receipt (base64 DER)
 * returned by the `tsa` sink alongside the tip's sink_ref. Previously
 * publishToAllSinks()/hooks.js discarded tsr_base64 and kept only the
 * sink_ref string, making the receipt impossible to re-verify later.
 */
export function updateTipReceipt(tipId, tsrBase64) {
  _updateTipReceipt().run(tsrBase64, tipId);
}

/**
 * TRUST-LAYER-PQC: persist the OpenTimestamps proof (base64 of the pending .ots file) returned by the `ots` sink.
 */
export function updateTipOts(tipId, otsBase64) {
  _updateTipOts().run(otsBase64, tipId);
}

// --- Stats ---

export function getStats() {
  const d = getDb();
  const chains = d.prepare('SELECT COUNT(*) as count FROM ward_chains').get().count;
  const entries = d.prepare("SELECT COALESCE(SUM(n), 0) as count FROM ward_counts WHERE k >= 'entries:' AND k < 'entries;'").get().count;
  const tips = d.prepare("SELECT COALESCE(SUM(n), 0) as count FROM ward_counts WHERE k = 'tips'").get().count;
  return { chains, entries, tips };
}

/**
 * ORG-VIEW-SCOPE: count of ward_entries visible to a given org_id.
 * This is a DISPLAY-scoped view over the same global chain — it does not
 * partition or affect the chain/seq/hash linkage in any way. Returns 0 for
 * an org with no visible witnessed entries (never null — null is reserved
 * for "org unresolvable", handled by the caller, not this query).
 *
 * Legacy-untagged policy (owner decision 2026-07): entries witnessed before
 * the org_id column existed (or witnessed with no resolvable org context)
 * have org_id = NULL. These are treated as SHARED/VISIBLE to every org —
 * they are not some other tenant's private data, they predate tenancy
 * entirely. Only entries EXPLICITLY tagged with a *different* org_id are
 * excluded. So the count is "entries tagged with this org OR untagged
 * legacy entries" — never another org's tagged entries.
 * @param {string} orgId
 * @returns {number}
 */
export function getEntryCountByOrg(orgId) {
  if (!orgId) return 0;
  const d = getDb();
  // quox#700: maintained counters (ward_counts triggers in initWardStore), not a
  // COUNT(*) over the chain. Tagged for this org + untagged legacy ('entries:').
  return d.prepare("SELECT COALESCE(SUM(n), 0) as count FROM ward_counts WHERE k IN (?, 'entries:')").get(`entries:${orgId}`).count;
}
