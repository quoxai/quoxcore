-- 038-chunk-provenance.sql (QORTEX-VNEXT P3 first slice): who said what, and when.
--
-- note_chunks.author_role: the speaker of this chunk's text. human | assistant | agent | source | derived | unknown.
-- Every row written before this migration, and every chunk whose speaker the importer did not state, is
-- 'unknown': nothing is guessed. A chunk never spans two speakers when the importer gave segments.
-- note_chunks.said_at: when that speaker said it (the message time from the export), NULL when not given.
-- notes.revised_at: when the source last changed the note, NULL when not given.
-- notes.source_url: where the note came from, NULL when not given.
-- Additive only; nothing existing changes.
ALTER TABLE note_chunks ADD COLUMN author_role TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE note_chunks ADD COLUMN said_at TEXT;
ALTER TABLE notes ADD COLUMN revised_at TEXT;
ALTER TABLE notes ADD COLUMN source_url TEXT;
CREATE INDEX IF NOT EXISTS idx_note_chunks_author_role ON note_chunks(org_id, author_role);
