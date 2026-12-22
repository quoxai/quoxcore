-- 044-embed-idle-state.sql (QORTEX-VNEXT 2026-12-06): durable "nothing to do at this data version" records for the
-- embedding backfill. Live after f81a91cb1 an org that discovery kept returning but that had nothing selectable was
-- walked in full (plus a provider probe) on every tick, and discovery ran its full index scans on every tick and timed
-- out at 120 s. A row records the work signal (the org's embed_generation below, or the whole table for discovery, plus
-- the run's exclusions and model) under which the org, or discovery ('discovery'), last found nothing new; a changed
-- signal is new work. New empty tables and triggers, no scan of existing data.
CREATE TABLE IF NOT EXISTS embed_idle_state (
  scope_key  TEXT PRIMARY KEY,
  signal     TEXT NOT NULL,
  value      TEXT,
  updated_at TEXT NOT NULL
);

-- Work generation per org (VULCAN on c57010471). The first signal used MAX(rowid) of note_chunks and chunk_embeddings
-- plus MAX(updated_at); both tables have TEXT primary keys without AUTOINCREMENT, so SQLite reuses rowids and
-- replaceNoteChunks deletes and reinserts: an in-place edit of the max-rowid note, or a lone embedding delete, could
-- leave all three unchanged and be skipped. This counter only grows. Triggers bump it on every embedding insert, update
-- and delete (a chunk delete cascades into these). Chunk writes bump it in lib/vaultStore.js replaceNoteChunks (the
-- only writer of note_chunks) inside its transaction, not by trigger, because note_chunks' trigger set is pinned by
-- test/brain2Retrieval.test.js; the signal also carries MAX(note_chunks.rowid) for any raw append. Per org, so one
-- org's writes do not wake the others; the discovery signal is the whole (one row per org) table. Point lookups.
CREATE TABLE IF NOT EXISTS embed_generation (
  org_id TEXT PRIMARY KEY,
  gen    INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS embed_gen_ce_ai AFTER INSERT ON chunk_embeddings BEGIN
  INSERT INTO embed_generation (org_id, gen) VALUES (new.org_id, 1) ON CONFLICT(org_id) DO UPDATE SET gen = gen + 1; END;
CREATE TRIGGER IF NOT EXISTS embed_gen_ce_ad AFTER DELETE ON chunk_embeddings BEGIN
  INSERT INTO embed_generation (org_id, gen) VALUES (old.org_id, 1) ON CONFLICT(org_id) DO UPDATE SET gen = gen + 1; END;
CREATE TRIGGER IF NOT EXISTS embed_gen_ce_au AFTER UPDATE ON chunk_embeddings BEGIN
  INSERT INTO embed_generation (org_id, gen) VALUES (new.org_id, 1) ON CONFLICT(org_id) DO UPDATE SET gen = gen + 1; END;
CREATE TRIGGER IF NOT EXISTS embed_gen_ce_au_old AFTER UPDATE OF org_id ON chunk_embeddings WHEN old.org_id IS NOT new.org_id BEGIN
  INSERT INTO embed_generation (org_id, gen) VALUES (old.org_id, 1) ON CONFLICT(org_id) DO UPDATE SET gen = gen + 1; END;
