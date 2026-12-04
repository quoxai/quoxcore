-- 055-dev-loop-event-envelope-id.sql — LOOPQ-HALT (2026-10-26).
-- loop_turns must be easy to CITE: seq, action, result and the WARD envelope id that witnessed the turn. The
-- quox.dev.loop.turn envelope is minted at ingest; remember its id on the event row it witnesses.
-- Nullable: events ingested before this migration (or whose witness failed) have none and say so.
ALTER TABLE dev_loop_session_events ADD COLUMN envelope_id TEXT;
