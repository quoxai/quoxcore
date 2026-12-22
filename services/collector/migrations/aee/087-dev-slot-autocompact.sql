-- SLOT-AUTOCOMPACT (owner 2026-12-14 "fix the compaction"): the owner policy behind
-- `quox slot autocompact <slot|--all> on|off [--at <tokens>]`. One row per (org, slot); slot_name '*'
-- is the org-wide rule (--all), and a named slot's row overrides it. Written only by a human org
-- owner/admin (lib/slotControl.js); the slot's keeper reads its effective rule with the pending
-- control queue and compacts its own pane when the session is idle past at_tokens.
CREATE TABLE IF NOT EXISTS dev_slot_autocompact (
  org_id     TEXT NOT NULL,
  slot_name  TEXT NOT NULL,
  enabled    INTEGER NOT NULL,
  at_tokens  INTEGER NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, slot_name)
);
