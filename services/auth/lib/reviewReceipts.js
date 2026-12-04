/**
 * TRUST-LAYER DI-1: review receipts. A receipt is a signed statement that a reviewer judged ONE exact patch:
 * the base..head patch digest (definition: cli/lib/review/patchDigest.js, mirrored in
 * scripts/guards/review-patch-digest.mjs). The CI gate (scripts/guards/check-review-receipt.mjs) recomputes
 * that digest itself, so a commit added after the review does not inherit it.
 *
 * Signed exactly like the LOOSEN-GUARD loosening attestation (routes/inbox.js looseningAttestation):
 * base64url(JSON) + "." + signWithApprovalKey(b64).signature, with the same auth WARD key, so
 * scripts/guards/loosening-attestation-key.json verifies it offline.
 *
 * What the server vouches for (statement.server_verified): the org, the reviewer's user id and actor type
 * (from the authenticated token and the users row, never the body), the time and the receipt id. Everything
 * in statement.asserted (reviewer session, author session, provider, model) is the CALLER's claim and is
 * labelled so; repo/base/head/digest/verdict/findings/note are the claim being signed, checkable offline by
 * recomputing the digest. Append-only: no update, no delete (migrations/148-review-receipts.sql).
 */
import { createHash } from 'node:crypto';
import { getDb, prepare } from '../db/index.js';
import { ulid } from '../utils/helpers.js';
import { signWithApprovalKey } from './approvalEvents.js';
import { witnessApprovalEvent } from './wardAdapter.js';

export const SERVER_VERIFIED = Object.freeze(['org_id', 'reviewer.user_id', 'reviewer.actor_type', 'reviewed_at', 'receipt_id']);
const SHA_RE = /^[0-9a-f]{7,40}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const FINDING_RE = /^FND_[0-9A-Z]{26}$/;
const SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:@-]{0,79}$/;
const MAX_FINDINGS = 100;
const MAX_LIST = 200;

export class ReviewInputError extends Error {
    constructor(field, message, code = 'invalid_review') { super(message); this.field = field; this.code = code; }
}

const lowerHex = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
function optText(v, field, max) {
    if (v == null || v === '') return null;
    if (typeof v !== 'string') throw new ReviewInputError(field, `${field} must be a string`);
    if (v.length > max) throw new ReviewInputError(field, `${field} is longer than ${max} characters`);
    return v;
}

/** Validate a POST body into the claim fields. Never reads reviewer identity from the body. Throws ReviewInputError. */
export function validateReviewInput(b = {}) {
    const base = lowerHex(b.base_sha); const head = lowerHex(b.head_sha); const digest = lowerHex(b.patch_digest);
    if (!SHA_RE.test(base)) throw new ReviewInputError('base_sha', 'base_sha must be a 7 to 40 character hex commit id');
    if (!SHA_RE.test(head)) throw new ReviewInputError('head_sha', 'head_sha must be a 7 to 40 character hex commit id');
    if (!DIGEST_RE.test(digest)) throw new ReviewInputError('patch_digest', 'patch_digest must be a sha256 hex digest (64 hex characters)');
    if (b.verdict !== 'pass' && b.verdict !== 'fail') throw new ReviewInputError('verdict', 'verdict must be pass or fail');
    const findings = b.findings == null ? [] : b.findings;
    if (!Array.isArray(findings) || findings.length > MAX_FINDINGS || !findings.every((f) => typeof f === 'string' && FINDING_RE.test(f))) {
        throw new ReviewInputError('findings', `findings must be a list of up to ${MAX_FINDINGS} ids shaped FND_<26 characters>`);
    }
    const session = typeof b.session === 'string' ? b.session.trim() : '';
    const author = typeof b.author_session === 'string' ? b.author_session.trim() : '';
    if (!SESSION_RE.test(session)) throw new ReviewInputError('session', 'session (the reviewer session name) is required');
    if (!SESSION_RE.test(author)) throw new ReviewInputError('author_session', 'author_session (the session that wrote the change) is required');
    if (session.toLowerCase() === author.toLowerCase()) {
        throw new ReviewInputError('session', `the reviewer session (${session}) is the author session; a review must be independent`, 'reviewer_is_author');
    }
    return {
        repo: optText(b.repo, 'repo', 200), base_sha: base, head_sha: head, patch_digest: digest, verdict: b.verdict,
        findings: [...new Set(findings)], note: optText(b.note, 'note', 2000),
        asserted: { session, author_session: author, provider: optText(b.provider, 'provider', 80), model: optText(b.model, 'model', 120) },
    };
}

/** Sign and store one receipt. reviewer = { user_id, actor_type } from the authenticated principal. */
export function createReviewReceipt({ orgId, reviewer, claim }) {
    getDb();
    const receiptId = `RVW_${ulid()}`;
    const reviewedAt = new Date().toISOString();
    const statement = {
        type: 'quox.review-receipt', v: 1, org_id: orgId, repo: claim.repo,
        base_sha: claim.base_sha, head_sha: claim.head_sha, patch_digest: claim.patch_digest,
        verdict: claim.verdict, findings: claim.findings, note: claim.note,
        reviewer: { user_id: reviewer.user_id, actor_type: reviewer.actor_type },
        asserted: claim.asserted,
        server_verified: [...SERVER_VERIFIED],
        reviewed_at: reviewedAt, receipt_id: receiptId,
    };
    const b64 = Buffer.from(JSON.stringify(statement), 'utf8').toString('base64url');
    const { signature, keyId } = signWithApprovalKey(b64);
    prepare(`INSERT INTO review_receipts (id, org_id, repo, base_sha, head_sha, patch_digest, verdict, findings_json, note,
        reviewer_user_id, reviewer_actor_type, reviewer_session, asserted_json, statement_b64, signature, key_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        receiptId, orgId, claim.repo, claim.base_sha, claim.head_sha, claim.patch_digest, claim.verdict, JSON.stringify(claim.findings), claim.note,
        reviewer.user_id, reviewer.actor_type, claim.asserted.session.toLowerCase(), JSON.stringify(claim.asserted), b64, signature, keyId || null, reviewedAt,
    );
    return { receipt_id: receiptId, attestation: `${b64}.${signature}`, statement, key_id: keyId || null };
}

function recordWitness(receiptId, orgId, entryId) {
    try {
        prepare(`INSERT INTO review_receipt_witness (id, receipt_id, org_id, witnessed, ward_entry_id) VALUES (?, ?, ?, ?, ?)`)
            .run(`RVW_W_${ulid()}`, receiptId, orgId, entryId ? 1 : 0, entryId || null);
    } catch (e) {
        console.warn('[ReviewReceipts] witness outcome not recorded for %s: %s', receiptId, e.message);
    }
}

/**
 * Best-effort WARD witness of the attestation hash (the approval-event witness route: event_id = receipt id,
 * event_hash = sha256 of the attestation). Never throws; resolves to true/false. A failure is queued for retry
 * by wardAdapter and recorded here as witnessed=0.
 */
export async function witnessReviewReceipt({ receipt_id, attestation, statement }) {
    try {
        const entryId = await witnessApprovalEvent({ id: receipt_id, event_hash: createHash('sha256').update(attestation).digest('hex'), created_at: statement.reviewed_at });
        recordWitness(receipt_id, statement.org_id, entryId);
        return !!entryId;
    } catch (e) {
        console.warn('[ReviewReceipts] witness failed for %s: %s', receipt_id, e.message);
        recordWitness(receipt_id, statement.org_id, null);
        return false;
    }
}

function rowView(r) {
    const asserted = JSON.parse(r.asserted_json || '{}');
    const w = prepare(`SELECT witnessed, ward_entry_id FROM review_receipt_witness WHERE receipt_id = ? ORDER BY witnessed DESC, created_at DESC LIMIT 1`).get(r.id);
    return {
        receipt_id: r.id, repo: r.repo, base_sha: r.base_sha, head_sha: r.head_sha, patch_digest: r.patch_digest, verdict: r.verdict,
        findings: JSON.parse(r.findings_json || '[]'), note: r.note,
        reviewer: { user_id: r.reviewer_user_id, actor_type: r.reviewer_actor_type },
        reviewer_session: asserted.session || null, author_session: asserted.author_session || null, asserted,
        reviewed_at: r.created_at, attestation: `${r.statement_b64}.${r.signature}`, key_id: r.key_id,
        witnessed: w ? w.witnessed === 1 : null, ward_entry_id: w ? w.ward_entry_id : null,
    };
}

/** Split a comma list (string or array) into trimmed lower-case values; throws ReviewInputError past MAX_LIST or on bad shape. */
export function parseList(v, field, re) {
    if (v == null || v === '') return [];
    const parts = (Array.isArray(v) ? v : [v]).flatMap((x) => String(x).split(',')).map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (parts.length > MAX_LIST) throw new ReviewInputError(field, `at most ${MAX_LIST} values in ${field}`);
    for (const p of parts) if (!re.test(p)) throw new ReviewInputError(field, `${field} has a value that is not ${re === DIGEST_RE ? 'a sha256 hex digest' : 'a hex commit id'}`);
    return parts;
}
export const SHA_LIST_RE = SHA_RE;
export const DIGEST_LIST_RE = DIGEST_RE;

/** Receipts in one org whose head matches (full id, or a prefix for a short id) or whose patch digest matches. */
export function listReviewReceipts(orgId, { heads = [], digests = [] } = {}) {
    getDb();
    const where = []; const params = [orgId];
    for (const h of heads) { if (h.length === 40) { where.push('head_sha = ?'); params.push(h); } else { where.push('head_sha LIKE ?'); params.push(`${h}%`); } }
    if (digests.length) { where.push(`patch_digest IN (${digests.map(() => '?').join(',')})`); params.push(...digests); }
    if (!where.length) return [];
    return prepare(`SELECT * FROM review_receipts WHERE org_id = ? AND (${where.join(' OR ')}) ORDER BY created_at, id LIMIT 1000`).all(...params).map(rowView);
}

export function getReviewReceipt(orgId, receiptId) {
    getDb();
    const r = prepare(`SELECT * FROM review_receipts WHERE org_id = ? AND id = ?`).get(orgId, receiptId);
    return r ? rowView(r) : null;
}

/**
 * For each commit (sha, optionally its own patch digest at the same position): the distinct reviewer sessions with a
 * PASS receipt matching that head or that digest, each session counted once.
 */
export function missingReviews(orgId, shas, digests, need = 2) {
    getDb();
    const results = shas.map((sha, i) => {
        const d = digests[i] || null;
        const where = [sha.length === 40 ? 'head_sha = ?' : 'head_sha LIKE ?']; const params = [orgId, sha.length === 40 ? sha : `${sha}%`];
        if (d) { where.push('patch_digest = ?'); params.push(d); }
        const sessions = prepare(`SELECT DISTINCT reviewer_session FROM review_receipts WHERE org_id = ? AND verdict = 'pass' AND (${where.join(' OR ')}) ORDER BY reviewer_session`)
            .all(...params).map((r) => r.reviewer_session);
        return { sha, patch_digest: d, sessions, count: sessions.length, missing: sessions.length < need };
    });
    return { require: need, results, missing_count: results.filter((r) => r.missing).length };
}
