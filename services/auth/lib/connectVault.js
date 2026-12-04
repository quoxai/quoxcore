/**
 * VAULT-OAUTH P2: the connect form's vault write and its rollback.
 *
 * Composes the SAME pieces POST /orgs/:orgId/integrations runs (routes/integrations.js): the
 * registry field rules (validateCredentials), the credential-kind shape check
 * (validateKindAndPolicy), label uniqueness, db/integrations.js createCredential (encrypts at
 * rest) and the integration.create audit row. It writes ONLY personal credentials (owner fork
 * 2026-11-16: a member connects their own); org-visible writes stay on the vault route and its
 * SECRETS_WRITE gate.
 *
 * The credential belongs to the person: created_by = them, visibility 'personal'.
 * Lazy imports keep the route module light to load in tests.
 */

async function deps() {
    const [integrationsRoute, db, registry, audit] = await Promise.all([
        import('../routes/integrations.js'),
        import('../db/integrations.js'),
        import('../config/integrationTypeRegistry.js'),
        import('../utils/audit.js'),
    ]);
    return { integrationsRoute, db, registry, audit };
}

/** A label that is free for this org + type ("Gmail (ada@gmail.com)", then " 2", " 3" ...). */
function freeLabel(labelExists, orgId, integrationType, base) {
    const trimmed = String(base).trim().slice(0, 240);
    if (!labelExists(orgId, integrationType, trimmed, null)) return trimmed;
    for (let i = 2; i < 100; i++) {
        const l = `${trimmed} ${i}`;
        if (!labelExists(orgId, integrationType, l, null)) return l;
    }
    return `${trimmed} ${Date.now()}`;
}

/** -> { ok: true, credential: { id, label } } | { ok: false, message } (message never holds a value) */
export async function createConnectCredential({ orgId, userId, integrationType, label, fields, visibility = 'personal', ticketId, provider, req = null }) {
    // A connect link only ever writes the person's own credential; an org-visible write belongs to the
    // vault route and its SECRETS_WRITE gate.
    if (visibility !== 'personal') return { ok: false, message: 'A connect link only saves a personal credential.' };
    const { integrationsRoute, db, registry, audit } = await deps();
    const type = registry.INTEGRATION_TYPES[integrationType];
    if (!type) return { ok: false, message: `Quox has no vault type for ${integrationType}.` };
    const v = integrationsRoute.validateCredentials(integrationType, fields);
    if (!v.valid) return { ok: false, message: v.message };
    const kind = type.credentialKind || 'service_api';
    const k = integrationsRoute.validateKindAndPolicy(kind, undefined, fields);
    if (!k.valid) return { ok: false, message: k.message };
    const credential = db.createCredential({
        org_id: orgId,
        integration_type: integrationType,
        label: freeLabel(db.labelExists, orgId, integrationType, label),
        credentials: fields,
        auth_type: 'api_key',
        description: 'Connected by its owner through a one-time connect link.',
        metadata_json: JSON.stringify({ connect_ticket_id: ticketId, connect_provider: provider }),
        created_by: userId,
        visibility,
        credential_kind: kind,
    });
    audit.logIntegrationEvent(
        audit.AuditActions.INTEGRATION_CREATE,
        { type: 'user', id: userId },
        orgId,
        credential.id,
        req,
        { integration_type: integrationType, label: credential.label, via: 'connect_link', connect_ticket_id: ticketId },
    );
    return { ok: true, credential: { id: credential.id, label: credential.label } };
}

/**
 * VAULT-OAUTH P6: the vault write after Google consent. Same pieces as createConnectCredential, minus
 * the registry FORM check (the form is for app passwords; an OAuth credential has no password field to
 * fill): the credential-kind shape check still runs (email_account accepts oauth_provider +
 * oauth_refresh_token), and the type must exist. Personal only, owned by the person.
 * -> { ok: true, credential: { id, label } } | { ok: false, message }
 */
export async function createOauthConnectCredential({ orgId, userId, integrationType, label, fields, visibility = 'personal', ticketId, provider, req = null }) {
    if (visibility !== 'personal') return { ok: false, message: 'A connect link only saves a personal credential.' };
    if (!fields || fields.oauth_provider == null || !fields.oauth_refresh_token) return { ok: false, message: 'Google did not give Quox lasting access.' };
    if (Object.prototype.hasOwnProperty.call(fields, 'password') || Object.prototype.hasOwnProperty.call(fields, 'access_token')) {
        return { ok: false, message: 'An OAuth connection never stores a password or an access token.' };
    }
    const { integrationsRoute, db, registry, audit } = await deps();
    const type = registry.INTEGRATION_TYPES[integrationType];
    if (!type) return { ok: false, message: `Quox has no vault type for ${integrationType}.` };
    const kind = type.credentialKind || 'service_api';
    const k = integrationsRoute.validateKindAndPolicy(kind, undefined, fields);
    if (!k.valid) return { ok: false, message: k.message };
    const credential = db.createCredential({
        org_id: orgId,
        integration_type: integrationType,
        label: freeLabel(db.labelExists, orgId, integrationType, label),
        credentials: fields,
        auth_type: 'oauth2',
        description: 'Connected by its owner through Google consent from a one-time connect link.',
        metadata_json: JSON.stringify({ connect_ticket_id: ticketId, connect_provider: provider, oauth_provider: fields.oauth_provider }),
        created_by: userId,
        visibility,
        credential_kind: kind,
    });
    audit.logIntegrationEvent(
        audit.AuditActions.INTEGRATION_CREATE,
        { type: 'user', id: userId },
        orgId,
        credential.id,
        req,
        { integration_type: integrationType, label: credential.label, via: 'connect_link_oauth', connect_ticket_id: ticketId },
    );
    return { ok: true, credential: { id: credential.id, label: credential.label } };
}

/** Undo a connect write (the next step failed). Only a credential this person just made in this org. */
export async function removeConnectCredential({ credentialId, orgId, userId, req = null }) {
    const { db, audit } = await deps();
    const c = db.getCredentialById(credentialId);
    if (!c || c.org_id !== orgId || c.created_by !== userId) return false;
    const removed = db.deleteCredential(credentialId);
    if (removed) {
        audit.logIntegrationEvent(
            audit.AuditActions.INTEGRATION_DELETE,
            { type: 'user', id: userId },
            orgId,
            credentialId,
            req,
            { via: 'connect_link_rollback' },
        );
    }
    return removed;
}

export default { createConnectCredential, createOauthConnectCredential, removeConnectCredential };
