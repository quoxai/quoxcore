-- 081-dev-slot-scheduled-messages.sql: QUOXIDENTITY AS-21 (owner 2026-11-19, "there is no governed way to schedule a
-- message"). `quox slot say <slot> --at <time> "msg"` files a row here; the collector's 30 s delivery tick
-- (lib/slotScheduledMessages.js) sends each due row ONCE through the same handler a normal say uses.
-- Org-scoped. The author is taken from the credential at filing time (author_identity, author_user_id and the
-- non-secret principal snapshot author_principal, a JSON object of identity claims, never a token), never the body.
-- status: pending -> sent (the atomic claim) | cancelled | failed (retired after 5 failed attempts) | refused (VULCAN:
-- authorization re-checked at send time said no: slot allowance revoked, author suspended or removed, agent disabled;
-- never sent, never retried). attempts / next_attempt_at / last_error are the per-message
-- backoff and failure record. Rows are never deleted by the tick: a sent row is never resent.
-- Additive only: a new table and two indexes, nothing existing changes.

CREATE TABLE IF NOT EXISTS dev_slot_scheduled_messages (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  slot_name TEXT NOT NULL,
  text TEXT NOT NULL,
  from_label TEXT,
  from_slot TEXT,
  holder_session TEXT,
  author_identity TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  author_principal TEXT NOT NULL,
  send_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'cancelled', 'failed', 'refused')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  delivered_message_id TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_dev_slot_scheduled_due ON dev_slot_scheduled_messages(status, send_at);
CREATE INDEX IF NOT EXISTS idx_dev_slot_scheduled_author ON dev_slot_scheduled_messages(org_id, author_identity, status);
