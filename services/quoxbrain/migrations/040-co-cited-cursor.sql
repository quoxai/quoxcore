-- 040-co-cited-cursor.sql (QORTEX-VNEXT P2): the `co_cited` edge type.
--
-- Two notes are co-cited when one answer cited both (citation_events.cited_note_ids). The edge job recomputes the
-- org's co_cited edges only when citation events arrived since its last run; this column holds the rowid of the newest
-- citation event the last co_cited computation read, so an idle org costs one MAX(rowid) over its own events (idx_citation_events_org_created) per tick.
-- Additive only: the edges themselves live in note_edges (migration 036) with type 'co_cited'.
ALTER TABLE note_edge_state ADD COLUMN co_cited_cursor INTEGER;
