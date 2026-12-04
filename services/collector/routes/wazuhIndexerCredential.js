/**
 * POST /api/v1/wazuh/indexer/credential/install  (WAZ-1)
 * Install the org's Wazuh indexer login on the Wazuh host as /etc/quox/wazuh-indexer.curlrc. Approval-gated: the
 * response is 202 awaiting_approval, and the file is written only after a human approves in the inbox.
 * The org is always the authenticated principal's. Needs a human admin/owner (a service key carries no org and is
 * refused). Mirrors routes/kuma.js. The body may carry an optional { host }; it never carries a secret.
 */
'use strict';

const express = require('express');
const { installIndexerCredential } = require('../lib/wazuhCredentialInstall');

const STATUS_BY_CODE = {
  org_required: 403, lease_required: 403, admin_required: 403, invalid_input: 400,
  wazuh_indexer_credential_missing: 422, wazuh_host_not_in_fleet: 404, wazuh_fleet_not_loaded: 503,
  wazuh_fleet_unavailable: 503, wazuh_credential_unavailable: 502, wazuh_sudo_refused: 502,
  wazuh_install_failed: 502, grant_mint_failed: 502, bastion_stdin_unsupported: 502,
};

function orgOf(req) {
  const o = req.user && (req.user.org_id || req.user.orgId);
  return typeof o === 'string' && o ? o : null;
}

function createWazuhIndexerCredentialRouter(deps = {}) {
  const router = express.Router();
  const run = deps.installIndexerCredential || installIndexerCredential;

  function requireOrg(req, res, next) {
    if (!orgOf(req)) return res.status(403).json({ error: 'organisation required', error_code: 'org_required' });
    return next();
  }
  function requireAdmin(req, res, next) {
    const role = req.user && req.user.dashboardRole;
    if (role !== 'admin' && role !== 'owner') {
      return res.status(403).json({ error: 'admin role required to install the Wazuh indexer credential', error_code: 'admin_required' });
    }
    return next();
  }

  router.post('/install', requireOrg, requireAdmin, async (req, res) => {
    const u = req.user || {};
    const ctx = {
      orgId: orgOf(req), userId: u.id || null, requestedBy: u.email || u.id || null,
      actorAddress: u.email ? `human.${u.email}` : (u.id ? `human.${u.id}` : undefined),
      emitEnvelope: deps.storeAuditEnvelope ? (e) => deps.storeAuditEnvelope({ ...e, from: `human.${u.id || 'unknown'}`, to: 'agent.argus', corr: `WAZ_${Date.now()}`, payload: { ...(e.payload || {}), org_id: orgOf(req) } }) : undefined,
    };
    const host = req.body && typeof req.body.host === 'string' ? req.body.host.slice(0, 200) : undefined;
    let result;
    try { result = await run({ host }, ctx, deps.installDeps); } catch (err) {
      return res.status(500).json({ error: 'install failed', error_code: 'wazuh_install_failed' });
    }
    if (result && result.pending) {
      return res.status(202).json({
        status: 'awaiting_approval', approval_id: result.approvalId || null, inbox_item_id: result.inbox_item_id || null,
        message: result.message || 'Awaiting human approval before the credential file is installed.',
      });
    }
    if (result && result.success) { const { success, ...rest } = result; return res.json(rest); }
    const code = result && result.error_code;
    return res.status(STATUS_BY_CODE[code] || 403).json({ error: (result && result.error) || 'refused', ...(code ? { error_code: code } : {}) });
  });

  return router;
}

module.exports = { createWazuhIndexerCredentialRouter };
