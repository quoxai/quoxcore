-- 044-loop-events.sql — QLOOP-LIVE (2026-10-25)
--
-- Durable per-loop event log behind `quox loop watch` / GET /api/v1/loops/:id/events.
-- One row per event, event_seq monotonic per loop, so `?since=<event_seq>` resumes
-- after a client drop or a tasks restart. The row is the whole event as served
-- (payload JSON), already secret-redacted at write time. It is retired with its
-- objective (ON DELETE CASCADE), i.e. with the loop's own retention.
CREATE TABLE IF NOT EXISTS loop_events (
  objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  event_seq    INTEGER NOT NULL,
  org_id       TEXT NOT NULL,
  type         TEXT NOT NULL,
  at           TEXT NOT NULL,
  payload      TEXT NOT NULL,
  PRIMARY KEY (objective_id, event_seq)
);
CREATE INDEX IF NOT EXISTS idx_loop_events_org ON loop_events(org_id, objective_id);
