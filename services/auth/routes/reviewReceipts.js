/**
 * TRUST-LAYER DI-1: review receipts (see lib/reviewReceipts.js for what is signed and what is only asserted).
 *
 *   POST /orgs/:orgId/reviews                       attest: sign + store one receipt (201)
 *   GET  /orgs/:orgId/reviews?head=<sha>[,..]&patch_digest=<sha256>[,..]   show: receipts matching either
 *   GET  /orgs/:orgId/reviews/missing?shas=a,b&digests=d1,d2&require=2       per commit: distinct PASS sessions
 *   GET  /orgs/:orgId/reviews/:receiptId            one receipt
 *
 * Org scope: the caller must be an ACTIVE member of :orgId. An unknown org, a deleted org and another org's id
 * all answer the SAME 404 body, so a caller cannot tell another org exists; a receipt id is looked up only
 * inside :orgId, so another org's receipt is the same 404 as an unknown one. There is no update or delete route.
 * requireAuth is per route (never router.use), so this router cannot intercept other /api routes.
 */
import { Router } from 'express';
import { prepare } from '../db/index.js';
import { requireAuth } from '../middleware/auth.js';
import { getApprovalSigningPublicKey } from '../lib/approvalEvents.js';
import { isNonHumanPrincipal, userRowIsNonHuman } from '../utils/principal.js';
import {
    validateReviewInput, createReviewReceipt, witnessReviewReceipt, listReviewReceipts, getReviewReceipt, missingReviews,
    parseList, ReviewInputError, SHA_LIST_RE, DIGEST_LIST_RE,
} from '../lib/reviewReceipts.js';

const router = Router();
const NOT_FOUND = Object.freeze({ error: 'not_found', message: 'No such organization or review receipt here.' });
const RECEIPT_ID_RE = /^RVW_[0-9A-Z]{26}$/;

/** Active member of a live org, else the one 404 (unknown org == other org == deleted org). */
function requireActiveMember(req, res, next) {
    const orgId = String(req.params.orgId || '');
    const row = prepare(`SELECT om.status FROM orgs o JOIN org_memberships om ON om.org_id = o.id
        WHERE o.id = ? AND o.deleted_at IS NULL AND om.user_id = ? AND om.status = 'active' LIMIT 1`).get(orgId, req.user && req.user.id);
    if (!row) return res.status(404).json(NOT_FOUND);
    return next();
}

function sendInputError(res, e) {
    return res.status(400).json({ error: e.code, field: e.field, message: e.message });
}

function reviewerOf(req) {
    const u = prepare(`SELECT actor_type, metadata_json FROM users WHERE id = ?`).get(req.user.id);
    const agent = isNonHumanPrincipal(req) || userRowIsNonHuman(u);
    return { user_id: req.user.id, actor_type: agent ? 'agent' : 'human' };
}

router.post('/orgs/:orgId/reviews', requireAuth, requireActiveMember, (req, res) => {
    let claim;
    try { claim = validateReviewInput(req.body || {}); } catch (e) {
        if (e instanceof ReviewInputError) return sendInputError(res, e);
        throw e;
    }
    try {
        const receipt = createReviewReceipt({ orgId: req.params.orgId, reviewer: reviewerOf(req), claim });
        // Best effort, never blocks the response: the outcome is recorded in review_receipt_witness and shown by GET.
        witnessReviewReceipt(receipt).catch(() => {});
        return res.status(201).json({
            receipt_id: receipt.receipt_id, attestation: receipt.attestation, statement: receipt.statement, key_id: receipt.key_id,
            witnessed: false, witness: 'pending',
        });
    } catch (e) {
        console.error('[Reviews] attest failed:', e.message);
        return res.status(503).json({ error: 'review_store_unavailable', message: 'The review receipt could not be signed or stored; nothing was recorded.' });
    }
});

router.get('/orgs/:orgId/reviews/missing', requireAuth, requireActiveMember, (req, res) => {
    let shas; let digests; let need = 2;
    try {
        shas = parseList(req.query.shas, 'shas', SHA_LIST_RE);
        digests = parseList(req.query.digests, 'digests', DIGEST_LIST_RE);
        if (!shas.length) throw new ReviewInputError('shas', 'shas (a comma list of commit ids) is required');
        if (digests.length && digests.length !== shas.length) throw new ReviewInputError('digests', 'digests must line up with shas (one per commit, same order)');
        if (req.query.require != null) {
            if (!/^[1-9][0-9]?$/.test(String(req.query.require))) throw new ReviewInputError('require', 'require must be a whole number from 1 to 99');
            need = Number(req.query.require);
        }
    } catch (e) {
        if (e instanceof ReviewInputError) return sendInputError(res, e);
        throw e;
    }
    return res.json(missingReviews(req.params.orgId, shas, digests, need));
});

// quox#2061: the public key that verifies this instance's review receipts, for verifiers with no repo checkout (chat).
// Registered before /:receiptId so 'key' is never read as a receipt id. Served by the same instance that signs, so a
// check against it proves the receipt is unaltered since signing, not that an independent party vouches for the key.
router.get('/orgs/:orgId/reviews/key', requireAuth, requireActiveMember, (req, res) => {
    const key = getApprovalSigningPublicKey();
    if (!key) return res.status(503).json({ error: 'no_signing_key', message: 'This instance has not created its signing key yet, so no review receipt exists to verify.' });
    res.json({ ...key, served_by: 'instance' });
});

router.get('/orgs/:orgId/reviews/:receiptId', requireAuth, requireActiveMember, (req, res) => {
    const id = String(req.params.receiptId || '');
    const receipt = RECEIPT_ID_RE.test(id) ? getReviewReceipt(req.params.orgId, id) : null;
    if (!receipt) return res.status(404).json(NOT_FOUND);
    return res.json({ receipt });
});

router.get('/orgs/:orgId/reviews', requireAuth, requireActiveMember, (req, res) => {
    let heads; let digests;
    try {
        heads = parseList(req.query.head, 'head', SHA_LIST_RE);
        digests = parseList(req.query.patch_digest, 'patch_digest', DIGEST_LIST_RE);
        if (!heads.length && !digests.length) throw new ReviewInputError('head', 'give head=<commit id> or patch_digest=<sha256>');
    } catch (e) {
        if (e instanceof ReviewInputError) return sendInputError(res, e);
        throw e;
    }
    return res.json({ receipts: listReviewReceipts(req.params.orgId, { heads, digests }) });
});

export default router;
