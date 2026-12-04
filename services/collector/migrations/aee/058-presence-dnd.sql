-- DND is owner-level and survives restarts: /sleep, /dnd on and /afk sleep persist it, any human return clears it.
-- A side table (not a user_presence column) so it cannot collide with a hand-added user_presence.dnd column.
CREATE TABLE IF NOT EXISTS user_presence_dnd (
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  dnd INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY (org_id, user_id)
);
