/**
 * VULCAN #447 slice 2 (FND_01M72ZJTRVBP4JT5FRVKR8TYAV): HUMAN DECISION TOKENS.
 *
 * The internal resolve (POST /api/internal/orgs/:orgId/inbox/:itemId/resolve) is reached with a
 * service key. A service key proves which SERVICE is calling, never that a person decided, so a
 * header claim `x-actor-type: human` is only a claim. A human decision is PROVEN only by something
 * the person's own authenticated request produced at auth: this token.
 *
 * Minted by POST /api/orgs/:orgId/inbox/:itemId/human-decision-token, which runs on a USER JWT
 * (never the service key), refuses non-human principals, applies the same item authority and
 * step-up gate as /respond, and binds the token to {org, item, user, decision, step_up}. The
 * relaying service forwards it in `x-human-decision`; the internal resolve verifies every bound
 * field and spends the nonce once (durable ledger, migrations/134-human-decision-nonces.sql).
 *
 * Format: `hdt1.<base64url(json claims)>.<base64url(hmac-sha256)>`. Deliberately NOT a JWT, so it
 * can never be accepted by an access-token verifier. The MAC key is derived from the server's
 * existing secret (MASTER_ENCRYPTION_KEY, else JWT_SECRET) with a fixed label, so it is a key of its
 * own and adds no new env switch. No secret configured: minting and verifying both fail closed.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isDenyAction, isApproveAction } from './inboxResponseClassifier.js';

export const HUMAN_DECISION_HEADER = 'x-human-decision';
export const HUMAN_DECISION_TTL_SECONDS = 5 * 60;
const PREFIX = 'hdt1';
const KEY_LABEL = 'quox.human-decision-token.v1';

function macKey() {
    const secret = process.env.MASTER_ENCRYPTION_KEY || process.env.JWT_SECRET || '';
    if (!secret) return null;
    return createHmac('sha256', secret).update(KEY_LABEL).digest();
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/**
 * 'approve' | 'deny' for any approve/deny-class action string (approved, deny, rejected, ...); a
 * missing action is 'approve' (the internal resolve's own default); any other action is bound as its
 * own lowercased string, so a token for one outcome never covers another.
 */
export function normaliseDecision(action) {
    const a = action === undefined || action === null || action === '' ? 'approved' : String(action);
    if (isDenyAction(a)) return 'deny';
    if (isApproveAction(a)) return 'approve';
    return a.trim().toLowerCase().slice(0, 64);
}

export function mintHumanDecisionToken({ orgId, itemId, userId, decision, stepUp = false, ttlSeconds = HUMAN_DECISION_TTL_SECONDS, now = Date.now() }) {
    const key = macKey();
    if (!key) { const e = new Error('human decision signing secret not configured'); e.code = 'no_secret'; throw e; }
    if (!orgId || !itemId || !userId) { const e = new Error('orgId, itemId and userId are required'); e.code = 'bad_request'; throw e; }
    const ttl = Math.min(Math.max(1, Number(ttlSeconds) || HUMAN_DECISION_TTL_SECONDS), HUMAN_DECISION_TTL_SECONDS);
    const iat = Math.floor(now / 1000);
    const claims = {
        v: 1,
        org_id: String(orgId),
        item_id: String(itemId),
        user_id: String(userId),
        decision: normaliseDecision(decision),
        step_up: stepUp === true,
        iat,
        exp: iat + ttl,
        nonce: randomBytes(16).toString('hex'),
    };
    const body = b64u(JSON.stringify(claims));
    const mac = b64u(createHmac('sha256', key).update(`${PREFIX}.${body}`).digest());
    return { token: `${PREFIX}.${body}.${mac}`, claims, expires_at: new Date(claims.exp * 1000).toISOString() };
}

/**
 * Verify a token against what the resolve is about to record. Does NOT spend the nonce (call
 * consumeHumanDecisionNonce once the write is certain). -> { ok:true, claims } | { ok:false, reason }
 */
export function verifyHumanDecisionToken(token, { orgId, itemId, userId, decision, now = Date.now() } = {}) {
    const key = macKey();
    if (!key) return { ok: false, reason: 'no_secret' };
    if (typeof token !== 'string' || token.length > 2048) return { ok: false, reason: 'malformed' };
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'malformed' };
    const expected = createHmac('sha256', key).update(`${PREFIX}.${parts[1]}`).digest();
    let given;
    try { given = Buffer.from(parts[2], 'base64url'); } catch { return { ok: false, reason: 'bad_signature' }; }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'bad_signature' };
    let claims;
    try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'malformed' }; }
    if (!claims || claims.v !== 1 || typeof claims.nonce !== 'string' || !claims.nonce) return { ok: false, reason: 'malformed' };
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return { ok: false, reason: 'expired' };
    if (claims.exp - claims.iat > HUMAN_DECISION_TTL_SECONDS) return { ok: false, reason: 'malformed' };
    if (claims.org_id !== String(orgId)) return { ok: false, reason: 'wrong_org' };
    if (claims.item_id !== String(itemId)) return { ok: false, reason: 'wrong_item' };
    if (claims.user_id !== String(userId)) return { ok: false, reason: 'wrong_user' };
    if (claims.decision !== normaliseDecision(decision)) return { ok: false, reason: 'wrong_decision' };
    return { ok: true, claims };
}

/** Spend the token's nonce. True exactly once per nonce, across restarts. */
export function consumeHumanDecisionNonce(db, claims) {
    const info = db.prepare(`
        INSERT OR IGNORE INTO human_decision_nonces (nonce, org_id, item_id, user_id, expires_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(claims.nonce, claims.org_id, claims.item_id, claims.user_id, new Date(claims.exp * 1000).toISOString());
    return info.changes === 1;
}
