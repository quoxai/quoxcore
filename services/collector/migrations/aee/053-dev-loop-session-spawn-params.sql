-- 053-dev-loop-session-spawn-params.sql — QLOOP durability (2026-10-25).
-- A core-local loop runs as a child process of the collector, so a collector restart used to orphan it silently.
-- To resume it from its last witnessed turn after a restart, the collector must remember how it was spawned
-- (backend, args, caps, resume count). Holds NO secret: the ingest token is stored only as a hash and is re-minted
-- on resume. Nullable: fleet sessions and rows from before this migration have none and are never resumed.
--
-- SQLite has no ADD COLUMN IF NOT EXISTS; a duplicate-column error is tolerated by runMigrations.js.
ALTER TABLE dev_loop_sessions ADD COLUMN spawn_params TEXT;
