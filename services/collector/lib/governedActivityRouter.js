/**
 * Shared governed-activity ledger router (YT-O-5a).
 *
 * The LinkedIn / Facebook / Instagram / TikTok / YouTube plugins each expose
 * GET /<plugin>/activity: the org's governed write history, read from the REAL
 * approval store (tool_approvals). The card trail IS the activity ledger, no
 * parallel bookkeeping. This factory owns the parts that must never diverge:
 * org scoping (JWT org wins; a service caller names it in the query), the
 * status mapping, the 500 posture, and the guarantee that resume tokens are
 * never serialized (rows are projected explicitly, never spread).
 *
 * Per-plugin differences are the toolPrefix and a mapItem(row, input, result)
 * callback that returns the plugin-specific fields.
 *
 * CAUTION: a toolPrefix must never match another connector's tool names.
 */

const { Router } = require('express');
const toolApprovalStore = require('./toolApprovalStore.js');

const DEFAULT_STATUS_LABELS = {
  pending: 'awaiting_approval',
  resuming: 'executing',
  approved: 'published',
  denied: 'denied',
  error: 'failed',
};

/** JWT org wins; a service caller names it in the query (xRoutes pattern). */
function requireOrgId(req, res) {
  const orgId = req.user?.org_id || (req.service === true ? req.query.org_id : null);
  if (!orgId) {
    res.status(403).json({ success: false, error: 'org_id required' });
    return null;
  }
  return orgId;
}

/**
 * createGovernedActivityHandler returns just the GET /activity handler so a
 * route file can keep its own visible `router.get('/activity', ...)` line (the
 * client route-guard tests grep for that literal). createGovernedActivityRouter
 * wraps it in a ready Router.
 *
 * @param {object} opts
 * @param {string} opts.toolPrefix        e.g. 'youtube_'
 * @param {object} [opts.statusLabels]    approval status -> display status
 * @param {string} [opts.label]           display name for the 500 message
 * @param {string} [opts.logTag]          console tag, default `[<label>Routes]`
 * @param {(row, input, result) => object} [opts.mapItem] plugin-specific fields
 */
function createGovernedActivityHandler({ toolPrefix, statusLabels = DEFAULT_STATUS_LABELS, label = 'governed', logTag, mapItem } = {}) {
  if (!toolPrefix) throw new Error('createGovernedActivityHandler: toolPrefix required');
  const tag = logTag || `[${label}Routes]`;

  return (req, res) => {
    try {
      const orgId = requireOrgId(req, res);
      if (!orgId) return;

      const rows = toolApprovalStore.listRecentByOrg(orgId, {
        toolPrefix,
        limit: req.query.limit,
      });

      const items = rows.map((r) => {
        let input = {};
        let result = {};
        try { input = r.input_json ? JSON.parse(r.input_json) : {}; } catch { /* keep {} */ }
        try { result = r.result_json ? JSON.parse(r.result_json) : {}; } catch { /* keep {} */ }
        const extra = mapItem ? mapItem(r, input, result) : {};
        return {
          approval_id: r.approval_id,
          tool: r.tool_name,
          ...extra,
          status: statusLabels[r.status] || r.status,
          error: r.status === 'error' ? (result.error || 'execution failed') : (r.status === 'denied' ? (result.reason || null) : null),
          agent_id: r.agent_id || null,
          created_at: r.created_at,
          updated_at: r.updated_at,
        };
      });

      res.json({ success: true, org_id: orgId, items });
    } catch (err) {
      console.error(`${tag} activity failed:`, err.message);
      res.status(500).json({ success: false, error: `Failed to read ${label} activity` });
    }
  };
}

/** A router with GET /activity already mounted (used by the YouTube wrapper). */
function createGovernedActivityRouter(opts) {
  const router = Router();
  router.get('/activity', createGovernedActivityHandler(opts));
  return router;
}

module.exports = { createGovernedActivityRouter, createGovernedActivityHandler, requireOrgId, DEFAULT_STATUS_LABELS };
