-- DEVSUITE-SLOTS-22 compact requests (owner order 2026-12-20): the session holding a slot asks the owner, by one
-- y/n approval card, to compact it (`quox slot compact-request <slot> --reason`). One row per request; status
-- open -> approved | denied | closed. At most one open row per (org, slot) is honoured (lib/slotCompactRequest.js);
-- on a human approve the server runs the existing compact slot control and records control_id here.
CREATE TABLE IF NOT EXISTS dev_slot_compact_requests (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL,
  slot_id        TEXT NOT NULL,
  slot_name      TEXT NOT NULL,
  holder_session TEXT NOT NULL,
  filed_by       TEXT,
  reason         TEXT NOT NULL,
  tokens         INTEGER,
  item_id        TEXT,
  status         TEXT NOT NULL DEFAULT 'open',
  control_id     TEXT,
  decided_by     TEXT,
  created_at     TEXT NOT NULL,
  decided_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_dev_slot_compact_requests_open ON dev_slot_compact_requests (org_id, slot_name, status);
CREATE INDEX IF NOT EXISTS idx_dev_slot_compact_requests_item ON dev_slot_compact_requests (org_id, item_id);
