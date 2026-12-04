/**
 * oauthConnectProviders.js — declarative registry for Brain2's
 * OAuth-connect providers (services/auth/routes/oauth-connect.js).
 *
 * Notion and Google Drive today (BRAIN2-OAUTH-NOTION, BRAIN2-OAUTH-GDRIVE).
 * Client id/secret are read ONLY from env — a provider whose env pair is
 * absent reports `configured: false`, and every oauth-connect route for it
 * fails loud with 409 `provider_not_configured`. Nothing is hardcoded here,
 * nothing invented when credentials are missing: no Notion or Google OAuth
 * app is provisioned on any deployment today, so `configured` is false
 * everywhere until an operator sets the matching env vars below. This is
 * also why feedSourceCatalog.js's `notion`/`gdrive` entries stay
 * `status: 'available'`, never `'live'` — see feedScheduler.js's matching
 * env-gated registration.
 *
 * VAULT-OAUTH P6: Google client id/secret are no longer env-only. An entry with `app: 'google'` takes
 * its client from the org's OAuth app setting (lib/oauthApps.js, `quox vault oauth-app set google`);
 * only the two Brain2 feed providers keep their env pair as a legacy fallback (resolveProviderClient).
 * google_mail and google_calendar are connect-link providers (flow: 'connect_ticket'): they start only
 * from a one-time connect ticket (POST /api/auth/connect/oauth/start) and share ONE redirect URI,
 * <app address>/api/connect/google/callback (callbackId 'google'). Every Google entry uses PKCE (S256)
 * and a form-encoded token exchange (tokenAuthStyle 'form', client_secret_post), which is what
 * Google's token endpoint expects.
 *
 * Adding another provider is one more entry here, plus whatever
 * provider-specific token-response shape it needs — the routes in
 * oauth-connect.js are written against this registry generically, never
 * against a single provider id by name.
 */

/**
 * OAUTH_CONNECT_PROVIDERS[id]:
 *   id               - matches feedSourceCatalog.js's sourceType AND the
 *                       integrations model's integration_type (one
 *                       provider id used consistently end to end).
 *   integrationType  - the integrationTypeRegistry.js key the resulting
 *                       credential is stored under.
 *   label            - the credential's `label` in the integrations vault
 *                       (also the reconnect-idempotency key, via
 *                       labelExists()).
 *   authorizeUrl     - the provider's OAuth authorize endpoint.
 *   tokenUrl         - the provider's OAuth token-exchange endpoint.
 *   tokenAuthStyle   - 'basic' (HTTP Basic client auth on the token
 *                       exchange, Notion's style) — the only style needed
 *                       until a second provider is added.
 *   extraAuthzParams - provider-specific query params always added to the
 *                       authorize URL (Notion requires `owner=user`).
 *   clientIdEnv / clientSecretEnv - the env var names holding the OAuth
 *                       app's client id/secret. Read live (a getter, not a
 *                       value captured at import time) so tests and
 *                       ops changes that set these env vars at runtime are
 *                       honoured without a process restart.
 *   parseTokenResponse(json) - maps the provider's raw token-exchange
 *                       response into the credentials object stored in the
 *                       vault, matching that integration_type's own field
 *                       schema. Throws on a response missing the fields it
 *                       needs — the callback route surfaces that as a
 *                       failed connect, never silently stores junk.
 */
export const OAUTH_CONNECT_PROVIDERS = {
    notion: {
        id: 'notion',
        integrationType: 'notion',
        label: 'Notion (Brain2 OAuth)',
        authorizeUrl: 'https://api.notion.com/v1/authorize',
        tokenUrl: 'https://api.notion.com/v1/oauth/token',
        tokenAuthStyle: 'basic',
        // Notion has no OAuth scope strings — access is capability-based
        // on the integration itself (configured read-only, no comment/
        // user-email capabilities, at notion.so/my-integrations) and
        // page-grant-based at consent time (the user picks which
        // pages/workspaces to share). owner=user is mandatory.
        extraAuthzParams: { owner: 'user' },
        callbackId: 'notion',
        flow: 'brain2_feed',
        // Notion documents no PKCE support on its public-integration token endpoint.
        pkce: false,
        clientIdEnv: 'NOTION_OAUTH_CLIENT_ID',
        clientSecretEnv: 'NOTION_OAUTH_CLIENT_SECRET',
        supportsRefresh: false,
        get clientId() {
            return process.env.NOTION_OAUTH_CLIENT_ID || '';
        },
        get clientSecret() {
            return process.env.NOTION_OAUTH_CLIENT_SECRET || '';
        },
        get configured() {
            return !!(process.env.NOTION_OAUTH_CLIENT_ID && process.env.NOTION_OAUTH_CLIENT_SECRET);
        },
        parseTokenResponse(json) {
            if (!json || !json.access_token) {
                throw new Error('Notion token response missing access_token');
            }
            return {
                integration_token: json.access_token,
                workspace_id: json.workspace_id || null,
                workspace_name: json.workspace_name || null,
                bot_id: json.bot_id || null,
            };
        },
    },
    // BRAIN2-OAUTH-GDRIVE: added mirroring the notion entry above. Google's
    // token endpoint also accepts HTTP Basic client auth (RFC 6749
    // client_secret_basic), so tokenAuthStyle: 'basic' is honoured
    // identically here. access_type=offline + prompt=consent are the two
    // extra authorize params Google needs to actually issue a refresh_token
    // on first connect — stored below for a future refresh-rotation path
    // (supportsRefresh: false for now, same not-yet-built limitation noted
    // in oauth-connect.js's token broker for every provider today).
    gdrive: {
        id: 'gdrive',
        integrationType: 'gdrive',
        label: 'Google Drive (Brain2 OAuth)',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        tokenAuthStyle: 'form',
        extraAuthzParams: {
            scope: 'https://www.googleapis.com/auth/drive.readonly',
            access_type: 'offline',
            prompt: 'consent',
        },
        app: 'google',
        callbackId: 'gdrive',
        flow: 'brain2_feed',
        pkce: true,
        clientIdEnv: 'GOOGLE_OAUTH_CLIENT_ID',
        clientSecretEnv: 'GOOGLE_OAUTH_CLIENT_SECRET',
        supportsRefresh: false,
        get clientId() {
            return process.env.GOOGLE_OAUTH_CLIENT_ID || '';
        },
        get clientSecret() {
            return process.env.GOOGLE_OAUTH_CLIENT_SECRET || '';
        },
        get configured() {
            return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET);
        },
        parseTokenResponse(json) {
            if (!json || !json.access_token) {
                throw new Error('Google token response missing access_token');
            }
            return {
                integration_token: json.access_token,
                refresh_token: json.refresh_token || null,
                expires_in: json.expires_in || null,
                scope: json.scope || null,
            };
        },
    },
    // VAULT-OAUTH P6: "connect my Gmail" by Google consent. The credential is the person's own `gmail`
    // email_account (oauth_provider + oauth_refresh_token, the shape credentialKinds reserves); InboxQ
    // signs in to IMAP with XOAUTH2 using an access token from the broker below, never a password.
    // https://mail.google.com/ is the only Google scope IMAP accepts (a RESTRICTED scope).
    google_mail: {
        id: 'google_mail',
        app: 'google',
        callbackId: 'google',
        flow: 'connect_ticket',
        family: 'mail',
        integrationType: 'gmail',
        label: 'Gmail',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        tokenAuthStyle: 'form',
        pkce: true,
        extraAuthzParams: {
            scope: 'openid email https://mail.google.com/',
            access_type: 'offline',
            prompt: 'consent',
        },
        imap: { host: 'imap.gmail.com', port: 993 },
        smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
        supportsRefresh: true,
    },
    // VAULT-OAUTH P6: "connect my Google Calendar". The person's own `google_calendar` credential holds
    // oauth_provider + oauth_refresh_token; Calendar-Q gets access tokens from the broker. Read-only
    // until LADON writes events (calendar.events is a later scope).
    google_calendar: {
        id: 'google_calendar',
        app: 'google',
        callbackId: 'google',
        flow: 'connect_ticket',
        family: 'calendar',
        integrationType: 'google_calendar',
        label: 'Google Calendar',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        tokenAuthStyle: 'form',
        pkce: true,
        extraAuthzParams: {
            scope: 'openid email https://www.googleapis.com/auth/calendar.readonly',
            access_type: 'offline',
            prompt: 'consent',
        },
        supportsRefresh: true,
    },
};

export function getProvider(providerId) {
    if (typeof providerId !== 'string') return null;
    return Object.prototype.hasOwnProperty.call(OAUTH_CONNECT_PROVIDERS, providerId) ? OAUTH_CONNECT_PROVIDERS[providerId] : null;
}

/** Every provider a callback path may finish (/api/connect/<callbackId>/callback). */
export function providersForCallback(callbackId) {
    return Object.values(OAUTH_CONNECT_PROVIDERS).filter((p) => p.callbackId === callbackId);
}

/**
 * The OAuth client for this provider in this org: the org's OAuth app setting first
 * (readApp(orgId, app) -> { clientId, clientSecret } | null); the env pair only for an entry that
 * declares one (the Brain2 feed providers, kept so an existing deployment does not go dark).
 * -> { clientId, clientSecret, source: 'setting' | 'env' } | null
 */
export function resolveProviderClient(provider, orgId, { readApp = null } = {}) {
    if (!provider) return null;
    if (provider.app && typeof readApp === 'function' && orgId) {
        const app = readApp(orgId, provider.app);
        if (app && app.clientId && app.clientSecret) return { clientId: app.clientId, clientSecret: app.clientSecret, source: 'setting' };
    }
    if (provider.clientIdEnv && provider.clientSecretEnv) {
        const clientId = process.env[provider.clientIdEnv] || '';
        const clientSecret = process.env[provider.clientSecretEnv] || '';
        if (clientId && clientSecret) return { clientId, clientSecret, source: 'env' };
    }
    return null;
}

/** Public-safe list: provider id + configured flag only, never secrets. */
export function listProviders({ orgId = null, readApp = null } = {}) {
    return Object.values(OAUTH_CONNECT_PROVIDERS).map((p) => ({
        provider: p.id,
        configured: Boolean(resolveProviderClient(p, orgId, { readApp })),
    }));
}
