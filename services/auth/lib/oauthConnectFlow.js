/**
 * VAULT-OAUTH P6: the provider-facing half of the OAuth broker (authorize URL, code exchange, refresh).
 *
 *   - redirect_uri = <configured app address>/api/connect/<callbackId>/callback. The address comes from
 *     the server's configured app url (Settings / `quox server config app-url`), never the Host or
 *     X-Forwarded-Host header (VULCAN FND_01M7JD2P3C88PGKMMYT00N3QF3).
 *   - PKCE S256 for every provider that supports it (code_challenge on the way out, code_verifier on
 *     the exchange).
 *   - tokenAuthStyle 'form': application/x-www-form-urlencoded with client_id + client_secret in the body
 *     (Google, RFC 6749 section 2.3.1); 'basic': HTTP Basic + JSON body (Notion's documented shape).
 * Errors carry a short code only, never a provider response body (it could echo a code or a token).
 */

export class OauthFlowError extends Error {
    constructor(code, message = code) {
        super(message);
        this.code = code;
    }
}

const TIMEOUT_MS = 20000;
function timeoutSignal() {
    try { return AbortSignal.timeout(TIMEOUT_MS); } catch { return undefined; }
}

export function redirectUriFor(base, provider) {
    if (!base) throw new OauthFlowError('no_app_address');
    const origin = new URL(base).origin;
    return `${origin}/api/connect/${encodeURIComponent(provider.callbackId || provider.id)}/callback`;
}

export function buildAuthorizeUrl({ provider, client, redirectUri, state, codeChallenge = null }) {
    const u = new URL(provider.authorizeUrl);
    u.searchParams.set('client_id', client.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('state', state);
    for (const [k, v] of Object.entries(provider.extraAuthzParams || {})) u.searchParams.set(k, v);
    if (provider.pkce) {
        if (!codeChallenge) throw new OauthFlowError('pkce_missing');
        u.searchParams.set('code_challenge', codeChallenge);
        u.searchParams.set('code_challenge_method', 'S256');
    }
    return u.toString();
}

async function postToken(provider, client, params, fetchImpl) {
    let init;
    if (provider.tokenAuthStyle === 'form') {
        const body = new URLSearchParams({ ...params, client_id: client.clientId, client_secret: client.clientSecret });
        init = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body.toString() };
    } else {
        const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
        init = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Basic ${basic}` }, body: JSON.stringify(params) };
    }
    const signal = timeoutSignal();
    if (signal) init.signal = signal;
    const res = await fetchImpl(provider.tokenUrl, init);
    const json = await res.json().catch(() => null);
    return { res, json };
}

/** -> the provider's token JSON. Throws OauthFlowError('token_exchange_failed' | 'token_exchange_unreachable'). */
export async function exchangeCode({ provider, client, code, redirectUri, codeVerifier = null, fetchImpl = fetch }) {
    const params = { grant_type: 'authorization_code', code, redirect_uri: redirectUri };
    if (provider.pkce) {
        if (!codeVerifier) throw new OauthFlowError('pkce_missing');
        params.code_verifier = codeVerifier;
    }
    let out;
    try {
        out = await postToken(provider, client, params, fetchImpl);
    } catch {
        throw new OauthFlowError('token_exchange_unreachable');
    }
    if (!out.res.ok || !out.json || !out.json.access_token) {
        const err = out.json && typeof out.json.error === 'string' ? out.json.error.replace(/[^a-z_]/gi, '').slice(0, 40) : '';
        throw new OauthFlowError('token_exchange_failed', `token exchange failed HTTP ${out.res.status}${err ? ` (${err})` : ''}`);
    }
    return out.json;
}

/**
 * Refresh-token grant. -> { accessToken, expiresIn, refreshToken (a rotated one, or null), scope }
 * Throws OauthFlowError('reauth_required') when the provider says the grant is dead (invalid_grant),
 * else 'token_refresh_failed'.
 */
export async function refreshAccessToken({ provider, client, refreshToken, fetchImpl = fetch }) {
    let out;
    try {
        out = await postToken(provider, client, { grant_type: 'refresh_token', refresh_token: refreshToken }, fetchImpl);
    } catch {
        throw new OauthFlowError('token_refresh_failed');
    }
    if (!out.res.ok) {
        if (out.json && out.json.error === 'invalid_grant') throw new OauthFlowError('reauth_required');
        throw new OauthFlowError('token_refresh_failed');
    }
    if (!out.json || !out.json.access_token) throw new OauthFlowError('token_refresh_failed');
    return {
        accessToken: out.json.access_token,
        expiresIn: Number(out.json.expires_in) || 3600,
        refreshToken: typeof out.json.refresh_token === 'string' && out.json.refresh_token ? out.json.refresh_token : null,
        scope: typeof out.json.scope === 'string' ? out.json.scope : null,
    };
}

/**
 * The person's address from the id_token the token endpoint returned. The token came straight from
 * the provider's token endpoint over TLS in a server-to-server call, so OIDC Core 3.1.3.7 lets the
 * client skip the signature check; we still check iss, aud, and exp.
 * -> { email, emailVerified, sub } | null
 */
export function identityFromIdToken(idToken, { clientId, issuers = ['https://accounts.google.com', 'accounts.google.com'], now = Date.now() } = {}) {
    if (typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    let claims;
    try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return null; }
    if (!claims || typeof claims !== 'object') return null;
    if (!issuers.includes(claims.iss)) return null;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!clientId || !aud.includes(clientId)) return null;
    if (typeof claims.exp === 'number' && claims.exp * 1000 < now) return null;
    if (typeof claims.email !== 'string' || !claims.email.includes('@')) return null;
    return { email: claims.email.toLowerCase(), emailVerified: claims.email_verified === true || claims.email_verified === 'true', sub: claims.sub || null };
}

export default { redirectUriFor, buildAuthorizeUrl, exchangeCode, refreshAccessToken, identityFromIdToken, OauthFlowError };
