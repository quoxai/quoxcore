-- 041-entity-mentions.sql (QORTEX-VNEXT P2): the grounded entity mention index, and through it `entity` edges.
--
-- One row per (entity, chunk) where the entity's exact name appears on word boundaries in an org-scope knowledge
-- note's chunk. Entities live in the memory service; the edge job reads them through its service-key-only internal
-- route and records each mention with the owner it came from:
--   owner_user_id = '__org__'  an org-wide entity: every member sees its mentions, and only these create entity edges;
--   owner_user_id = <user id>  one member's own entity: only that member sees its mentions; never an org edge.
-- matched_text keeps the name as written in the note, so every mention can be opened and checked (no model guess).
-- Additive only: the edges themselves live in note_edges (migration 036) with type 'entity'.
CREATE TABLE IF NOT EXISTS entity_mentions (
  org_id        TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  entity_name   TEXT NOT NULL,
  entity_type   TEXT NOT NULL,
  note_id       TEXT NOT NULL,
  chunk_id      TEXT NOT NULL,
  matched_text  TEXT NOT NULL,
  method        TEXT NOT NULL,
  computed_at   TEXT NOT NULL,
  PRIMARY KEY (org_id, entity_id, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_owner ON entity_mentions(org_id, owner_user_id, entity_name);
CREATE INDEX IF NOT EXISTS idx_entity_mentions_note ON entity_mentions(org_id, note_id);
