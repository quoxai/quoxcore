-- 001-deploy-log-org.sql: scope deploy history by org (WAZ-2, FND_01M62W4WMN01004M6ZSNT0JH84).
-- Existing rows keep org_id NULL: there is no safe way to attribute them, and org reads exclude NULL
-- rows (a legacy row is never shown to any org).
ALTER TABLE deploy_log ADD COLUMN org_id TEXT;
CREATE INDEX IF NOT EXISTS idx_deploy_org ON deploy_log(org_id, deployed_at);
