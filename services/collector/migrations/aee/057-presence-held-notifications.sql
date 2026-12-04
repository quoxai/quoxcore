-- DND fan-out (owner 2026-10-28): "sleep means sleep". While the org owner's presence is 'sleeping',
-- outbound PUSH notifications are queued here instead of sent, deduped by title, and delivered as ONE
-- digest per channel when the owner is back. Inbox items are still created (they are the record).
CREATE TABLE IF NOT EXISTS presence_held_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  message TEXT,
  priority TEXT,
  severity TEXT,
  kind TEXT,
  source TEXT,
  extra TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'held',
  delivered_at TEXT,
  digest_error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_presence_held_dedupe
  ON presence_held_notifications (org_id, channel, recipient, title) WHERE status = 'held';
CREATE INDEX IF NOT EXISTS idx_presence_held_org ON presence_held_notifications (org_id, status);
