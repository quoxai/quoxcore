-- QUOXIDENTITY AS-2: native discovery into live_sessions. backend_session_id is the Claude session UUID that
-- `claude agents --json` reports for the session (sessionId), sent by the `quox claude` heartbeat and the
-- `quox sessions report` backfill. Additive and nullable: rows from older CLIs, other backends, or a host where
-- claude agents did not answer stay NULL. The write paths accept a UUID shape only (lib/sessionsIndex.js,
-- lib/liveSessionsStore.js); anything else is dropped before it reaches this column.
ALTER TABLE live_sessions ADD COLUMN backend_session_id TEXT;
