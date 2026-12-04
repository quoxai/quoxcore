'use strict';
/**
 * GET/PUT /api/v1/monitoring/cache/:service (WAZ score push 2026-11-24): the monitoring cache is ONE instance-wide store of
 * the operator's scans (proxmox, kuma, ...). Before this, any signed-in user of any org could read it (a scratch-org
 * builder read the operator's Proxmox host names and LAN addresses) and overwrite it. Same boundary as
 * GET /api/v1/monitoring/config (FND_01M6M9GA5AF135ZPF1R5THSX43) and the kuma refresh (FND_01M7YQFWEDBZDR3NFP7PQC99XR):
 * a user call is judged on req.user.org_id (never the body or params); a non-operator org reads nothing and writes
 * nothing. An internal service call (no req.user) behaves as before.
 */
async function operatorOrNull(req, deps) {
  if (!req.user) return true; // internal service caller
  const orgId = req.user.org_id || req.user.orgId || null;
  if (!orgId) return false;
  const isOperator = deps.isMonitoringOperatorOrg || require('./alertmanagerConfig.js').isMonitoringOperatorOrg;
  try { return !!(await isOperator(orgId)); } catch { return false; }
}

async function handleCacheGet(req, res, deps) {
  if (!(await operatorOrNull(req, deps))) {
    const { MONITORING_NOT_CONFIGURED_FOR_ORG } = require('./alertmanagerConfig.js');
    return res.json({ success: false, cached: false, notConfiguredForOrg: true, error: 'No cached data', detail: MONITORING_NOT_CONFIGURED_FOR_ORG });
  }
  const { service } = req.params;
  const cached = deps.loadMonitoringCache()[service];
  if (cached) return res.json({ success: true, cached: true, ...cached });
  return res.json({ success: false, cached: false, error: 'No cached data' });
}

async function handleCachePut(req, res, deps) {
  if (!(await operatorOrNull(req, deps))) {
    return res.status(403).json({ success: false, error: 'not_monitoring_operator', message: "This organisation cannot write the instance's monitoring cache." });
  }
  const { service } = req.params;
  const { data } = req.body || {};
  if (!data) return res.status(400).json({ success: false, error: 'data is required' });
  const cache = deps.loadMonitoringCache();
  const now = new Date().toISOString();
  cache[service] = { data, scannedAt: now, updatedAt: now };
  deps.saveMonitoringCache(cache);
  return res.json({ success: true, service, scannedAt: cache[service].scannedAt });
}

/**
 * Gate for POST /api/v1/monitoring/test (fetches a caller-supplied URL and returns its JSON) and
 * GET /api/v1/monitoring/uptime-kuma/status/:slug (the operator's Kuma pages): a signed-in user of the operator org only.
 * Returns null to proceed, or sends the refusal and returns true.
 */
async function refuseUnlessOperatorUser(req, res, deps = {}) {
  if (!req.user) { res.status(401).json({ success: false, error: 'auth_required' }); return true; }
  if (!(await operatorOrNull(req, deps))) {
    const { MONITORING_NOT_CONFIGURED_FOR_ORG } = require('./alertmanagerConfig.js');
    res.status(403).json({ success: false, error: 'not_monitoring_operator', notConfiguredForOrg: true, detail: MONITORING_NOT_CONFIGURED_FOR_ORG });
    return true;
  }
  return null;
}

module.exports = { handleCacheGet, handleCachePut, refuseUnlessOperatorUser };
