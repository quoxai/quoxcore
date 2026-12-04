-- 043-backfill-covering-indexes.sql (QORTEX 2026-12-01): quoxbrain's main thread blocked 33 s during the boot org
-- listing and 5 s to 21 s per embedding backfill tick on a 3.3 GB brain.db over a slow disk. The backfill's missing
-- and healing selections walked every note_chunks row of the org (each row holds its chunk text) and probed
-- chunk_embeddings rows (each holds its vector inline, about a page each) only to learn there was nothing to do.
-- These indexes let lib/embeddingBackfill.js decide from index pages alone (the SQL names them with INDEXED BY) and
-- fetch text only for the rows it selects. Additive only.

-- Anti-join and model check on chunk_embeddings without touching vector pages.
CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_chunk_model ON chunk_embeddings(chunk_id, model);

-- Org filter, chunk id (for the probe above), vault exclusion and the notes join, all from the index; the
-- implicit rowid at the end gives the ORDER BY nc.rowid key.
CREATE INDEX IF NOT EXISTS idx_note_chunks_org_backfill ON note_chunks(org_id, id, vault_id, note_id);

-- Boot warm: orgs that ran a search or context call since a date, a range seek instead of a full index scan.
CREATE INDEX IF NOT EXISTS idx_usage_events_surface_created ON usage_events(surface, created_at, org_id);
