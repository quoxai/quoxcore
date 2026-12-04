/**
 * TOOL-FAILS 2026-10-30: GET /api/internal/update-check?org_id=
 * Service-key (X-Service-Key) read-only version check for the collector's keeper_update_check tool. The user-facing
 * POST /orgs/:orgId/update-check needs a browser JWT, so a service-key call always got 401. This one writes nothing
 * (no update_checks row, no inbox item, no cooldown). If the update source cannot be reached it answers 200 with
 * source_reachable:false and the current version, never a made-up "up to date".
 */
import { Router } from 'express';
import { safeCompare } from '../utils/crypto.js';

const router = Router();

function requireServiceKey(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(401).json({ error: 'Service key not configured' });
  const k = req.headers['x-service-key'];
  if (k && safeCompare(k, expected)) return next();
  return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

export async function buildUpdateCheck(orgId, deps = {}) {
  const u = deps.fetchLatestRelease ? deps : await import('./updates.js');
  const fetchLatestRelease = deps.fetchLatestRelease || u.fetchLatestRelease;
  const getCurrentVersion = deps.getCurrentVersion || u.getCurrentVersion;
  const compareSemver = deps.compareSemver || u.compareSemver;
  const current = getCurrentVersion();
  const source = `github.com/${process.env.GITHUB_REPO || 'quoxai/quox'}`;
  let release;
  try {
    release = await fetchLatestRelease(orgId);
  } catch (e) {
    return { current_version: current, available_version: null, update_available: null, source_reachable: false, update_source: source,
      message: `Cannot reach the update source ${source} (${String(e.message || e).slice(0, 160)}), so it is unknown whether an update is available. Current version is ${current}.`,
      checked_at: new Date().toISOString() };
  }
  const newer = !!release && !release.draft && !(release.prerelease) && compareSemver(release.version, current) > 0;
  return { current_version: current, available_version: newer ? release.version : null, update_available: newer, source_reachable: true,
    update_source: source, release_url: newer ? release.html_url : null, published_at: newer ? release.published_at : null, checked_at: new Date().toISOString() };
}

router.get('/update-check', requireServiceKey, async (req, res) => {
  const orgId = String(req.query.org_id || '').trim();
  if (!orgId) return res.status(400).json({ error: 'org_id is required' });
  try {
    res.json(await buildUpdateCheck(orgId));
  } catch (e) {
    console.error('[Updates] internal check error:', e);
    res.status(500).json({ error: `Version check failed: ${e.message}` });
  }
});

export default router;
