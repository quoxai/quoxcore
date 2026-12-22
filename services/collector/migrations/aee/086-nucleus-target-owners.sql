-- 086-nucleus-target-owners.sql: which org owns a RepoBrain target on the
-- shared (bundled) RepoBrain backend (quox#2090, FND_01M90SBEQ85QB03H2QASH24N00).
--
-- Written by the collector's /api/v1/nucleus/* proxy when an org registers a
-- target. A target with an owner row is visible ONLY to that org (default
-- deny); every other org gets the same answer as for a target that does not
-- exist. The row is written only after the engine answered 2xx to a create
-- (proof the id was free upstream), so a stale row is re-pointed, and it is
-- removed when the engine confirms a delete.
-- claude-transcripts and chatgpt-uploads are restricted to the instance owner
-- org in code (lib/nucleusTargetScope.js), whether or not a row exists.

CREATE TABLE IF NOT EXISTS nucleus_target_owners (
  target_id  TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  added_by   TEXT,
  added_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_nucleus_target_owners_org ON nucleus_target_owners(org_id);
