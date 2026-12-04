-- 043-envelope-outbox.sql — EVIDENCE (2026-10-25)
--
-- Durable outbox for envelopes forwarded to the collector AEE store (and so
-- WARD). Fire-and-forget forwarding lost envelopes whenever the collector
-- restarted. A row lives here from the moment an envelope is created until the
-- collector acks it (then it is deleted). status: pending | stuck.
CREATE TABLE IF NOT EXISTS envelope_outbox (
  envelope_id TEXT PRIMARY KEY,
  org_id TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_envelope_outbox_due ON envelope_outbox(status, next_attempt_at);
