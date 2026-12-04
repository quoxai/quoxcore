/**
 * BROWSERQ P0-B: the per-org Browser-Q act-site policy (utils/actSitePolicy.js).
 *
 * GET  /api/orgs/:orgId/browserq/site-policy           any org member: what the org's browser may reach
 * PUT  /api/orgs/:orgId/browserq/site-policy           org settings admin, human only; widening to
 *                                                      allow_public also needs a step-up PIN
 * GET  /api/internal/orgs/:orgId/browserq/site-policy  service key: read by the collector, which
 *                                                      joins it with the org allowlist for ScreenCap
 */

import { Router } from 'express';
import { authenticate, requireOrg } from '../middleware/authenticate.js';
import { requireOrgScope, requireCapability } from '../middleware/authorize.js';
import { Capabilities } from '../utils/policy.js';
import { requireHumanDecider } from '../utils/principal.js';
import { requireStepUpAlways } from '../lib/stepUp.js';
import { logAudit } from '../utils/audit.js';
import { serviceKeyMatches } from '../utils/internalServiceAuth.js';
import { ACT_SITE_POLICIES, getActSitePolicy, setActSitePolicy } from '../utils/actSitePolicy.js';

const router = Router();

const NOTICE = {
    deny_by_default: 'Browser-Q can only act on sites on your organisation allowlist. Internal addresses are always blocked.',
    allow_public: 'Browser-Q can act on any public website. Internal addresses are always blocked. Switch to deny_by_default to limit it to your allowlist.',
};

const LEGACY_NOTICE = 'This organisation existed before the Browser-Q site policy and its setting is not saved, so it keeps allow_public: Browser-Q can act on any public website. Save a policy to make the choice explicit.';

function view(orgId) {
    const { policy, source } = getActSitePolicy(orgId);
    return { act_site_policy: policy, source, options: [...ACT_SITE_POLICIES], notice: source === 'legacy_default' ? LEGACY_NOTICE : NOTICE[policy] };
}

router.get('/orgs/:orgId/browserq/site-policy', authenticate(), requireOrg(), requireOrgScope(), (req, res) => {
    try {
        res.json(view(req.params.orgId));
    } catch (err) {
        console.error('[BrowserQ] site policy read failed:', err.message);
        res.status(500).json({ error: 'internal_error' });
    }
});

router.put('/orgs/:orgId/browserq/site-policy', authenticate(), requireOrg(), requireOrgScope(), requireCapability(Capabilities.ORG_MANAGE_SETTINGS), async (req, res) => {
    if (!requireHumanDecider(req, res)) return;
    const next = req.body?.act_site_policy;
    if (!ACT_SITE_POLICIES.includes(next)) {
        return res.status(400).json({ error: 'invalid_policy', message: `act_site_policy must be one of ${ACT_SITE_POLICIES.join(', ')}` });
    }
    const orgId = req.params.orgId;
    const before = getActSitePolicy(orgId).policy;
    // Widening what the org's browser can reach is a person's call, with a PIN.
    if (next === 'allow_public' && before !== 'allow_public') {
        if (!await requireStepUpAlways(req, res, { orgId })) return;
    }
    try {
        setActSitePolicy(orgId, next);
        logAudit({
            action: 'browserq.site_policy.updated',
            actor: { type: 'user', id: req.user.id },
            orgId,
            target: { type: 'org', id: orgId },
            status: 'success',
            request: req,
            metadata: { from: before, to: next },
        });
        res.json(view(orgId));
    } catch (err) {
        console.error('[BrowserQ] site policy update failed:', err.message);
        res.status(500).json({ error: 'internal_error' });
    }
});

export function internalActSitePolicyHandler(req, res) {
    if (!serviceKeyMatches(req.headers['x-service-key'], process.env.INTERNAL_SERVICE_KEY)) {
        return res.status(401).json({ error: 'Unauthorized' });
    }
    try {
        res.json(view(req.params.orgId));
    } catch (err) {
        console.error('[BrowserQ] internal site policy read failed:', err.message);
        res.status(500).json({ error: 'internal_error' });
    }
}

export default router;
