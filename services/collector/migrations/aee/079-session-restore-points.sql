-- 079-session-restore-points.sql: QUOXIDENTITY AS-18 (owner 2026-11-18, "we keep a record of what's active in case of
-- shut down?"). The durable record `quox sessions restore` reads after a reboot. live_sessions deletes a host's rows
-- that are missing from its next report (an empty report after a boot wipes them), so the record is its own table:
-- a report UPSERTS one row per session here and NEVER deletes on absence. Rows age out after 14 days (store prune).
-- Additive only: a new table and an index, nothing existing changes.

CREATE TABLE IF NOT EXISTS session_restore_points (
  org_id TEXT NOT NULL,
  host TEXT NOT NULL,
  name TEXT NOT NULL,
  conversation_id TEXT,
  agent TEXT,
  slot TEXT,
  cwd TEXT,
  model TEXT,
  program TEXT,
  last_active TEXT,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (org_id, host, name)
);

CREATE INDEX IF NOT EXISTS idx_session_restore_points_host_seen ON session_restore_points(org_id, host, last_seen_at);
