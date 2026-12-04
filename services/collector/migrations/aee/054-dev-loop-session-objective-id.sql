-- 054-dev-loop-session-objective-id.sql — LOOPQ-HALT (2026-10-26).
-- A runner-driven loop is one objective with MANY short per-turn sessions. LOOP-Q lists sessions, so it could not
-- tell which loop a session belonged to (loop_sessions.objective_id was always null) nor halt the loop (killing a
-- finished turn's child process halts nothing). The spawn route already receives objective_id; remember it.
-- Nullable: fleet-only / pre-migration sessions have none.
--
-- SQLite has no ADD COLUMN IF NOT EXISTS; a duplicate-column error is tolerated by runMigrations.
ALTER TABLE dev_loop_sessions ADD COLUMN objective_id TEXT;
