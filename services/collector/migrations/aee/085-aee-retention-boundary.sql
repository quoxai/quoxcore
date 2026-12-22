/* 085-aee-retention-boundary.sql: collector AEE database (aee.db)

   AEE retention plan step 3a (VULCAN gate "Reconciler boundary", 2026-12-06). The evidence reconciler
   classifies a witnessed WARD entry whose source envelope is missing as out-of-retention when the entry
   is older than the retention floor. That floor used to be the LIVE MIN(ts) of envelopes, so any
   disappearance of old rows (an archive job or an unwanted deletion) silently moved it forward and a
   deletion looked identical to retention.

   This single-row table holds the floor explicitly and durably. lib/aeeRetentionBoundary.js freezes the
   current MIN(ts) into it on first use (source 'frozen-min-ts'); only advanceArchivedBoundary, with a
   WARD-witnessed archive manifest reference, may move it, and only forward (source 'archive-manifest').
   No row = no boundary yet (empty store): the reconciler does no out-of-retention classification.

   Append-only: never edit this file (runMigrations sha-locks it). */

CREATE TABLE IF NOT EXISTS aee_retention_boundary (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  floor_ts     TEXT NOT NULL,
  source       TEXT NOT NULL CHECK (source IN ('frozen-min-ts', 'archive-manifest')),
  manifest_ref TEXT,
  set_at       TEXT NOT NULL,
  CHECK (source <> 'archive-manifest' OR (manifest_ref IS NOT NULL AND length(trim(manifest_ref)) > 0))
);
