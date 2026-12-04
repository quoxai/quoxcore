/**
 * VAULT-OAUTH P6: the OAuth broker's single-use state, with PKCE (RFC 7636, S256).
 *
 * Closes VULCAN FND_01M7JD2P3C88PGKMMYT00N3QF3 (broker half):
 *   - the state is 32 CSPRNG bytes; only its SHA-256 is stored (migration 140);
 *   - the PKCE verifier is 32 CSPRNG bytes, encrypted at rest with the master key;
 *   - the callback spends the state ONCE: read and guarded UPDATE in one transaction
 *     (consumed_at_ms IS NULL AND unexpired, changes === 1), so a replay or a racing second
 *     callback gets null, and a state is never handed out twice;
 *   - a state is bound to its callback path, provider, org, person and (for a connect link)
 *     the connect ticket; 10 minute expiry.
 * Every refusal is null: no oracle for "did this state ever exist".
 *
 * Browser binding (VULCAN FND_01M7MTH9CK94VR9AZ1PBPKGE0C): createOauthState also makes a random nonce the
 * start route sets as an HttpOnly, SameSite=Lax, Secure cookie scoped to /api/connect/; only its SHA-256
 * is stored. consumeOauthState spends the state FIRST and then compares the cookie's nonce, so a callback
 * from another browser (someone else consenting) is refused AND burns the state.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { ulid } from '../utils/helpers.js';
import { encrypt as defaultEncrypt, decrypt as defaultDecrypt } from '../utils/encryption.js';

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
/**
 * One nonce cookie PER FLOW (VULCAN note on FND_01M7MTH9CK94VR9AZ1PBPKGE0C): a person who starts two connects
 * in one browser (Gmail then Calendar) must not have the second overwrite the first. The name is
 * `quox_oauth_nonce_<k>`, k = the first 16 hex of SHA-256 over a domain tag and the state: non-secret, carries
 * neither the state nor the nonce, and is not a prefix of the stored state_hash.
 */
export const OAUTH_NONCE_COOKIE = 'quox_oauth_nonce';
const NONCE_COOKIE_PATH = '/api/connect/';

/** The per-flow cookie name for a state, or null when there is no usable state. */
export function oauthNonceCookieName(state) {
    if (typeof state !== 'string' || !state) return null;
    return `${OAUTH_NONCE_COOKIE}_${createHash('sha256').update(`quox_oauth_nonce_cookie:${state}`).digest('hex').slice(0, 16)}`;
}

/** Set-Cookie value binding the consent for this state to this browser. */
export function oauthNonceCookie(nonce, state) {
    const name = oauthNonceCookieName(state);
    if (!name) throw new Error('oauthNonceCookie needs the flow state');
    return `${name}=${nonce}; Path=${NONCE_COOKIE_PATH}; Max-Age=${Math.round(OAUTH_STATE_TTL_MS / 1000)}; HttpOnly; Secure; SameSite=Lax`;
}

/** Set-Cookie value clearing this state's cookie only (the callback is single use whatever the outcome), or null. */
export function clearOauthNonceCookie(state) {
    const name = oauthNonceCookieName(state);
    if (!name) return null;
    return `${name}=; Path=${NONCE_COOKIE_PATH}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`;
}

/** The nonce for this state's flow from a raw Cookie header, or null. Other flows' cookies are never read. */
export function readOauthNonce(cookieHeader, state) {
    const name = oauthNonceCookieName(state);
    if (!name || typeof cookieHeader !== 'string' || !cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        if (part.slice(0, i).trim() === name) {
            const v = part.slice(i + 1).trim();
            return /^[A-Za-z0-9_-]{16,128}$/.test(v) ? v : null;
        }
    }
    return null;
}

function sameHash(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

const sha256Hex = (v) => createHash('sha256').update(v).digest('hex');

/** base64url(SHA-256(verifier)), the S256 code_challenge. */
export function pkceChallenge(verifier) {
    return createHash('sha256').update(verifier).digest('base64url');
}

/**
 * -> { state, nonce, codeVerifier, codeChallenge, codeChallengeMethod: 'S256', expiresAtMs }
 * The state, nonce and verifier are returned once and never stored in the clear.
 */
export function createOauthState(db, {
    provider, callbackId, orgId, userId, connectTicketId = null, redirectTo = null,
    now = Date.now(), encrypt = defaultEncrypt,
} = {}) {
    if (!provider || !callbackId) throw new Error('createOauthState requires provider and callbackId');
    if (!orgId || !userId) throw new Error('createOauthState requires orgId and userId');
    const state = randomBytes(32).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const expiresAtMs = now + OAUTH_STATE_TTL_MS;
    db.prepare(`
        INSERT INTO oauth_connect_states
            (id, provider, callback_id, org_id, user_id, state_hash, code_verifier_cipher, connect_ticket_id, nonce_hash, redirect_to, created_at_ms, expires_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(ulid(), provider, callbackId, orgId, userId, sha256Hex(state), encrypt(codeVerifier), connectTicketId, sha256Hex(nonce), redirectTo, now, expiresAtMs);
    return { state, nonce, codeVerifier, codeChallenge: pkceChallenge(codeVerifier), codeChallengeMethod: 'S256', expiresAtMs };
}

/**
 * Spend a state from the callback.
 * -> { id, provider, orgId, userId, connectTicketId, redirectTo, codeVerifier, nonceOk } | null
 * The state is spent whatever the nonce: a caller MUST refuse when nonceOk is false.
 */
export function consumeOauthState(db, state, { callbackId, nonce = null, now = Date.now(), decrypt = defaultDecrypt } = {}) {
    if (!state || typeof state !== 'string' || !callbackId) return null;
    const stateHash = sha256Hex(state);
    const row = db.transaction(() => {
        const r = db.prepare('SELECT * FROM oauth_connect_states WHERE state_hash = ? AND callback_id = ?').get(stateHash, callbackId);
        if (!r || r.consumed_at_ms || r.expires_at_ms <= now) return null;
        const spent = db.prepare(`
            UPDATE oauth_connect_states SET consumed_at_ms = ?
            WHERE id = ? AND consumed_at_ms IS NULL AND expires_at_ms > ?
        `).run(now, r.id, now);
        if (spent.changes !== 1) return null;
        return r;
    })();
    if (!row) return null;
    const nonceOk = typeof nonce === 'string' && nonce.length > 0 && sameHash(sha256Hex(nonce), row.nonce_hash);
    let codeVerifier;
    try { codeVerifier = decrypt(row.code_verifier_cipher); } catch { return null; }
    return {
        id: row.id,
        provider: row.provider,
        orgId: row.org_id,
        userId: row.user_id,
        connectTicketId: row.connect_ticket_id || null,
        redirectTo: row.redirect_to || null,
        codeVerifier,
        nonceOk,
    };
}

/** Housekeeping: drop states dead for more than a day. */
export function pruneOauthStates(db, { now = Date.now() } = {}) {
    return db.prepare('DELETE FROM oauth_connect_states WHERE expires_at_ms < ?').run(now - 24 * 60 * 60 * 1000).changes;
}

export default { createOauthState, consumeOauthState, pruneOauthStates, pkceChallenge, oauthNonceCookie, oauthNonceCookieName, clearOauthNonceCookie, readOauthNonce, OAUTH_STATE_TTL_MS, OAUTH_NONCE_COOKIE };
