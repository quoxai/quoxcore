/**
 * BRAIN2-OAUTH-NOTION — the OAuth-connect flow for Brain2's OAuth-connected
 * feed sources (Notion today; see oauthConnectProviders.js for adding more).
 * VAULT-OAUTH P6 — hardened, and the broker for "connect my Gmail / Google Calendar".
 *
 *   GET  /orgs/:orgId/connect/providers        - which providers exist and
 *                                                 whether this org has an
 *                                                 OAuth app for them
 *   GET  /orgs/:orgId/connect/:provider/start   - 302 to the provider's
 *                                                 authorize URL (Brain2 feed
 *                                                 providers; connect-link
 *                                                 providers start from
 *                                                 POST /api/auth/connect/oauth/start)
 *   GET  /connect/:callbackId/callback          - provider redirects here;
 *                                                 unauthenticated by nature
 *                                                 (authority comes entirely
 *                                                 from the single-use state
 *                                                 row)
 *   GET|PUT|DELETE /orgs/:orgId/connect/oauth-apps[/:app]
 *                                               - the org's OAuth app setting
 *                                                 (`quox vault oauth-app`),
 *                                                 ORG_MANAGE_SETTINGS, a person
 *   POST /internal/oauth/:provider/access-token - the token broker: the
 *                                                 ONLY place a raw provider
 *                                                 access token is decrypted
 *                                                 or refreshed and handed to a
 *                                                 caller (the collector), gated
 *                                                 identically to
 *                                                 /internal/integrations/:id/service-decrypt
 *
 * P6 hardening (VULCAN FND_01M7JD2P3C88PGKMMYT00N3QF3):
 *   1. single use is atomic: lib/oauthConnectState.js reads and spends the state in one transaction
 *      with a guarded UPDATE (consumed_at_ms IS NULL, unexpired, changes === 1);
 *   2. redirect_uri comes from the configured app address, never a request header (forwarded host or Host);
 *   3. PKCE S256, the state stored only as a SHA-256 hash, the verifier encrypted, a real migration (140);
 *   4. Google's token exchange is form-encoded (lib/oauthConnectFlow.js);
 *   5. client id / secret come from the org's OAuth app setting (lib/oauthApps.js), not env;
 *   6. the callback is bound to the browser that started it (VULCAN FND_01M7MTH9CK94VR9AZ1PBPKGE0C): start sets
 *      an HttpOnly nonce cookie, the callback spends the state and refuses a missing or wrong cookie.
 *
 * The credential itself always goes through the EXISTING integrations
 * model (db/integrations.js — createCredential/rotateCredential/
 * getDecryptedCredential), so it is Vault-encrypted, audit-logged, and
 * visible in the normal Integrations UI like every other credential — no
 * parallel token store.
 */

import { Router } from 'express';
import { safeCompare } from '../utils/crypto.js';
import { getDb as defaultGetDb } from '../db/index.js';
import { authenticate as defaultAuthenticate } from '../middleware/authenticate.js';
import { requireOrgMembership as defaultRequireOrgMembership } from '../middleware/org.js';
import { requireCapability } from '../middleware/authorize.js';
import { Capabilities } from '../utils/policy.js';
import { resolveCap } from '../utils/resolveCap.js';
import { isNonHumanPrincipal as defaultIsNonHuman } from '../utils/principal.js';
import { createLimiter } from '../middleware/rateLimit.js';
import { getProvider, listProviders, providersForCallback, resolveProviderClient } from '../config/oauthConnectProviders.js';
import {
    createCredential,
    listCredentials,
    rotateCredential,
    getDecryptedCredential,
    updateCredential,
    updateLastUsed,
} from '../db/integrations.js';
import { logIntegrationEvent, logAuthEvent, AuditActions } from '../utils/audit.js';
import { writeCredentialReleaseAudit } from '../lib/credentialReleaseAudit.js';
import { createOauthState, consumeOauthState, oauthNonceCookie, clearOauthNonceCookie, readOauthNonce } from '../lib/oauthConnectState.js';
import { redirectUriFor, buildAuthorizeUrl, exchangeCode, refreshAccessToken } from '../lib/oauthConnectFlow.js';
import { OAUTH_APPS, oauthAppStatus, readOauthApp, setOauthApp, deleteOauthApp } from '../lib/oauthApps.js';
import { defaultConfiguredBaseUrl, defaultGetPerson } from './connectTickets.js';
import { createConnectOauthCompleter } from '../lib/connectOauthComplete.js';

const connectStartLimiter = createLimiter({
    name: 'connectStartLimiter',
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many connect attempts — rate limited',
    keyGenerator: (req) => `oauth-connect-start:${req.user?.id || req.ip}`,
});

const tokenBrokerLimiter = createLimiter({
    name: 'tokenBrokerLimiter',
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many token broker requests — rate limited',
    keyGenerator: (req) => `oauth-connect-broker:${req.ip}`,
});

const passThrough = (req, res, next) => next();

/** Exactly one of each, like the connect page: the callback URL carries a code and a state. */
function resultPageHeaders(res) {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    res.removeHeader('Content-Security-Policy-Report-Only');
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Fixed, status-shaped page. Never echoes the request's query string. */
export function renderConnectResultPage({ connected, summary, account = null }) {
    const heading = connected ? 'Connected' : 'Not connected';
    const body = summary || (connected ? 'You can close this tab.' : 'Nothing was saved. Ask Quox for a new link.');
    // The account Google actually connected, so the person can see it is theirs (FND_01M7MTH9CK94VR9AZ1PBPKGE0C).
    const who = connected && account ? `<p>Connected account: <strong>${escapeHtml(account)}</strong></p>` : '';
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${escapeHtml(heading)}</title></head>`
        + '<body style="font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center;">'
        + `<h1>${escapeHtml(heading)}</h1><p>${escapeHtml(body)}</p>${who}<p>You can close this tab and go back to Quox.</p></body></html>`;
}

export function createOauthConnectRouter({
    getDb = defaultGetDb,
    authenticate = defaultAuthenticate,
    requireOrgMembership = defaultRequireOrgMembership,
    requireSecretsWrite = requireCapability(Capabilities.SECRETS_WRITE),
    canManageSettings = (req) => resolveCap(req, Capabilities.ORG_MANAGE_SETTINGS),
    isNonHumanPrincipal = defaultIsNonHuman,
    configuredBaseUrl = defaultConfiguredBaseUrl,
    readApp = (orgId, app) => readOauthApp(getDb(), orgId, app),
    fetchImpl = null,
    audit = (action, meta) => logAuthEvent(action, meta.user_id || null, null, meta, meta.org_id || null),
    // the connect-link half of the callback (lib/connectOauthComplete.js); built from defaults when absent
    completeConnectOauth = null,
    credentials = { getDecrypted: getDecryptedCredential, update: updateCredential, touch: updateLastUsed },
    startLimiter = connectStartLimiter,
    brokerLimiter = tokenBrokerLimiter,
    now = () => Date.now(),
} = {}) {
    const router = Router();
    const completer = completeConnectOauth || createConnectOauthCompleter({ getDb, getPerson: defaultGetPerson, audit });
    const fetchFor = (req) => fetchImpl || req.app.locals?.oauthConnectFetch || fetch;

    /**
     * GET /orgs/:orgId/connect/providers
     *
     * Public-safe discovery for the connect UI: which providers exist and
     * whether THIS org has an OAuth app configured for them. No client
     * id, no secrets — just enough for the cockpit to distinguish "not
     * provisioned yet" from "connectable".
     */
    router.get('/orgs/:orgId/connect/providers', authenticate(), requireOrgMembership, (req, res) => {
        res.json({ providers: listProviders({ orgId: req.params.orgId, readApp }) });
    });

    // ---- the org's OAuth app setting (`quox vault oauth-app`) ------------------------------------
    const requireSettingsAdmin = (req, res, next) => {
        if (!canManageSettings(req)) return res.status(403).json({ error: 'forbidden', required: Capabilities.ORG_MANAGE_SETTINGS, message: 'Only an organisation admin can set up an OAuth app.' });
        return next();
    };
    const requirePerson = (req, res, next) => {
        if (isNonHumanPrincipal(req)) return res.status(403).json({ error: 'human_required', message: 'Only a signed-in person can change the OAuth app. Run it as yourself.' });
        return next();
    };
    const appView = (orgId, app) => {
        const st = oauthAppStatus(getDb(), orgId, app);
        if (!st) return null;
        let redirectUri = null;
        const base = configuredBaseUrl();
        if (base) { try { redirectUri = redirectUriFor(base, { callbackId: app }); } catch { redirectUri = null; } }
        return { ...st, redirect_uri: redirectUri };
    };

    router.get('/orgs/:orgId/connect/oauth-apps', authenticate(), requireOrgMembership, requireSettingsAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ apps: Object.keys(OAUTH_APPS).map((a) => appView(req.params.orgId, a)) });
    });
    router.get('/orgs/:orgId/connect/oauth-apps/:app', authenticate(), requireOrgMembership, requireSettingsAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const v = appView(req.params.orgId, req.params.app);
        if (!v) return res.status(404).json({ error: 'unknown_app', apps: Object.keys(OAUTH_APPS) });
        return res.json(v);
    });
    router.put('/orgs/:orgId/connect/oauth-apps/:app', authenticate(), requireOrgMembership, requirePerson, requireSettingsAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const app = req.params.app;
        if (!OAUTH_APPS[app]) return res.status(404).json({ error: 'unknown_app', apps: Object.keys(OAUTH_APPS) });
        const { client_id: clientId, client_secret: clientSecret } = req.body || {};
        try {
            setOauthApp(getDb(), req.params.orgId, app, { clientId, clientSecret, userId: req.user.id });
        } catch (err) {
            if (err && err.code === 'validation_error') return res.status(400).json({ error: 'validation_error', field: err.field, message: err.message });
            return res.status(500).json({ error: 'internal_error', message: 'The vault could not save the OAuth app.' });
        }
        audit('oauth_app.set', { app, org_id: req.params.orgId, user_id: req.user.id });
        return res.json(appView(req.params.orgId, app));
    });
    router.delete('/orgs/:orgId/connect/oauth-apps/:app', authenticate(), requireOrgMembership, requirePerson, requireSettingsAdmin, (req, res) => {
        res.set('Cache-Control', 'no-store');
        const app = req.params.app;
        if (!OAUTH_APPS[app]) return res.status(404).json({ error: 'unknown_app', apps: Object.keys(OAUTH_APPS) });
        const removed = deleteOauthApp(getDb(), req.params.orgId, app);
        if (removed) audit('oauth_app.removed', { app, org_id: req.params.orgId, user_id: req.user.id });
        return res.json({ ...appView(req.params.orgId, app), removed });
    });

    /**
     * GET /orgs/:orgId/connect/:provider/start?redirect_to=/settings
     *
     * Brain2 feed providers only. Persists a single-use, TTL-bound,
     * org+user bound state row (hashed, with a PKCE verifier), then 302s to
     * the provider's authorize URL. Same capability gate as creating a
     * credential directly (SECRETS_WRITE) — the callback WILL write one.
     */
    router.get(
        '/orgs/:orgId/connect/:provider/start',
        authenticate(),
        requireOrgMembership,
        requireSecretsWrite,
        startLimiter,
        (req, res) => {
            const provider = getProvider(req.params.provider);
            if (!provider) return res.status(404).json({ error: 'provider_not_found' });
            if (provider.flow !== 'brain2_feed') {
                return res.status(404).json({ error: 'provider_not_found', message: `${provider.label} connects through a one-time connect link: ask Quox, or run \`quox vault connect ${provider.id}\`.` });
            }
            const client = resolveProviderClient(provider, req.org?.id || req.params.orgId, { readApp });
            if (!client) {
                return res.status(409).json({
                    error: 'provider_not_configured',
                    message: `This organisation has no ${provider.id} OAuth app configured. An administrator must set the client credentials first.`,
                });
            }
            const base = configuredBaseUrl();
            if (!base) return res.status(409).json({ error: 'no_app_address', message: 'This Quox has no public address set, so the provider could not send you back. Set it with `quox server config app-url <https://address>`.' });

            // Only a same-site path: never an absolute URL (open redirect).
            const rt = typeof req.query.redirect_to === 'string' ? req.query.redirect_to : '/settings';
            const redirectTo = /^\/(?!\/)[^\s\\]*$/.test(rt) ? rt : '/settings';
            let s;
            try {
                s = createOauthState(getDb(), {
                    provider: provider.id, callbackId: provider.callbackId, orgId: req.org?.id || req.params.orgId,
                    userId: req.user.id, redirectTo, now: now(),
                });
            } catch {
                return res.status(500).json({ error: 'state_persist_failed' });
            }
            const url = buildAuthorizeUrl({ provider, client, redirectUri: redirectUriFor(base, provider), state: s.state, codeChallenge: s.codeChallenge });
            res.append('Set-Cookie', oauthNonceCookie(s.nonce, s.state));
            return res.redirect(302, url);
        },
    );

    /**
     * GET /connect/:callbackId/callback?code=...&state=...
     *
     * Unauthenticated by nature (a browser redirect from the provider carries
     * no session) — ALL authority comes from the single-use state row, which
     * binds this exchange to the org, user, provider and (for a connect link)
     * the connect ticket that started it. The state is spent before anything
     * else happens. Never throws to the browser.
     */
    router.get('/connect/:callbackId/callback', async (req, res) => {
        const callbackId = String(req.params.callbackId || '');
        const { code, state, error: providerError } = req.query || {};

        // The nonce cookie is single use too: this flow's cookie (and only this flow's, so a second connect
        // started in the same browser still completes) is cleared on this response whatever the outcome.
        const clear = clearOauthNonceCookie(state);
        if (clear) res.append('Set-Cookie', clear);
        const nonce = readOauthNonce(req.headers.cookie, state);
        let row = null;
        if (typeof state === 'string' && state) {
            try { row = consumeOauthState(getDb(), state, { callbackId, nonce, now: now() }); } catch { row = null; }
        }
        const provider = row ? getProvider(row.provider) : null;
        const isTicket = Boolean(row && row.connectTicketId && provider && provider.flow === 'connect_ticket');

        // Connect-link providers answer with a plain page; Brain2 keeps its settings redirect.
        // 400: the sign-in itself did not come back right; 422: it did, and Quox refused to keep it.
        const ticketFail = async (summary, stage, status = 400) => {
            if (isTicket) {
                try { await completer.fail({ row, provider, summary, stage }); } catch { /* recorded best effort */ }
            }
            resultPageHeaders(res);
            return res.status(status).type('html').send(renderConnectResultPage({ connected: false, summary }));
        };

        if (!row || !provider) {
            if (providersForCallback(callbackId).some((p) => p.flow === 'connect_ticket')) {
                resultPageHeaders(res);
                return res.status(400).type('html').send(renderConnectResultPage({ connected: false, summary: 'This sign-in link is not valid any more. Nothing was saved. Ask Quox for a new link.' }));
            }
            return res.redirect(302, '/settings?brain2_connect_error=invalid_or_expired_state');
        }
        // Spent above; now refuse a callback from any browser but the one that started (someone else consenting).
        if (!row.nonceOk) {
            if (isTicket) return ticketFail(`${provider.label} was not connected: the sign-in has to be finished in the same browser it was started in. Nothing was saved. Ask Quox for a new link.`, 'browser_binding');
            return res.redirect(302, '/settings?brain2_connect_error=browser_mismatch');
        }
        if (providerError) {
            const safe = String(providerError).replace(/[^a-z_]/gi, '').slice(0, 40);
            if (isTicket) return ticketFail(safe === 'access_denied' ? `${provider.label} was not connected: you chose not to allow access. Nothing was saved.` : `${provider.label} did not finish the sign-in (${safe || 'error'}). Nothing was saved.`, 'consent');
            return res.redirect(302, `/settings?brain2_connect_error=${encodeURIComponent(safe || 'provider_error')}`);
        }
        if (typeof code !== 'string' || !code) {
            if (isTicket) return ticketFail(`${provider.label} did not send a sign-in code back. Nothing was saved.`, 'consent');
            return res.redirect(302, '/settings?brain2_connect_error=missing_code_or_state');
        }

        // A connect link: the person must still be someone who may connect here, before any exchange.
        if (isTicket) {
            const refused = completer.precheck({ row });
            if (refused) return ticketFail(refused, 'person', 422);
        }

        const client = resolveProviderClient(provider, row.orgId, { readApp });
        const base = configuredBaseUrl();
        if (!client || !base) {
            if (isTicket) return ticketFail(`${provider.label} is not set up on this Quox any more. Nothing was saved.`, 'config');
            return res.redirect(302, '/settings?brain2_connect_error=provider_not_configured');
        }
        const redirectUri = redirectUriFor(base, provider);

        let tokenJson;
        try {
            tokenJson = await exchangeCode({ provider, client, code, redirectUri, codeVerifier: row.codeVerifier, fetchImpl: fetchFor(req) });
        } catch (err) {
            if (isTicket) return ticketFail(`${provider.label} did not accept the sign-in. Nothing was saved. Ask Quox for a new link.`, 'token_exchange');
            return res.redirect(302, `/settings?brain2_connect_error=${encodeURIComponent(String(err?.message || err))}`);
        }

        if (isTicket) {
            let out;
            try {
                out = await completer.complete({ row, provider, client, tokens: tokenJson, req });
            } catch {
                out = { connected: false, summary: `${provider.label} did not connect: Quox could not finish it. Nothing was saved.` };
            }
            resultPageHeaders(res);
            return res.status(out.connected ? 200 : 422).type('html').send(renderConnectResultPage(out));
        }

        return finishBrain2Feed({ req, res, provider, row, tokenJson, fetchImpl: fetchFor(req) });
    });

    /**
     * POST /internal/oauth/:provider/access-token
     *
     * The token broker: the ONLY place that decrypts an OAuth-connected
     * credential for a caller (the collector). Gated identically to
     * GET /internal/integrations/:id/service-decrypt — x-service-key header,
     * mandatory org_id, org-mismatch answered with the same 404-as-missing
     * shape (no existence oracle). Body: { credential_id, org_id }.
     *
     * Notion has no refresh token (non-expiring integration token) — returned
     * directly. A supportsRefresh provider (google_mail, google_calendar) is
     * refreshed here with the org's OAuth app; a rotated refresh token is
     * stored back, and only the short-lived access token leaves this service.
     */
    router.post('/internal/oauth/:provider/access-token', brokerLimiter, async (req, res) => {
        const expectedKey = process.env.INTERNAL_SERVICE_KEY;
        if (!expectedKey) return res.status(401).json({ error: 'service_key_not_configured' });

        const serviceKey = req.headers['x-service-key'];
        // Audit FND_01M4ZH8K8BMTHFTVRKS8MTHFTV: timing-safe compare, like the other internal routers
        if (!serviceKey || !safeCompare(String(serviceKey), expectedKey)) {
            return res.status(401).json({ error: 'unauthorized', message: 'Invalid service key' });
        }

        const provider = getProvider(req.params.provider);
        if (!provider) return res.status(404).json({ error: 'not_found' });

        const { credential_id: credentialId, org_id: orgId } = req.body || {};
        if (!orgId) return res.status(400).json({ error: 'missing_org_id', message: 'org_id is required' });
        if (!credentialId) return res.status(400).json({ error: 'missing_credential_id', message: 'credential_id is required' });

        let credential;
        try {
            credential = credentials.getDecrypted(credentialId);
        } catch (err) {
            console.error('[oauth-connect] broker decrypt error:', err.message);
            return res.status(500).json({ error: 'internal_error' });
        }

        // Unconditional — no existence oracle: missing, cross-org, or
        // wrong-integration-type all get the identical 404.
        if (!credential || credential.org_id !== orgId || credential.integration_type !== provider.integrationType) {
            return res.status(404).json({ error: 'not_found' });
        }

        const fields = credential.credentials || {};
        let accessToken = null;
        let expiresAt = null;
        if (provider.supportsRefresh) {
            if (fields.oauth_provider !== provider.app || !fields.oauth_refresh_token) return res.status(404).json({ error: 'not_found' });
            const client = resolveProviderClient(provider, orgId, { readApp });
            if (!client) return res.status(409).json({ error: 'oauth_app_not_configured', message: `This organisation has no ${provider.app} OAuth app set.` });
            let fresh;
            try {
                fresh = await refreshAccessToken({ provider, client, refreshToken: fields.oauth_refresh_token, fetchImpl: fetchFor(req) });
            } catch (err) {
                if (err && err.code === 'reauth_required') return res.status(409).json({ error: 'reauth_required', message: `${provider.label} needs to be connected again.` });
                return res.status(502).json({ error: 'token_refresh_failed' });
            }
            // Refresh-token rotation: keep the newest one the provider gave us.
            if (fresh.refreshToken && fresh.refreshToken !== fields.oauth_refresh_token) {
                try {
                    credentials.update(credential.id, { credentials: { ...fields, oauth_refresh_token: fresh.refreshToken } });
                } catch (err) {
                    console.error('[oauth-connect] refresh-token rotation write failed:', err?.name || 'Error');
                }
            }
            accessToken = fresh.accessToken;
            expiresAt = new Date(now() + fresh.expiresIn * 1000).toISOString();
        } else {
            accessToken = fields.integration_token || fields.oauth_token || null;
        }
        if (!accessToken) return res.status(404).json({ error: 'not_found' });

        try { credentials.touch(credentialId); } catch { /* best-effort */ }

        try {
            logIntegrationEvent(
                AuditActions.INTEGRATION_ACCESS,
                { type: 'internal_service', id: 'feed-oauth-broker' },
                credential.org_id,
                credential.id,
                req,
                { integration_type: credential.integration_type, access_method: 'oauth-connect-broker' },
            );
            writeCredentialReleaseAudit({
                orgId: credential.org_id,
                credentialId: credential.id,
                integrationType: credential.integration_type,
                label: credential.label,
                authType: credential.auth_type,
                callerService: 'internal',
                via: 'oauth-connect-broker',
            });
        } catch { /* best-effort audit */ }

        const out = { access_token: accessToken, expires_at: expiresAt };
        if (provider.family === 'mail') out.username = fields.username || null;
        return res.json(out);
    });

    return { router };
}

/**
 * Brain2 feed callback tail (unchanged behaviour): store the credential via the
 * integrations model, then write the feed_sources connection server-side.
 */
async function finishBrain2Feed({ req, res, provider, row, tokenJson, fetchImpl }) {
    let credentials;
    try {
        credentials = provider.parseTokenResponse(tokenJson);
    } catch (err) {
        return res.redirect(302, `/settings?brain2_connect_error=${encodeURIComponent(String(err?.message || err))}`);
    }

    let credentialId;
    try {
        const existingRows = listCredentials(row.orgId, { integration_type: provider.integrationType });
        const existing = existingRows.find((c) => c.label === provider.label);
        if (existing) {
            rotateCredential(existing.id, credentials, null);
            credentialId = existing.id;
            logIntegrationEvent(
                AuditActions.INTEGRATION_ROTATE,
                { type: 'user', id: row.userId },
                row.orgId,
                credentialId,
                req,
                { integration_type: provider.integrationType, via: 'oauth_connect_reconnect' },
            );
        } else {
            const created = createCredential({
                org_id: row.orgId,
                integration_type: provider.integrationType,
                label: provider.label,
                credentials,
                created_by: row.userId,
                credential_kind: 'service_api',
            });
            credentialId = created.id;
            logIntegrationEvent(
                AuditActions.INTEGRATION_CREATE,
                { type: 'user', id: row.userId },
                row.orgId,
                credentialId,
                req,
                { integration_type: provider.integrationType, via: 'oauth_connect' },
            );
        }
    } catch (err) {
        return res.redirect(302, `/settings?brain2_connect_error=${encodeURIComponent(`credential_store_failed: ${err?.message || err}`)}`);
    }

    // Server-side write of the feed_sources connection: the connection
    // must survive a closed popup or an interrupted browser session, so
    // this call, not a browser step, is what makes the connection live.
    try {
        const collectorUrl = process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848';
        const putRes = await fetchImpl(`${collectorUrl}/api/feed/sources/${provider.integrationType}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
            body: JSON.stringify({
                org_id: row.orgId,
                enabled: true,
                config: { credentialId, workspaceName: credentials.workspace_name || null },
            }),
        });
        if (!putRes.ok) {
            console.error(`[oauth-connect] org=${row.orgId} provider=${provider.id}: collector PUT /api/feed/sources failed HTTP ${putRes.status}`);
            return res.redirect(302, '/settings?brain2_connect_error=collector_unreachable');
        }
    } catch (err) {
        console.error(`[oauth-connect] org=${row.orgId} provider=${provider.id}: collector PUT /api/feed/sources unreachable — ${err.message}`);
        return res.redirect(302, '/settings?brain2_connect_error=collector_unreachable');
    }

    const redirectTo = row.redirectTo || '/settings';
    const separator = redirectTo.includes('?') ? '&' : '?';
    return res.redirect(302, `${redirectTo}${separator}brain2_connected=${provider.id}`);
}

const { router } = createOauthConnectRouter();
export default router;
