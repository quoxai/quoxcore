-- 036-note-edges.sql (QORTEX-VNEXT P2 step 2): typed, inferred edges.
--
-- note_edges holds edges that are NOT explicit links (explicit links stay in
-- note_links). P2 writes type 'similar': centroid cosine kNN among the
-- knowledge-layer notes of one layout key. scope_key names the layout the
-- edge was computed in ('org:<orgId>' = that org's org + shared notes), so
-- two orgs that both see a shared note never share an edge row. Reads NEVER
-- filter on org_id alone: every read joins both endpoints to notes through
-- scopeClause (lib/vaultStore.js getNoteEdges / getEdgeCounts). Both
-- endpoints cascade, so deleting a note removes its edges. Pairs are stored
-- once (src_note_id < dst_note_id).
CREATE TABLE IF NOT EXISTS note_edges (
  scope_key   TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  src_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  dst_note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  score       REAL,
  method      TEXT,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, src_note_id, dst_note_id, type)
);
CREATE INDEX IF NOT EXISTS idx_note_edges_src ON note_edges(src_note_id);
CREATE INDEX IF NOT EXISTS idx_note_edges_dst ON note_edges(dst_note_id);
CREATE INDEX IF NOT EXISTS idx_note_edges_scope_type ON note_edges(scope_key, type);

-- Per-note state of the similar-edge job in one layout key: the ingest_seq
-- it was computed at (a changed note is recomputed), the score of its 8th
-- nearest neighbour (lets an incremental run decide whether a new note
-- enters an existing note's top 8 without recomputing it), and retirement
-- for a note whose vectors cannot be used (it is not retried until the note
-- changes).
CREATE TABLE IF NOT EXISTS note_edge_knn (
  scope_key   TEXT NOT NULL,
  note_id     TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  ingest_seq  INTEGER,
  kth_score   REAL,
  status      TEXT NOT NULL DEFAULT 'ok',
  reason      TEXT,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, note_id)
);
CREATE INDEX IF NOT EXISTS idx_note_edge_knn_note ON note_edge_knn(note_id);

-- Job state per layout key: the failure-accounting / backoff / retirement
-- triad, plus what the last full build used (embedding model, floor) so a
-- change to either forces a full rebuild.
CREATE TABLE IF NOT EXISTS note_edge_state (
  scope_key            TEXT PRIMARY KEY,
  org_id               TEXT NOT NULL,
  model                TEXT,
  dim                  INTEGER,
  floor                REAL,
  last_full_at         TEXT,
  dirty_since_full     INTEGER NOT NULL DEFAULT 0,
  rebuild_requested_at TEXT,
  last_run_at          TEXT,
  last_status          TEXT,
  last_error           TEXT,
  last_stats           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failures_total       INTEGER NOT NULL DEFAULT 0,
  zero_progress_runs   INTEGER NOT NULL DEFAULT 0,
  busy_total           INTEGER NOT NULL DEFAULT 0,
  next_attempt_at      TEXT,
  retired_at           TEXT
);
