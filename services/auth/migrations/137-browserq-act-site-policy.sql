-- BROWSERQ P0-B (owner decision 2026-11-13, card 01K7AMB4M6YW6QWXB2MQ79QHC9, option b).
-- Orgs that EXIST when this runs keep reaching public sites with Browser-Q: they get
-- settings_json.browserq.act_site_policy = 'allow_public' (visible and switchable per org,
-- GET/PUT /api/orgs/:orgId/browserq/site-policy). Orgs created AFTER this have no value and read as
-- 'deny_by_default' (utils/actSitePolicy.js). Private addresses are always denied either way.
-- Rows whose settings_json is not valid JSON are left alone (they read as deny_by_default, the
-- fail-safe direction) so a malformed row can never abort boot. An org that already has a value
-- keeps it.
UPDATE orgs
SET settings_json = json_patch(COALESCE(NULLIF(settings_json, ''), '{}'), '{"browserq":{"act_site_policy":"allow_public"}}')
WHERE json_valid(COALESCE(NULLIF(settings_json, ''), '{}'))
  AND json_extract(COALESCE(NULLIF(settings_json, ''), '{}'), '$.browserq.act_site_policy') IS NULL;

-- The cutover instant, so a MISSING key is read explicitly (utils/actSitePolicy.js): an org created
-- before it keeps allow_public (source legacy_default, with a visible notice) even if its key is
-- later lost; only orgs created at or after it read deny_by_default. Written once, never moved.
INSERT OR IGNORE INTO instance_config (key, value, value_type, description)
VALUES ('browserq.act_site_policy_cutover', datetime('now'), 'string',
        'BROWSERQ P0-B: orgs created before this instant default to act_site_policy allow_public; later orgs to deny_by_default. Never moved.');
