'use strict';
/**
 * POST /api/v1/monitoring/uptime-kuma/refresh (WAZ TOOLS climb 2026-11-21, ev_mwq7qobw_ef7d51): the configured status
 * pages are the instance operator's monitoring (same boundary as GET /api/v1/monitoring/config,
 * FND_01M6M9GA5AF135ZPF1R5THSX43). A user of any other org re-scraped them and was told their slugs. Now a user call is
 * judged on its own org (req.user.org_id, never the body): a non-operator org refreshes nothing and learns no slug.
 * An internal service call (no req.user) keeps refreshing, as before.
 */
async function handleKumaRefresh(req, res, deps) {
  const { loadMonitoringConfig, loadMonitoringCache, saveMonitoringCache, fetchKumaStatus } = deps;
  const isOperator = deps.isMonitoringOperatorOrg || require('./alertmanagerConfig.js').isMonitoringOperatorOrg;
  if (req.user) {
    const orgId = req.user.org_id || req.user.orgId || null;
    if (!orgId || !(await isOperator(orgId))) {
      const { MONITORING_NOT_CONFIGURED_FOR_ORG } = require('./alertmanagerConfig.js');
      return res.json({ success: true, refreshing: [], notConfiguredForOrg: true, detail: MONITORING_NOT_CONFIGURED_FOR_ORG });
    }
  }
  const config = loadMonitoringConfig();
  const kumaConfig = config['uptime-kuma'];
  const pages = [...(kumaConfig?.statusPages || [])];
  if (kumaConfig?.statusPageSlug && !pages.length) pages.push({ slug: kumaConfig.statusPageSlug, label: kumaConfig.statusPageSlug });
  res.json({ success: true, refreshing: pages.map((p) => p.slug) });
  const cache = loadMonitoringCache();
  for (const page of pages) {
    try {
      const data = await fetchKumaStatus(page.slug);
      const now = new Date().toISOString();
      cache[`uptime-kuma:${page.slug}`] = { data, scannedAt: now, updatedAt: now };
    } catch (err) {
      console.warn(`[UptimeKuma] Background refresh failed for ${page.slug}:`, err.message);
    }
  }
  saveMonitoringCache(cache);
}

module.exports = { handleKumaRefresh };
