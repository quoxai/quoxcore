-- AWAY MODE slice 1 (owner card 01K7JFEGU7THVMC24W0JK06NN9 = a, plan away-mode-plan-2026-11-17): a PERSON records an
-- away window ("I am away until 08:00") with the lanes they sign for the night. One row per window, org scoped; the
-- newest row for an org is its current window. A window past `until_at` is simply inactive (no scheduler). `ended_at`
-- is set by `quox away off`. lanes: JSON array of lane ids (l1..l5). Slice 1 RECORDS and SHOWS lanes only: nothing
-- reads them to allow anything.
CREATE TABLE IF NOT EXISTS away_windows (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  who           TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  until_at      TEXT NOT NULL,
  lanes         TEXT NOT NULL DEFAULT '[]',
  note          TEXT,
  ended_at      TEXT,
  ended_by      TEXT
);
CREATE INDEX IF NOT EXISTS idx_away_windows_org_started ON away_windows (org_id, started_at);
