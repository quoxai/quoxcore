/**
 * VAULT-OAUTH P6: an org's OAuth app registrations ("Quox's Google app" for this org), held in the vault.
 *
 * The client id + client secret used to be env-only (GOOGLE_OAUTH_CLIENT_ID / _SECRET), a hidden switch.
 * They are now an org-admin setting: `quox vault oauth-app set google --client-id <id> --client-secret-stdin`
 * (PUT /api/orgs/:orgId/connect/oauth-apps/google, ORG_MANAGE_SETTINGS, a person only).
 *
 * Storage: the org secrets store (utils/secrets.js, master-key encrypted, covered by key rotation via
 * config/encryptedStores.js), one row per org + app named `oauth_app:<app>`. The value is the client
 * secret; the client id (not a secret, Google shows it in every consent URL) rides in metadata.
 * Nothing here returns, logs or echoes the secret except readOauthApp, which only the broker calls.
 */
import { createSecret, updateSecret, revealSecret, deleteSecret } from '../utils/secrets.js';

export const OAUTH_APPS = Object.freeze({
    google: Object.freeze({
        id: 'google',
        label: 'Google',
        clientIdPattern: /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/,
        clientIdHint: 'a Google client id ends in .apps.googleusercontent.com',
        consoleUrl: 'https://console.cloud.google.com/auth/clients',
    }),
});

const secretName = (app) => `oauth_app:${app}`;

function appOf(app) {
    return typeof app === 'string' && Object.prototype.hasOwnProperty.call(OAUTH_APPS, app) ? OAUTH_APPS[app] : null;
}

function rowFor(db, orgId, app) {
    return db.prepare('SELECT id, metadata_json, updated_at FROM secrets WHERE org_id = ? AND scope_id IS NULL AND name = ?')
        .get(orgId, secretName(app)) || null;
}

function metaOf(row) {
    try { return JSON.parse(row?.metadata_json || '{}') || {}; } catch { return {}; }
}

/** -> { ok: true } | { ok: false, field, message } (messages never quote the secret) */
export function validateOauthAppInput(app, { clientId, clientSecret } = {}) {
    const a = appOf(app);
    if (!a) return { ok: false, field: 'app', message: `Quox has no OAuth app called "${app}".` };
    if (typeof clientId !== 'string' || !a.clientIdPattern.test(clientId.trim())) {
        return { ok: false, field: 'client_id', message: `That client id does not look right: ${a.clientIdHint}.` };
    }
    if (typeof clientSecret !== 'string' || !clientSecret) return { ok: false, field: 'client_secret', message: 'The client secret is required.' };
    if (/\s/.test(clientSecret) || clientSecret.length < 8 || clientSecret.length > 512) {
        return { ok: false, field: 'client_secret', message: 'The client secret does not look right (it has spaces in it, or is too short or too long). Copy it again from the console.' };
    }
    return { ok: true };
}

/** Public-safe status: never the secret. -> { app, label, configured, client_id, updated_at } | null */
export function oauthAppStatus(db, orgId, app) {
    const a = appOf(app);
    if (!a) return null;
    const row = orgId ? rowFor(db, orgId, app) : null;
    const meta = metaOf(row);
    return { app: a.id, label: a.label, configured: Boolean(row && meta.client_id), client_id: row ? (meta.client_id || null) : null, updated_at: row ? row.updated_at : null };
}

/** The broker's read: -> { clientId, clientSecret } | null */
export function readOauthApp(db, orgId, app) {
    if (!appOf(app) || !orgId) return null;
    const row = rowFor(db, orgId, app);
    const meta = metaOf(row);
    if (!row || !meta.client_id) return null;
    let revealed;
    try { revealed = revealSecret(db, orgId, row.id); } catch { return null; }
    if (!revealed?.value) return null;
    return { clientId: meta.client_id, clientSecret: revealed.value };
}

/** Create or rotate. Throws on bad input (message is safe to show). -> status */
export function setOauthApp(db, orgId, app, { clientId, clientSecret, userId } = {}) {
    if (!orgId) throw new Error('setOauthApp requires an orgId');
    if (!userId) throw new Error('setOauthApp requires the person setting it');
    const v = validateOauthAppInput(app, { clientId, clientSecret });
    if (!v.ok) throw Object.assign(new Error(v.message), { code: 'validation_error', field: v.field });
    const metadata = { kind: 'oauth_app', app, client_id: clientId.trim() };
    const existing = rowFor(db, orgId, app);
    if (existing) {
        updateSecret(db, orgId, existing.id, { value: clientSecret, metadata });
    } else {
        createSecret(db, orgId, {
            name: secretName(app),
            value: clientSecret,
            description: `${OAUTH_APPS[app].label} OAuth app for connect links (set with quox vault oauth-app set ${app})`,
            createdBy: userId,
            metadata,
        });
    }
    return oauthAppStatus(db, orgId, app);
}

/** -> true when a row was removed */
export function deleteOauthApp(db, orgId, app) {
    if (!appOf(app) || !orgId) return false;
    const row = rowFor(db, orgId, app);
    if (!row) return false;
    deleteSecret(db, orgId, row.id);
    return true;
}

export default { OAUTH_APPS, oauthAppStatus, readOauthApp, setOauthApp, deleteOauthApp, validateOauthAppInput };
