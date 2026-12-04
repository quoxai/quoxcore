-- AS-0 (VULCAN review round 2): who created each dev-sessions tmux session,
-- recorded server-side by the new-session route from the AUTHENTICATED caller
-- (never a body value). A resident may only check out / type into a session
-- it created on its own host; a slot record alone (caller-written at
-- checkout) is never proof of ownership.
CREATE TABLE IF NOT EXISTS dev_session_owners (
  org_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  session_name TEXT,
  owner_identity TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (org_id, host_id, session_id)
);
