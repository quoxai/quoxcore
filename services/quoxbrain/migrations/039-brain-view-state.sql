-- 039-brain-view-state.sql (QORTEX-VNEXT P5): the brain's view state, per
-- person and view session, so an agent or the CLI can steer what the brain
-- view shows (filters, highlights, selection, time, camera) and the dashboard
-- follows it. Display state only: nothing here changes a note. org_id and
-- user_id always come from the verified caller; note ids inside `state` are
-- checked against the caller's visibility when written. Pure addition.
CREATE TABLE IF NOT EXISTS brain_view_state (
  org_id      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  session_key TEXT NOT NULL,
  state       TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT,
  PRIMARY KEY (org_id, user_id, session_key)
);
