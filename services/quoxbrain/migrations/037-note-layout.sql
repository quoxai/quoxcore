-- 037-note-layout.sql (QORTEX-VNEXT P2 step 3): semantic layout.
--
-- note_edge_knn.neighbors: the edge job's k=15 nearest neighbours of a note
-- ([[noteId, cosine], ...], best first), stored so the layout job reuses
-- the kNN the edge job already computed and never recomputes it. NULL on a
-- row written before this migration; the edge job runs a full build when it
-- finds one.
ALTER TABLE note_edge_knn ADD COLUMN neighbors TEXT;

-- note_layout: one 3D position per note per layout version. scope_key is the
-- layout key ('org:<orgId>' = that org's org notes + shared notes, knowledge
-- layer; personal notes are never in an org layout). placed_by is 'layout'
-- (placed by a full build from the kNN graph) or 'knn' (a note that arrived
-- after the build, placed by weighted interpolation of its placed
-- neighbours, so the existing notes never move). cluster_rank orders a
-- cluster's notes by distance to its centroid (0 = most central; knn-placed
-- notes have none). Reads take the version named in note_layout_state and
-- join every note through scopeClause. Rows cascade with the note.
CREATE TABLE IF NOT EXISTS note_layout (
  scope_key      TEXT NOT NULL,
  layout_version INTEGER NOT NULL,
  note_id        TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  x              REAL NOT NULL,
  y              REAL NOT NULL,
  z              REAL NOT NULL,
  cluster_id     INTEGER,
  cluster_rank   INTEGER,
  placed_by      TEXT NOT NULL,
  ingest_seq     INTEGER,
  PRIMARY KEY (scope_key, layout_version, note_id)
);
CREATE INDEX IF NOT EXISTS idx_note_layout_note ON note_layout(note_id);
CREATE INDEX IF NOT EXISTS idx_note_layout_cluster ON note_layout(scope_key, layout_version, cluster_id, cluster_rank);

-- layout_clusters: the clusters of one layout version, with a label made
-- from the top c-TF-IDF terms of the member titles (no model, no spend).
-- size and centroid are as built; reads recount members through the scope
-- join rather than trusting size.
CREATE TABLE IF NOT EXISTS layout_clusters (
  scope_key      TEXT NOT NULL,
  layout_version INTEGER NOT NULL,
  cluster_id     INTEGER NOT NULL,
  label          TEXT NOT NULL,
  terms          TEXT,
  size           INTEGER NOT NULL,
  cx             REAL NOT NULL,
  cy             REAL NOT NULL,
  cz             REAL NOT NULL,
  PRIMARY KEY (scope_key, layout_version, cluster_id)
);

-- note_layout_state: the version readers use (current_version; the previous
-- complete version stays until a new one is complete, then versions older
-- than the last two are pruned) plus the job's triad: failure accounting,
-- backoff and retirement, as note_edge_state.
CREATE TABLE IF NOT EXISTS note_layout_state (
  scope_key            TEXT PRIMARY KEY,
  org_id               TEXT NOT NULL,
  current_version      INTEGER,
  built_at             TEXT,
  model                TEXT,
  method               TEXT,
  notes_at_build       INTEGER,
  clusters_at_build    INTEGER,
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
