/**
 * wazuh route guards (WAZ-2, engagement ENG_01M62W464V0EQGEBYZAEGB1FY3).
 *
 * Mirrors routes/kuma.js: the org is ALWAYS the authenticated principal's (req.user.org_id), never a
 * body, query or header value, and there is no 'system' fallback. An internal service key carries no
 * org, so it is refused (org_required) on the org-scoped routes; the only service-key route is
 * /api/internal/wazuh/approvals/decide, which does not use these guards.
 *
 *   requireWazuhOrg    any authenticated member of an org (reads)
 *   requireWazuhAdmin  an org member with role admin/owner (writes, proposals, the proxy)
 */
'use strict';

const ADMIN_ROLES = new Set(['admin', 'owner']);

function wazuhOrgOf(req) {
  const o = req && req.user && (req.user.org_id || req.user.orgId);
  return typeof o === 'string' && o ? o : null;
}

function requireWazuhOrg(req, res, next) {
  if (!wazuhOrgOf(req)) return res.status(403).json({ success: false, error: 'organisation required', error_code: 'org_required' });
  return next();
}

function requireWazuhAdmin(req, res, next) {
  if (!wazuhOrgOf(req)) return res.status(403).json({ success: false, error: 'organisation required', error_code: 'org_required' });
  const role = req.user && req.user.dashboardRole;
  if (!ADMIN_ROLES.has(role)) {
    return res.status(403).json({ success: false, error: 'admin role required for Wazuh changes and the Wazuh proxy', error_code: 'admin_required' });
  }
  return next();
}

module.exports = { wazuhOrgOf, requireWazuhOrg, requireWazuhAdmin };
