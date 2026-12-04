-- QUOXON RUN-REQUEST (owner 2026-11-10: "a way for sessions to send command run requests (y/n) so i can stop
-- copy pasting"). Every slot say that carries `run` (migration 047) opens one row here: the durable, org-scoped
-- record of who asked (server-derived identity from the message, never the body), what they asked, who decided
-- it (a human who is not the requester), what actually ran (an edit is recorded) and the result (exit code plus
-- bounded, redacted output) that goes back to the asker. The collector never executes the command.
CREATE TABLE IF NOT EXISTS dev_slot_run_requests (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  slot_name TEXT NOT NULL,
  requester_identity TEXT NOT NULL,
  requester_label TEXT,
  requester_from_slot TEXT,
  cmd TEXT NOT NULL,
  why TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  ran_cmd TEXT,
  edited INTEGER NOT NULL DEFAULT 0,
  exit_code INTEGER,
  signal TEXT,
  duration_ms INTEGER,
  output TEXT,
  output_truncated INTEGER NOT NULL DEFAULT 0,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dev_slot_run_requests_org_created ON dev_slot_run_requests (org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_dev_slot_run_requests_org_requester ON dev_slot_run_requests (org_id, requester_identity, created_at);
