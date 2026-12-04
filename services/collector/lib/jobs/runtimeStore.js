'use strict';
/**
 * COLLECTOR-RES P0b (finding E9): LoopWatchdog lines lived only in container stdout, and every rebuild's
 * --force-recreate deleted the previous container's history, so cross-boot trends could not be measured. This store
 * keeps the last N loop blocks and job runs in collector-runtime.db on the data volume (/var/lib/quox), which a
 * rebuild keeps. Tiny indexed inserts and a count-bounded prune; it never scans.
 */
const Database = require('better-sqlite3');

// COLLECTOR-RES 2026-12-01 (feed-tick profile, proposal B): block and run records are telemetry. Written one INSERT
// at a time, each was its own transaction (its own WAL append), and on a stalled host disk recordRun alone cost 4.6 s
// of main-thread time in a 6 minute window. Records are now buffered and written in ONE transaction every
// RUNTIME_STORE_FLUSH_MS, or at once when RUNTIME_STORE_BUFFER_CAP are pending; every read flushes first, so a
// reader still sees each accepted record; close() flushes. Settings, boots and parity rows stay immediate (rare,
// and the read switch must be durable the moment it is set).
const RUNTIME_STORE_FLUSH_MS = 5000;
const RUNTIME_STORE_BUFFER_CAP = 200;
// VULCAN on a87e2f288: the block that explains a crash is the one a buffer loses. A block at or above this many
// milliseconds (the degraded threshold, the blocks `quox collector status` counts) is written at once, with
// whatever else is pending; smaller blocks and job runs stay buffered.
const RUNTIME_STORE_IMMEDIATE_BLOCK_MS = 1000;

function openRuntimeStore(dbPath, { maxBlocks = 500, maxRuns = 2000, maxBoots = 50, flushMs = RUNTIME_STORE_FLUSH_MS, bufferCap = RUNTIME_STORE_BUFFER_CAP, immediateBlockMs = RUNTIME_STORE_IMMEDIATE_BLOCK_MS, setTimeoutFn = setTimeout } = {}) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 2000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_blocks (id INTEGER PRIMARY KEY, boot_id TEXT, at INTEGER NOT NULL, ms INTEGER NOT NULL,
      in_flight TEXT, suspects TEXT, jobs TEXT);
    CREATE TABLE IF NOT EXISTS job_runs (id INTEGER PRIMARY KEY, boot_id TEXT, name TEXT NOT NULL, org_id TEXT, cls TEXT,
      started_at INTEGER NOT NULL, ms INTEGER NOT NULL, outcome TEXT NOT NULL, error TEXT);
    CREATE INDEX IF NOT EXISTS idx_job_runs_org ON job_runs(org_id, id);
    CREATE TABLE IF NOT EXISTS boots (boot_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, listening_at INTEGER,
      serving_at INTEGER, image TEXT);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER, updated_by TEXT);
    CREATE TABLE IF NOT EXISTS read_model_parity (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, at INTEGER NOT NULL,
      org_id TEXT NOT NULL, checks INTEGER NOT NULL, mismatches INTEGER NOT NULL, mismatch_corrs TEXT,
      legacy_divergence INTEGER, ms INTEGER, action TEXT, error TEXT);
  `);
  // COLLECTOR-RES P3: the per-family parity breakdown (JSON), added to stores created before it existed.
  if (!db.prepare('PRAGMA table_info(read_model_parity)').all().some((c) => c.name === 'families')) {
    db.exec('ALTER TABLE read_model_parity ADD COLUMN families TEXT');
  }
  const st = {
    block: db.prepare('INSERT INTO loop_blocks (boot_id, at, ms, in_flight, suspects, jobs) VALUES (?, ?, ?, ?, ?, ?)'),
    run: db.prepare('INSERT INTO job_runs (boot_id, name, org_id, cls, started_at, ms, outcome, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    pruneBlocks: db.prepare('DELETE FROM loop_blocks WHERE id <= (SELECT MAX(id) FROM loop_blocks) - ?'),
    pruneRuns: db.prepare('DELETE FROM job_runs WHERE id <= (SELECT MAX(id) FROM job_runs) - ?'),
    boot: db.prepare('INSERT OR REPLACE INTO boots (boot_id, started_at, image) VALUES (?, ?, ?)'),
    bootMark: db.prepare('UPDATE boots SET listening_at = COALESCE(listening_at, @listening_at), serving_at = COALESCE(serving_at, @serving_at) WHERE boot_id = @boot_id'),
    pruneBoots: db.prepare('DELETE FROM boots WHERE boot_id NOT IN (SELECT boot_id FROM boots ORDER BY started_at DESC LIMIT ?)'),
    recentBlocks: db.prepare('SELECT boot_id, at, ms, in_flight, suspects, jobs FROM loop_blocks ORDER BY id DESC LIMIT ?'),
    recentRunsAll: db.prepare('SELECT boot_id, name, org_id, cls, started_at, ms, outcome, error FROM job_runs ORDER BY id DESC LIMIT ?'),
    recentRunsOrg: db.prepare('SELECT boot_id, name, org_id, cls, started_at, ms, outcome, error FROM job_runs WHERE org_id = ? ORDER BY id DESC LIMIT ?'),
    boots: db.prepare('SELECT boot_id, started_at, listening_at, serving_at, image FROM boots ORDER BY started_at DESC LIMIT ?'),
    countBlocksSince: db.prepare('SELECT COUNT(*) AS n FROM loop_blocks WHERE at >= ? AND ms >= ?'),
    getSetting: db.prepare('SELECT value, updated_at, updated_by FROM settings WHERE key = ?'),
    setSetting: db.prepare('INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by'),
    parity: db.prepare('INSERT INTO read_model_parity (run_id, at, org_id, checks, mismatches, mismatch_corrs, legacy_divergence, ms, action, error, families) VALUES (@run_id, @at, @org_id, @checks, @mismatches, @mismatch_corrs, @legacy_divergence, @ms, @action, @error, @families)'),
    parityUpdate: db.prepare('UPDATE read_model_parity SET checks = @checks, mismatches = @mismatches, mismatch_corrs = @mismatch_corrs, legacy_divergence = @legacy_divergence, ms = @ms, action = @action, error = @error, families = @families WHERE id = @id'),
    parityRecent: db.prepare('SELECT run_id, at, org_id, checks, mismatches, mismatch_corrs, legacy_divergence, ms, action, error, families FROM read_model_parity ORDER BY id DESC LIMIT ?'),
    parityPrune: db.prepare('DELETE FROM read_model_parity WHERE id <= (SELECT MAX(id) FROM read_model_parity) - ?'),
  };
  const parityCols = (r) => ({ checks: r.checks, mismatches: r.mismatches,
    mismatch_corrs: json((r.mismatch_corrs || []).slice(0, 5)), legacy_divergence: r.legacy_divergence ?? null,
    ms: r.ms ?? null, action: r.action ?? null, error: r.error ?? null, families: Array.isArray(r.families) ? json(r.families) : null });
  let writes = 0;
  const maybePrune = () => {
    if (++writes % 50 !== 0) return;
    st.pruneBlocks.run(maxBlocks);
    st.pruneRuns.run(maxRuns);
    st.pruneBoots.run(maxBoots);
  };
  const json = (v) => (v == null ? null : JSON.stringify(v));
  const parse = (v) => { try { return v == null ? null : JSON.parse(v); } catch { return null; } };

  // The write buffer: [kind, params]. One transaction per flush; the prune counter advances per record as before.
  let pending = [];
  let flushTimer = null;
  const writeBatch = db.transaction((items) => {
    for (const [kind, params] of items) {
      if (kind === 'block') st.block.run(...params); else st.run.run(...params);
      maybePrune();
    }
  });
  const flush = () => {
    if (flushTimer) { flushTimer.clear(); flushTimer = null; }
    if (pending.length === 0) return 0;
    const items = pending; pending = [];
    try { writeBatch(items); } catch (err) { console.error(`[RuntimeStore] flush of ${items.length} record(s) failed: ${err.message}`); }
    return items.length;
  };
  const buffer = (kind, params) => {
    pending.push([kind, params]);
    if (pending.length >= bufferCap) { flush(); return; }
    if (!flushTimer) {
      const t = setTimeoutFn(() => { flushTimer = null; flush(); }, flushMs);
      flushTimer = { clear: () => { try { clearTimeout(t); } catch { /* injected timer */ } } };
      if (t && typeof t.unref === 'function') t.unref();
    }
  };

  return {
    recordBoot(bootId, startedAt, image = null) { st.boot.run(bootId, startedAt, image); st.pruneBoots.run(maxBoots); },
    markBoot(bootId, { listening_at = null, serving_at = null }) { st.bootMark.run({ boot_id: bootId, listening_at, serving_at }); },
    recordBlock(bootId, b) {
      buffer('block', [bootId, b.at, b.ms, json(b.in_flight), json(b.suspects), json(b.jobs)]);
      if (Number(b.ms) >= immediateBlockMs) flush();
    },
    recordRun(bootId, r) { buffer('run', [bootId, r.name, r.org || null, r.cls || null, r.started_at, r.ms, r.outcome, r.error || null]); },
    // Buffered records not yet written; flush() writes them now (one transaction). Reads below flush first.
    pending() { return pending.length; },
    flush,
    pragmas() { return { journal_mode: db.pragma('journal_mode', { simple: true }), synchronous: db.pragma('synchronous', { simple: true }) }; },
    recentBlocks(limit = 50) {
      flush();
      return st.recentBlocks.all(limit).map((r) => ({ ...r, in_flight: parse(r.in_flight), suspects: parse(r.suspects), jobs: parse(r.jobs) }));
    },
    // One org's runs. Fails closed: no org (undefined, null, empty, not a string) returns nothing, so a caller that
    // forgets to pass the org can never read another tenant's runs (VULCAN, P0b review 2026-11-24).
    recentRuns(limit = 50, orgId) {
      if (typeof orgId !== 'string' || orgId === '') return [];
      flush();
      return st.recentRunsOrg.all(orgId, limit);
    },
    // Every org's runs. OPERATOR / instance-admin path only; never call it on a tenant route.
    recentRunsAllOrgs(limit = 50) { flush(); return st.recentRunsAll.all(limit); },
    // Blocks carry job names with orgs and route suspects from any tenant: OPERATOR path only.
    recentBlocksAllOrgs(limit = 50) { return this.recentBlocks(limit); },
    // COLLECTOR-RES P0c: a COUNT only (no route, job or org text), so an org admin can see how many blocks there were
    // without any block record. The table is count-bounded (maxBlocks), so this never scans much.
    countBlocksSince(sinceMs, minMs = 1000) { flush(); return st.countBlocksSince.get(sinceMs, minMs).n; },
    boots(limit = 10) { return st.boots.all(limit); },
    // COLLECTOR-RES P3b: governed runtime settings (the conversation read model mode). One row per key.
    getSetting(key, dflt = null) { const r = st.getSetting.get(String(key)); return r ? r.value : dflt; },
    getSettingRecord(key) { return st.getSetting.get(String(key)) || null; },
    // The read-model mode must survive a host power cut, not only an app crash: synchronous NORMAL (database-wide,
    // for the telemetry batches) makes a commit durable only up to the last checkpoint, so this one write commits
    // under FULL (the WAL is fsynced on commit) and the connection goes back to NORMAL.
    setSetting(key, value, by = null, at = Date.now()) {
      db.pragma('synchronous = FULL');
      try { st.setSetting.run(String(key), String(value), at, by); } finally { db.pragma('synchronous = NORMAL'); }
    },
    // COLLECTOR-RES P3b: read model parity results, OPERATOR path only (org ids and corr ids of every tenant).
    // -> the row id, so the parity pass can update the row as each family completes (updateParity).
    recordParity(r) {
      const info = st.parity.run({ run_id: r.run_id, at: r.at, org_id: r.org_id, ...parityCols(r) });
      st.parityPrune.run(1000);
      return Number(info.lastInsertRowid);
    },
    updateParity(id, r) { st.parityUpdate.run({ id, ...parityCols(r) }); },
    recentParityAllOrgs(limit = 50) { return st.parityRecent.all(limit).map((r) => ({ ...r, mismatch_corrs: parse(r.mismatch_corrs) || [], families: parse(r.families) || [] })); },
    close() { flush(); db.close(); },
  };
}

module.exports = { openRuntimeStore, RUNTIME_STORE_FLUSH_MS, RUNTIME_STORE_BUFFER_CAP, RUNTIME_STORE_IMMEDIATE_BLOCK_MS };
