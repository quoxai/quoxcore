'use strict';

/**
 * BROWSERQ P0-B (owner decision 2026-11-13, card 01K7AMB4M6YW6QWXB2MQ79QHC9, option b).
 *
 * GET /api/internal/browserq/site-policy?org_id=<org>   (X-Service-Key only)
 *
 * The one read ScreenCap makes to enforce an org's Browser-Q act-site policy. It joins:
 *   - act_site_policy (deny_by_default | allow_public), stored in auth's org settings
 *     (services/auth/utils/actSitePolicy.js), read via auth's internal route;
 *   - the org's allowlist, which IS the Qlarity per-org allowlist (aee migration 016,
 *     lib/qlarityAllowlistStore.js): one list for both products, managed at /api/v1/qlarity-allowlist.
 *
 * No licence gate here: the act-site policy applies to every org using Browser-Q, Qlarity licence or
 * not. Any failure is a non-2xx so ScreenCap fails CLOSED rather than guessing a policy.
 */

function createBrowserqSitePolicyHandler({ authBaseUrl, buildHeaders, allowlist, fetchImpl = (...a) => fetch(...a), verifyServiceKey }) {
  return async function browserqSitePolicyHandler(req, res) {
    if (!verifyServiceKey(req)) return res.status(401).json({ error: 'unauthorized' });
    const orgId = req.query && req.query.org_id ? String(req.query.org_id) : '';
    if (!orgId) return res.status(400).json({ error: 'org_id is required' });

    let policy;
    try {
      const r = await fetchImpl(`${authBaseUrl}/api/internal/orgs/${encodeURIComponent(orgId)}/browserq/site-policy`, {
        headers: buildHeaders(), signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return res.status(502).json({ error: 'site_policy_unavailable', detail: `auth returned HTTP ${r.status}` });
      policy = await r.json();
    } catch (err) {
      return res.status(502).json({ error: 'site_policy_unavailable', detail: (err && err.message) || 'auth unreachable' });
    }

    let origins;
    try {
      origins = allowlist.originsFor({ orgId });
    } catch (err) {
      return res.status(503).json({ error: 'allowlist_unavailable', detail: (err && err.message) || 'storage unavailable' });
    }

    res.json({
      org_id: orgId,
      act_site_policy: policy.act_site_policy,
      source: policy.source || null,
      notice: policy.notice || null,
      origins,
    });
  };
}

module.exports = { createBrowserqSitePolicyHandler };
