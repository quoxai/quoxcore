/**
 * CO-P0 Brand Canon routes (auth service). docs/BRAND_CANON_P0_CONTRACT.md.
 *
 * Mount pattern mirrors routes/quoxhat.js: per-route requireAuth (NOT
 * router-level, the /internal route authenticates by service key), org
 * membership on every org route, org-owned writes gated on
 * ORG_MANAGE_SETTINGS (reads and check need membership only). Every brand
 * route checks hasPlugin(db, 'brandq', orgId): user routes refuse with the
 * house 402 { error: 'LICENSE_REQUIRED', plugin: 'brandq' } (routes/plugins.js,
 * routes/widgets.js), the internal resolve answers 200 { licensed: false } so
 * callers fall back to today's behaviour.
 *
 * Soft archive (POST .../archive, .../unarchive, write gate): an archived brand
 * is hidden from the list unless ?include_archived=1, still shows and has
 * history, and refuses resolve, check and the internal resolve (the drafting
 * seam) with 409 { error: 'brand_archived' }.
 *
 * POST .../default (write gate) moves the org default brand in one transaction;
 * an archived brand is refused 409 brand_archived; already default is a no-op.
 *
 * POST .../rename { name } (write gate) changes the display name only; the slug
 * (the stable id) never changes. A record change like archive, not a revision.
 *
 * DELETE .../:brand (write gate) is the PERMANENT delete: the brand, every
 * revision and so every rule. Rails: the brand must be archived (409
 * brand_not_archived; the default can never be archived), the caller must be a
 * person (403 human_caller_required), and a live ONE-SHOT step-up token (scope
 * 'override', bound to this org) is required via lib/stepUp.js
 * requireStepUpStrict, the same boundary as the instance-admin org delete
 * (routes/admin.js DELETE /orgs/:orgId). Refusals at the person and step-up
 * rails are audited as denied quox.brand.delete rows.
 */

import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { requireOrgMembership } from '../middleware/org.js';
import { Capabilities } from '../utils/policy.js';
import { resolveCap } from '../utils/resolveCap.js';
import { serviceKeyMatches } from '../utils/internalServiceAuth.js';
import { getDb } from '../db/index.js';
import { hasPlugin } from '../lib/entitlements.js';
import { resolveEffectiveBrand } from '../lib/brandCanon/resolve.js';
import { runBrandCheck } from '../lib/brandCanon/runCheck.js';
import { coverage, DEPTHS } from '../lib/brandCanon/discovery/coverage.js';
import { readFileSync } from 'node:fs';
import { isNonHumanPrincipal } from '../utils/principal.js';
import { requireStepUpStrict } from '../lib/stepUp.js';
import { createAuditEvent } from '../utils/helpers.js';
import {
    listBrands,
    getBrand,
    getDefaultBrand,
    getBrandHistory,
    createBrand,
    updateBrandDefinition,
    addBrandRule,
    setBrandRuleEnabled,
    archiveBrand,
    unarchiveBrand,
    setDefaultBrand,
    renameBrand,
    brandDeleteRefusal,
    hardDeleteBrand,
} from './brandCanonStore.js';

export const BRAND_PLUGIN_ID = 'brandq';
const MAX_CHECK_TEXT = 100000; // chars; bounds regex work per check request

// CO-P1 discovery bank: static data, loaded once at import (a missing or broken
// file fails the service at boot, not on first request).
const QUESTION_BANK = JSON.parse(readFileSync(new URL('../lib/brandCanon/discovery/questionBank.json', import.meta.url), 'utf8'));

function serviceKeyOk(req, res) {
    const expectedKey = process.env.INTERNAL_SERVICE_KEY;
    if (!expectedKey) { res.status(401).json({ error: 'Service key not configured' }); return false; }
    const serviceKey = req.headers['x-service-key'];
    if (!serviceKeyMatches(serviceKey, expectedKey)) { res.status(401).json({ error: 'Unauthorized' }); return false; }
    return true;
}

function brandLicensed(orgId) {
    try {
        return hasPlugin(getDb(), BRAND_PLUGIN_ID, orgId);
    } catch (err) {
        console.error('[brandCanon] brandq entitlement check failed, failing CLOSED:', err.message);
        return false;
    }
}

// Mount AFTER requireOrgMembership: req.org is the membership-validated org.
function requireBrandLicence(req, res, next) {
    const orgId = req.org?.id || req.params.orgId;
    if (brandLicensed(orgId)) return next();
    return res.status(402).json({ error: 'LICENSE_REQUIRED', plugin: BRAND_PLUGIN_ID });
}

function requireSettingsCap(req, res, next) {
    if (resolveCap(req, Capabilities.ORG_MANAGE_SETTINGS)) return next();
    return res.status(403).json({ error: 'insufficient_permissions' });
}

const gate = [requireAuth, requireOrgMembership, requireBrandLicence];
const writeGate = [...gate, requireSettingsCap];

function sendStoreResult(res, result, okStatus = 200) {
    if (result.ok) return res.status(okStatus).json(result.result);
    const status = result.status || 400;
    if (status === 404) return res.status(404).json({ error: 'brand_not_found', message: result.errors?.[0] });
    if (status === 409) return res.status(409).json({ error: result.code || 'conflict', message: result.errors?.[0] });
    return res.status(status).json({ error: 'invalid_brand', validation_errors: result.errors || [] });
}

function writer(req) {
    return { orgId: req.params.orgId, userId: req.user.id, ipAddress: req.ip, userAgent: req.get('user-agent') };
}

function str(v) {
    return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function truthyFlag(v) {
    return v === '1' || v === 'true' || v === 'yes';
}

/** 409 for a brand that is archived: it cannot be resolved for drafting or checking. */
function refuseArchived(res, brand) {
    return res.status(409).json({
        error: 'brand_archived',
        brand: brand.slug,
        message: `The brand '${brand.slug}' is archived, so it cannot be used. Unarchive it (quox brand unarchive ${brand.slug}) or pick another brand.`,
    });
}

const router = Router();

router.get('/orgs/:orgId/brands', ...gate, (req, res) => {
    try {
        res.json({ brands: listBrands(req.params.orgId, { includeArchived: truthyFlag(req.query.include_archived) }) });
    } catch (err) {
        console.error('[brandCanon] list error:', err);
        res.status(500).json({ error: 'failed_to_list_brands' });
    }
});

router.post('/orgs/:orgId/brands', ...writeGate, (req, res) => {
    try {
        const { name, slug, domains, definition, change_reason, is_default } = req.body || {};
        const result = createBrand({
            ...writer(req), name, slug, domains, definition,
            changeReason: change_reason || null,
            isDefault: is_default === undefined ? false : is_default,
        });
        sendStoreResult(res, result, 201);
    } catch (err) {
        console.error('[brandCanon] create error:', err);
        res.status(500).json({ error: 'failed_to_create_brand' });
    }
});

router.get('/orgs/:orgId/brands/:brand', ...gate, (req, res) => {
    try {
        let revision = null;
        if (req.query.revision !== undefined) {
            revision = Number(req.query.revision);
            if (!Number.isInteger(revision) || revision < 1) return res.status(400).json({ error: 'invalid_revision' });
        }
        const found = getBrand(req.params.orgId, req.params.brand, { revision });
        if (!found) return res.status(404).json({ error: revision ? 'brand_or_revision_not_found' : 'brand_not_found' });
        res.json(found);
    } catch (err) {
        console.error('[brandCanon] get error:', err);
        res.status(500).json({ error: 'failed_to_get_brand' });
    }
});

router.put('/orgs/:orgId/brands/:brand/definition', ...writeGate, (req, res) => {
    try {
        const { definition, change_reason } = req.body || {};
        if (definition === undefined) return res.status(400).json({ error: 'invalid_brand', validation_errors: ['definition is required'] });
        sendStoreResult(res, updateBrandDefinition({ ...writer(req), ref: req.params.brand, definition, changeReason: change_reason || null }));
    } catch (err) {
        console.error('[brandCanon] update error:', err);
        res.status(500).json({ error: 'failed_to_update_brand' });
    }
});

router.post('/orgs/:orgId/brands/:brand/rules', ...writeGate, (req, res) => {
    try {
        const { rule, layer, change_reason } = req.body || {};
        if (!rule) return res.status(400).json({ error: 'invalid_brand', validation_errors: ['rule is required'] });
        sendStoreResult(res, addBrandRule({ ...writer(req), ref: req.params.brand, rule, layer: layer ?? 'brand', changeReason: change_reason || null }));
    } catch (err) {
        console.error('[brandCanon] rule add error:', err);
        res.status(500).json({ error: 'failed_to_add_rule' });
    }
});

for (const [verb, enabled] of [['disable', false], ['enable', true]]) {
    router.post(`/orgs/:orgId/brands/:brand/rules/:ruleId/${verb}`, ...writeGate, (req, res) => {
        try {
            const { layer, change_reason } = req.body || {};
            sendStoreResult(res, setBrandRuleEnabled({
                ...writer(req), ref: req.params.brand, ruleId: req.params.ruleId,
                layer: layer ?? 'brand', enabled, changeReason: change_reason || null,
            }));
        } catch (err) {
            console.error(`[brandCanon] rule ${verb} error:`, err);
            res.status(500).json({ error: `failed_to_${verb}_rule` });
        }
    });
}

for (const [verb, fn] of [['archive', archiveBrand], ['unarchive', unarchiveBrand]]) {
    router.post(`/orgs/:orgId/brands/:brand/${verb}`, ...writeGate, (req, res) => {
        try {
            const { reason } = req.body || {};
            sendStoreResult(res, fn({ ...writer(req), ref: req.params.brand, reason: reason ?? null }));
        } catch (err) {
            console.error(`[brandCanon] ${verb} error:`, err);
            res.status(500).json({ error: `failed_to_${verb}_brand` });
        }
    });
}

// Move the org default brand (write gate). One default per org; an archived brand is refused 409 brand_archived.
router.post('/orgs/:orgId/brands/:brand/default', ...writeGate, (req, res) => {
    try {
        sendStoreResult(res, setDefaultBrand({ ...writer(req), ref: req.params.brand }));
    } catch (err) {
        console.error('[brandCanon] default error:', err);
        res.status(500).json({ error: 'failed_to_set_default_brand' });
    }
});

// Rename (write gate): display name only, the slug stays. 409 name_taken / name_is_slug / brand_archived.
router.post('/orgs/:orgId/brands/:brand/rename', ...writeGate, (req, res) => {
    try {
        sendStoreResult(res, renameBrand({ ...writer(req), ref: req.params.brand, name: (req.body || {}).name }));
    } catch (err) {
        console.error('[brandCanon] rename error:', err);
        res.status(500).json({ error: 'failed_to_rename_brand' });
    }
});

// PERMANENT delete (write gate + archived + person + one-shot step-up token). See the header comment.
router.delete('/orgs/:orgId/brands/:brand', ...writeGate, (req, res) => {
    const orgId = req.params.orgId;
    const denied = (refused, extra = {}) => createAuditEvent({
        orgId, actorType: 'user', actorId: req.user.id,
        action: 'quox.brand.delete', targetType: 'brand', targetId: String(req.params.brand).slice(0, 128),
        status: 'denied', ipAddress: req.ip, userAgent: req.get('user-agent'),
        metadata: { refused, ...extra },
    });
    try {
        // Record rails first, so nobody is asked for a PIN for a delete that cannot happen.
        const refusal = brandDeleteRefusal(orgId, req.params.brand);
        if (refusal) return sendStoreResult(res, refusal);
        if (isNonHumanPrincipal(req)) {
            denied('non_human', { http_status: 403 });
            return res.status(403).json({
                error: 'human_caller_required',
                message: 'Agent identities, service keys and MCP tokens cannot permanently delete a brand. A person must run quox brand delete in their own terminal.',
            });
        }
        if (!requireStepUpStrict(req, res, { scope: 'override', orgId, what: 'Permanently deleting a brand' })) {
            denied('step_up', { reason: res.locals.stepUpRefusal || 'unknown', http_status: 403 });
            return;
        }
        sendStoreResult(res, hardDeleteBrand({ ...writer(req), ref: req.params.brand, extraMeta: { step_up: true } }));
    } catch (err) {
        console.error('[brandCanon] delete error:', err);
        res.status(500).json({ error: 'failed_to_delete_brand' });
    }
});

router.get('/orgs/:orgId/brands/:brand/history', ...gate, (req, res) => {
    try {
        const h = getBrandHistory(req.params.orgId, req.params.brand);
        if (!h) return res.status(404).json({ error: 'brand_not_found' });
        res.json({ revisions: h.revisions });
    } catch (err) {
        console.error('[brandCanon] history error:', err);
        res.status(500).json({ error: 'failed_to_get_history' });
    }
});

router.get('/orgs/:orgId/brands/:brand/resolve', ...gate, (req, res) => {
    try {
        const found = getBrand(req.params.orgId, req.params.brand);
        if (!found) return res.status(404).json({ error: 'brand_not_found' });
        if (found.brand.archived) return refuseArchived(res, found.brand);
        res.json(resolveEffectiveBrand(found.definition, { audience: str(req.query.audience), channel: str(req.query.channel) }));
    } catch (err) {
        console.error('[brandCanon] resolve error:', err);
        res.status(500).json({ error: 'failed_to_resolve_brand' });
    }
});

router.post('/orgs/:orgId/brands/:brand/check', ...gate, async (req, res) => {
    try {
        const { text, audience, channel } = req.body || {};
        if (typeof text !== 'string') return res.status(400).json({ error: 'text_required' });
        if (text.length > MAX_CHECK_TEXT) return res.status(413).json({ error: 'text_too_large', max_chars: MAX_CHECK_TEXT });
        const found = getBrand(req.params.orgId, req.params.brand);
        if (!found) return res.status(404).json({ error: 'brand_not_found' });
        if (found.brand.archived) return refuseArchived(res, found.brand);
        const effective = resolveEffectiveBrand(found.definition, { audience: str(audience), channel: str(channel) });
        // User regexes run in a killable worker; a timeout or worker failure FAILS CLOSED.
        // Capped per org (2) and per process (8); a client that goes away aborts its worker.
        const abort = new AbortController();
        const onClose = () => { if (!res.writableEnded) abort.abort(); };
        res.once('close', onClose);
        let out;
        try {
            out = await runBrandCheck(req.params.orgId, effective, text, { signal: abort.signal });
        } finally {
            res.off('close', onClose);
        }
        if (!out.ok && out.error === 'check_aborted') return;
        if (!out.ok && out.error === 'check_busy') {
            res.set('Retry-After', '2');
            return res.status(429).json({ error: 'check_busy', pass: false });
        }
        if (!out.ok && out.error === 'check_timeout') return res.status(422).json({ error: 'check_timeout', pass: false });
        if (!out.ok) return res.status(500).json({ error: 'check_failed', pass: false });
        res.json({ ...out.result, brand_id: found.brand.id, revision: found.revision, digest: found.digest });
    } catch (err) {
        console.error('[brandCanon] check error:', err);
        res.status(500).json({ error: 'failed_to_check_text' });
    }
});

// CO-P1 discovery: coverage map (docs/BRAND_CANON_P1_CONTRACT.md "Coverage"). Read gate.
router.get('/orgs/:orgId/brands/:brand/coverage', ...gate, (req, res) => {
    try {
        const depth = req.query.depth === undefined ? 'quick' : String(req.query.depth);
        if (!DEPTHS.includes(depth)) return res.status(400).json({ error: 'invalid_depth', allowed: DEPTHS });
        const found = getBrand(req.params.orgId, req.params.brand);
        if (!found) return res.status(404).json({ error: 'brand_not_found' });
        res.json({ brand_id: found.brand.id, revision: found.revision, ...coverage(found.definition, QUESTION_BANK, { depth }) });
    } catch (err) {
        console.error('[brandCanon] coverage error:', err);
        res.status(500).json({ error: 'failed_to_compute_coverage' });
    }
});

// CO-P1 discovery: the question bank itself (read gate: licensed + member).
router.get('/orgs/:orgId/brand-discovery/bank', ...gate, (req, res) => {
    res.json(QUESTION_BANK);
});

// Internal: service-key auth for the collector seam (lib/brandCanonClient.js).
// Unlicensed = 200 { licensed: false } so the caller keeps today's behaviour.
router.get('/internal/orgs/:orgId/brand/resolve', (req, res) => {
    if (!serviceKeyOk(req, res)) return;
    try {
        const orgId = req.params.orgId;
        if (!brandLicensed(orgId)) return res.json({ licensed: false, brand: null, effective: null });
        const ref = str(req.query.brand);
        const found = ref ? getBrand(orgId, ref) : getDefaultBrand(orgId);
        if (!found) return res.json({ licensed: true, brand: null, effective: null });
        if (found.brand.archived) return refuseArchived(res, found.brand);
        res.json({
            licensed: true,
            brand: { id: found.brand.id, slug: found.brand.slug, revision: found.revision, digest: found.digest },
            effective: resolveEffectiveBrand(found.definition, { audience: str(req.query.audience), channel: str(req.query.channel) }),
        });
    } catch (err) {
        console.error('[brandCanon] internal resolve error:', err);
        res.status(500).json({ error: 'failed_to_resolve' });
    }
});

export default router;
