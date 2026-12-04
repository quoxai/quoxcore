/**
 * POST /api/v1/wazuh/credential/import-instance-env  (WAZ-2)
 *
 * The EXPLICIT human path out of `ambiguous_owner_org`: an org admin who is also an instance superadmin
 * imports the collector's WAZUH_* env into THEIR org's vault. Auth decides (it re-checks superadmin and org
 * admin from the DB); this route only forwards the verified principal. The org and actor are always the
 * authenticated user's, never the body. A service key or MCP token is refused (a human decision).
 * Values go only to auth; they are never returned, logged or put in the AEE.
 */
'use strict';

const express = require('express');
const { envBody } = require('../lib/wazuhEnvImport');

function createWazuhInstanceEnvImportRouter(deps = {}) {
  const router = express.Router();

  router.post('/import-instance-env', async (req, res) => {
    if (req.service || req.mcpToken) {
      return res.status(403).json({ imported: false, reason: 'human_required', error_code: 'human_required' });
    }
    const u = req.user || {};
    const orgId = u.org_id || u.orgId;
    const actor = u.id;
    if (!orgId || !actor) return res.status(403).json({ imported: false, reason: 'org_required', error_code: 'org_required' });

    const env = deps.env || process.env;
    if (!env.WAZUH_HOST || !env.WAZUH_API_PASSWORD) {
      return res.status(409).json({ imported: false, org_id: orgId, reason: 'instance_env_empty', error_code: 'instance_env_empty' });
    }
    const fetchImpl = deps.fetchImpl || fetch;
    const base = deps.authBase || `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`;
    const headers = deps.headers || { ...require('../lib/internalServiceHeaders').buildInternalServiceHeaders(), 'Content-Type': 'application/json' };
    const emit = deps.emit || (deps.storeAuditEnvelope
      ? (intent, payload) => { try { deps.storeAuditEnvelope({ type: 'event', from: `human.${actor}`, to: 'agent.argus', intent, corr: `WAZ_${Date.now()}`, payload }); } catch (e) { console.error('[WazuhInstanceEnvImport] AEE emit failed:', e.message); } }
      : () => {});

    let r; let j;
    try {
      r = await fetchImpl(`${base}/internal/instance-owner/wazuh-import`, {
        method: 'POST', headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ ...envBody(env), org_id: orgId, actor_user_id: actor }),
      });
      j = await r.json().catch(() => ({}));
    } catch (err) {
      console.error('[WazuhInstanceEnvImport] auth call failed:', err.message);
      return res.status(502).json({ imported: false, org_id: orgId, reason: 'auth_unavailable', error_code: 'auth_unavailable' });
    }

    if (r.ok && j.imported) {
      emit('quox.wazuh.credential.imported', { org_id: orgId, credential_id: j.credential_id, actor, outcome: 'imported', source: 'env' });
      if (deps.onImported) { try { deps.onImported(orgId); } catch { /* cache clear is best effort */ } }
      return res.json({ imported: true, org_id: orgId });
    }
    if (r.ok) return res.json({ imported: false, org_id: orgId, reason: j.reason || 'already_present' });
    const reason = j.reason || 'import_failed';
    return res.status(r.status >= 400 && r.status < 600 ? r.status : 502).json({ imported: false, org_id: orgId, reason });
  });

  return router;
}

module.exports = { createWazuhInstanceEnvImportRouter };
