/**
 * FND_01M7TZYBYHEN2H8SFWHDV18VD1 (BROWSERQ-SEC): the org's vault lease enforcement switch
 * (utils/leaseEnforcement.js, off | advisory | enforced).
 *
 * GET /api/orgs/:orgId/vault/lease-enforcement  any org member: the effective mode, explicit, source
 * PUT /api/orgs/:orgId/vault/lease-enforcement  org settings admin. Strengthening is allowed as
 *     before. WEAKENING (against the current effective mode, implicit post-cutoff 'enforced'
 *     included) needs a PERSON caller (agents, attach leases, service accounts, MCP tokens get 403
 *     human_required) with a live one-shot step-up token (requireStepUpStrict, scope 'override'),
 *     and writes a vault.lease_policy_downgraded audit row. The general PATCH /api/orgs/:orgId
 *     can only strengthen it (utils/orgSettingsMerge.js).
 */

import { Router } from 'express';
import { authenticate, requireOrg } from '../middleware/authenticate.js';
import { requireOrgScope, requireCapability } from '../middleware/authorize.js';
import { Capabilities } from '../utils/policy.js';
import { isNonHumanPrincipal } from '../utils/principal.js';
import { requireStepUpStrict } from '../lib/stepUp.js';
import { logAudit, AuditActions } from '../utils/audit.js';
import { LEASE_ENFORCEMENT_MODES, getLeaseEnforcementMode, getLeaseEnforcementState, setLeaseEnforcementMode } from '../utils/leaseEnforcement.js';
import { LEASE_MODE_RANK } from '../utils/orgSettingsMerge.js';

const router = Router();

// lease_enforcement + options are the original shape; mode/explicit/source say where the mode comes from.
const view = (orgId) => {
    const state = getLeaseEnforcementState(orgId);
    return { lease_enforcement: state.mode, options: [...LEASE_ENFORCEMENT_MODES], ...state };
};

router.get('/orgs/:orgId/vault/lease-enforcement', authenticate(), requireOrg(), requireOrgScope(), (req, res) => {
    try {
        res.json(view(req.params.orgId));
    } catch (err) {
        console.error('[Vault] lease enforcement read failed:', err.message);
        res.status(500).json({ error: 'internal_error' });
    }
});

router.put('/orgs/:orgId/vault/lease-enforcement', authenticate(), requireOrg(), requireOrgScope(), requireCapability(Capabilities.ORG_MANAGE_SETTINGS), (req, res) => {
    const orgId = req.params.orgId;
    const next = req.body?.lease_enforcement;
    if (!LEASE_ENFORCEMENT_MODES.includes(next)) {
        return res.status(400).json({ error: 'invalid_mode', message: `lease_enforcement must be one of ${LEASE_ENFORCEMENT_MODES.join(', ')}` });
    }
    try {
        const before = getLeaseEnforcementMode(orgId);
        const weakening = LEASE_MODE_RANK[next] < LEASE_MODE_RANK[before];
        const denied = (actorType, actorId, metadata) => logAudit({
            action: AuditActions.VAULT_LEASE_POLICY_DOWNGRADED,
            actor: { type: actorType, id: actorId },
            orgId,
            target: { type: 'org', id: orgId },
            status: 'denied',
            request: req,
            metadata: { scope: 'org', from: before, to: next, ...metadata },
        });
        if (weakening) {
            if (isNonHumanPrincipal(req) || req.serviceAccount) {
                denied(req.serviceAccount ? 'service_account' : 'user', req.serviceAccount?.id || req.user?.id, { refused: 'non_human' });
                return res.status(403).json({
                    error: 'human_required',
                    message: 'Only a signed-in person with a step-up PIN can weaken vault lease enforcement. Agents, attach leases and service accounts cannot.',
                });
            }
            if (!requireStepUpStrict(req, res, { scope: 'override', orgId, what: 'Weakening vault lease enforcement' })) {
                denied('user', req.user.id, { refused: 'step_up', reason: res.locals.stepUpRefusal || 'unknown' });
                return;
            }
        }
        setLeaseEnforcementMode(orgId, next);
        logAudit({
            action: weakening ? AuditActions.VAULT_LEASE_POLICY_DOWNGRADED : AuditActions.VAULT_LEASE_ENFORCEMENT_UPDATED,
            actor: { type: 'user', id: req.user.id },
            orgId,
            target: { type: 'org', id: orgId },
            status: 'success',
            request: req,
            metadata: { scope: 'org', from: before, to: next },
        });
        res.json(view(orgId));
    } catch (err) {
        console.error('[Vault] lease enforcement update failed:', err.message);
        res.status(500).json({ error: 'internal_error' });
    }
});

export default router;
