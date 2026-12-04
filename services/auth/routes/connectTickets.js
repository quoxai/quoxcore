/**
 * VAULT-OAUTH P1: connect-ticket routes ("connect my Gmail" by chat).
 *
 *   orgRouter      (mount at /api)                POST /orgs/:orgId/connect/tickets, GET /orgs/:orgId/connect/tickets/:id
 *   openRouter     (mount at /api/auth/connect)   POST /open, POST /submit
 *   internalRouter (mount at /api/internal/connect) POST /tickets, GET /tickets/:id,
 *                  GET /tickets?user_id&org_id&provider=a,b (that person's latest link for one provider)   (service key)
 *
 * The link is `<configured app address>/connect#t=<ticket>`. The ticket rides the #fragment, which a
 * browser never sends, so it never reaches a request line, an access log or a Referer; the page posts
 * it once to /open and gets a form token back (VULCAN V3). No configured address = no link (never the
 * Host header). The org routes take the shared requireOrgMembership guard.
 *
 * P2 submit (secret_form): the form token is peeked (read only) to learn the ticket's org, then the
 * org's own gates run (requireOrgMembership; SECRETS_WRITE only for an org-visible write, see
 * connectWriteGate: a member connects their own personal credential); named mail providers pin
 * their IMAP server; the
 * fields are checked against the registry; THEN the ticket is spent in one guarded transaction that
 * re-checks the person (V2); THEN the live test (V8); only on a pass the vault write (owned by the
 * person), and for mail the InboxQ mailbox, rolled back if that fails. CSRF is the auth service's
 * global double-submit check (this path is not exempt). Field values are never echoed, logged or
 * audited: audit rows carry ticket id, provider, kind.
 *
 * P6 oauth (google_mail, google_calendar): minting needs the org's Google OAuth app (`quox vault
 * oauth-app set google`). The page posts its form token to POST /oauth/start, which spends the ticket
 * in the same guarded transaction as the secret form (V2) and, in that transaction, creates the
 * broker's single-use PKCE state bound to the ticket; it answers the consent URL, whose redirect_uri is
 * the configured app address. The Google callback (routes/oauth-connect.js) finishes the ticket.
 */
import { Router } from 'express';
import { getDb as defaultGetDb, queries } from '../db/index.js';
import { authenticate as defaultAuthenticate } from '../middleware/authenticate.js';
import { requireOrgMembership as defaultRequireOrgMembership } from '../middleware/org.js';
import { logAuthEvent } from '../utils/audit.js';
import { safeCompare } from '../utils/crypto.js';
import { isNonHumanPrincipal as defaultIsNonHuman } from '../utils/principal.js';
import { readInstanceConfigValue } from '../lib/instanceConfigOverrides.js';
import { requireCapability } from '../middleware/authorize.js';
import { Capabilities } from '../utils/policy.js';
import {
    mintConnectTicket, openConnectTicket, peekConnectFormToken, submitConnectTicket, recordConnectResult,
    getConnectTicketStatus, getLatestConnectTicketStatus, CONNECT_TICKET_TTL_MS,
} from '../lib/connectTicket.js';
import { CONNECT_PROVIDERS, connectProvider } from '../lib/connectProviders.js';
import { getType as defaultGetIntegrationType } from '../config/integrationTypeRegistry.js';
import { buildConnectTesters, scrubSecrets } from '../lib/connectTesters.js';
import { createConnectCredential, removeConnectCredential } from '../lib/connectVault.js';
import { registerMailAccount as defaultRegisterMailAccount } from '../lib/connectMailAccount.js';
import { getProvider as getOauthProvider, resolveProviderClient } from '../config/oauthConnectProviders.js';
import { readOauthApp } from '../lib/oauthApps.js';
import { createOauthState, oauthNonceCookie } from '../lib/oauthConnectState.js';
import { redirectUriFor, buildAuthorizeUrl } from '../lib/oauthConnectFlow.js';

const INVALID = { error: 'invalid_or_expired', message: 'This connect link is not valid any more. Ask Quox for a new one.' };

/** A person who may hold a connect link: active, human, an active member of the org. */
export function defaultGetPerson(userId, orgId) {
    const user = queries.getUserById(userId);
    if (!user || user.status !== 'active') return { ok: false, reason: 'user_inactive' };
    if (user.actor_type && user.actor_type !== 'human') return { ok: false, reason: 'human_required' };
    const m = queries.getOrgMembership(orgId, userId);
    if (!m || m.status !== 'active') return { ok: false, reason: 'not_member' };
    return { ok: true };
}

/** Only an address someone configured (Settings / `quox server config app-url`, or APP_BASE_URL). */
export function defaultConfiguredBaseUrl() {
    const v = readInstanceConfigValue('app_base_url') || process.env.APP_BASE_URL || '';
    try { return v ? new URL(v).origin : null; } catch { return null; }
}

const defaultAudit = (action, meta) => logAuthEvent(action, meta.user_id || null, null, meta, meta.org_id || null);

function noStore(res) { res.set('Cache-Control', 'no-store'); }

function linkFor(base, ticket) { return `${base}/connect#t=${ticket}`; }

/** Exactly one value of each: these replace helmet's, and helmet's report-only CSP (frame-ancestors 'self') goes. */
function pageHeaders(res) {
    noStore(res);
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Frame-Options', 'DENY');
    res.set('Content-Security-Policy', "frame-ancestors 'none'");
    res.removeHeader('Content-Security-Policy-Report-Only');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
/**
 * May this request carry a secret? https (req.secure: Express honours X-Forwarded-Proto from the one
 * trusted hop, nginx, via server.js `trust proxy` 1), or plain http to a loopback address (dev on the
 * same machine, the traffic never leaves it). Anything else is plain http on a network.
 */
export function isSecureTransport(req) {
    if (req.secure) return true;
    const host = String(req.hostname || '').toLowerCase();
    return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
}

/** Field DEFINITIONS for the form (from the registry); never a value. Pinned server fields are not offered. */
export function formFieldsFor(type, provider = null) {
    const pinned = provider?.imap ? new Set(['imap_host', 'imap_port']) : new Set();
    return (type?.fields || []).filter((f) => !pinned.has(f.key)).map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        required: Boolean(f.required),
        secret: f.type === 'password',
        placeholder: f.placeholder || null,
        default: f.default ?? null,
        help: f.help || null,
    }));
}

/** Only the keys the provider declares; registry defaults fill the gaps; strings trimmed (not secrets). */
export function pickFields(type, raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {};
    for (const f of type?.fields || []) {
        let v = Object.prototype.hasOwnProperty.call(src, f.key) ? src[f.key] : undefined;
        if (typeof v === 'string' && f.type !== 'password') v = v.trim();
        if (v === '' || v === undefined || v === null) v = f.default;
        if (v === undefined || v === null || v === '') continue;
        if (f.type === 'boolean') v = v === true || v === 'true' || v === 'on';
        else if (typeof v !== 'string') v = String(v);
        out[f.key] = v;
    }
    return out;
}

/** The visibility every connect-link credential is written with: the person's own. */
export const CONNECT_VISIBILITY = 'personal';

/**
 * Owner fork decided 2026-11-16: a member may connect their OWN mailbox. A personal credential owned
 * by the person needs only active membership (checked by requireOrgMembership and again inside the
 * spend); anything org-visible still needs the vault's SECRETS_WRITE middleware.
 */
export function connectWriteGate(visibility, requireSecretsWrite) {
    if (visibility === CONNECT_VISIBILITY) return (req, res, next) => next();
    return requireSecretsWrite;
}

/** Plain-words summary of a connect that worked (no secret; only names the provider gave back). */
function connectedSummary(provider, family, facts, fields) {
    if (family === 'mail') {
        const n = Number(facts.folders) || 0;
        return `${provider.label} connected, ${n} folder${n === 1 ? '' : 's'}`;
    }
    if (family === 'slack') return facts.team ? `Slack connected, workspace ${scrubSecrets(facts.team, fields)}` : 'Slack connected';
    if (family === 'github') return facts.login ? `GitHub connected as ${scrubSecrets(facts.login, fields)}` : 'GitHub connected';
    return `${provider.label} connected`;
}

function credentialLabel(provider, family, facts, fields) {
    if (family === 'mail') return `${provider.label} (${fields.username})`;
    if (family === 'slack' && facts.team) return `Slack (${facts.team})`;
    if (family === 'github' && facts.login) return `GitHub (${facts.login})`;
    return provider.label;
}

export function createConnectTicketRouters({
    getDb = defaultGetDb,
    authenticate = defaultAuthenticate,
    requireOrgMembership = defaultRequireOrgMembership,
    isNonHumanPrincipal = defaultIsNonHuman,
    getPerson = defaultGetPerson,
    configuredBaseUrl = defaultConfiguredBaseUrl,
    audit = defaultAudit,
    secureTransport = isSecureTransport,
    // P2 submit. SECRETS_WRITE is the vault's own gate, reused, never re-implemented here.
    requireSecretsWrite = requireCapability(Capabilities.SECRETS_WRITE),
    getIntegrationType = defaultGetIntegrationType,
    testers = buildConnectTesters(),
    vault = { create: createConnectCredential, remove: removeConnectCredential },
    registerMailAccount = defaultRegisterMailAccount,
    // P6: the org's OAuth app (lib/oauthApps.js) -> { clientId, clientSecret } | null
    readApp = (orgId, app) => readOauthApp(getDb(), orgId, app),
} = {}) {
    // Shared mint: provider list decides the kind; the address must be configured; the person must hold.
    function mint(res, { orgId, userId, providerId, requestedBy, corr, via }) {
        const provider = connectProvider(providerId);
        if (!provider) return res.status(400).json({ error: 'unknown_provider', message: `Quox cannot make a connect link for "${providerId}" yet.`, providers: Object.keys(CONNECT_PROVIDERS) });
        const person = getPerson(userId, orgId);
        if (!person.ok) return res.status(403).json({ error: person.reason === 'human_required' ? 'human_required' : 'not_member', message: 'A connect link is only made for a person in this organisation.' });
        const base = configuredBaseUrl();
        if (!base) return res.status(409).json({ error: 'no_app_address', message: 'This Quox has no public address set, so a link would point nowhere. Set it with `quox server config app-url <https://address>`.' });
        if (provider.kind === 'oauth' && !resolveProviderClient(getOauthProvider(provider.oauthProvider), orgId, { readApp })) {
            return res.status(409).json({ error: 'oauth_app_not_configured', message: `${provider.label} connects through Google, and this organisation has no Google OAuth app set up yet. An organisation admin sets it once with \`quox vault oauth-app set google --client-id <id> --client-secret-stdin\`.` });
        }
        const m = mintConnectTicket(getDb(), { orgId, userId, provider: provider.id, kind: provider.kind, requestedBy, corr });
        if (!m.ok) return res.status(429).json({ error: 'rate_limited', message: 'Too many connect links in ten minutes. Wait a little and ask again.' });
        audit('connect_ticket.minted', { ticket_id: m.id, provider: provider.id, kind: provider.kind, user_id: userId, org_id: orgId, requested_by: requestedBy || null, corr: corr || null, via });
        noStore(res);
        return res.status(201).json({
            id: m.id,
            url: linkFor(base, m.ticket),
            provider: provider.id,
            label: provider.label,
            kind: provider.kind,
            expires_at: m.expiresAt,
            ttl_seconds: Math.round(CONNECT_TICKET_TTL_MS / 1000),
        });
    }

    const orgRouter = Router();
    orgRouter.post('/orgs/:orgId/connect/tickets', authenticate(), requireOrgMembership, (req, res) => {
        if (isNonHumanPrincipal(req)) return res.status(403).json({ error: 'human_required', message: 'Only a signed-in person can ask for a connect link.' });
        const providerId = req.body?.provider;
        return mint(res, { orgId: req.params.orgId, userId: req.user.id, providerId, requestedBy: `user:${req.user.id}`, corr: null, via: 'person' });
    });
    orgRouter.get('/orgs/:orgId/connect/tickets/:id', authenticate(), requireOrgMembership, (req, res) => {
        noStore(res);
        const st = getConnectTicketStatus(getDb(), req.params.id, { userId: req.user.id, orgId: req.params.orgId });
        if (!st) return res.status(404).json({ error: 'not_found' });
        return res.json(st);
    });

    const openRouter = Router();
    openRouter.post('/open', authenticate(), (req, res) => {
        pageHeaders(res);
        const ticket = typeof req.body?.ticket === 'string' ? req.body.ticket : null; // body only, never the query string
        const o = openConnectTicket(getDb(), ticket, { sessionUserId: req.user?.id });
        if (!o.ok) {
            audit('connect_ticket.open_refused', { reason: o.reason, user_id: req.user?.id || null });
            return res.status(404).json(INVALID);
        }
        const provider = connectProvider(o.provider);
        audit('connect_ticket.opened', { ticket_id: o.id, provider: o.provider, kind: o.kind, user_id: req.user.id, org_id: o.orgId });
        const fields = provider && o.kind === 'secret_form' ? formFieldsFor(getIntegrationType(provider.integrationType), provider) : [];
        return res.json({ id: o.id, provider: o.provider, label: provider?.label || o.provider, kind: o.kind, form_token: o.formToken, expires_at: o.expiresAt, fields, secure_transport: Boolean(secureTransport(req)) });
    });

    // ---- P2: the secret form's one submit ---------------------------------------------------
    // 1) learn the ticket's org from the form token (read only) so the org gates can run
    const peekTicket = (req, res, next) => {
        pageHeaders(res);
        if (isNonHumanPrincipal(req)) return res.status(403).json({ error: 'human_required', message: 'Only the person the link was made for can use it.' });
        // A secret never crosses a network in plain http; nothing is spent, so an https link still works.
        if (!secureTransport(req)) {
            audit('connect_ticket.submit_refused', { reason: 'plain_http', user_id: req.user?.id || null });
            return res.status(426).json({ error: 'https_required', message: 'This Quox is opened over plain http, so a password typed here could be read on the network. Open Quox over https and ask for a new link.' });
        }
        const formToken = typeof req.body?.form_token === 'string' ? req.body.form_token : null;
        const peek = peekConnectFormToken(getDb(), formToken);
        if (!peek || peek.userId !== req.user?.id || peek.kind !== 'secret_form') {
            audit('connect_ticket.submit_refused', { reason: peek ? 'wrong_person_or_kind' : 'unknown', user_id: req.user?.id || null });
            return res.status(404).json(INVALID);
        }
        req.connectPeek = peek;
        req.params = { ...req.params, orgId: peek.orgId }; // the ticket's org, never a body field
        return next();
    };

    openRouter.post('/submit', authenticate(), peekTicket, requireOrgMembership, connectWriteGate(CONNECT_VISIBILITY, requireSecretsWrite), async (req, res) => {
        const peek = req.connectPeek;
        const provider = connectProvider(peek.provider);
        const type = provider ? getIntegrationType(provider.integrationType) : null;
        const tester = provider ? testers[provider.id] : null;
        if (!provider || !type || typeof tester !== 'function') return res.status(404).json(INVALID);

        // 2) a form the person can fix does not spend the link
        const fields = pickFields(type, req.body?.fields);
        // SSRF: a named provider dials only its own IMAP server, whatever was submitted.
        if (provider.imap) {
            fields.imap_host = provider.imap.host;
            fields.imap_port = String(provider.imap.port);
        }
        for (const f of type.fields) {
            if (f.required && !fields[f.key]) return res.status(400).json({ error: 'validation_error', field: f.key, message: `${f.label} is required.` });
            if (f.prefix && fields[f.key] && !String(fields[f.key]).startsWith(f.prefix)) return res.status(400).json({ error: 'validation_error', field: f.key, message: `${f.label} should start with ${f.prefix}` });
        }

        // 3) spend the ticket: ONE guarded transaction re-checking expiry, use, person, membership (V2)
        const spent = submitConnectTicket(getDb(), req.body.form_token, { sessionUserId: req.user.id, checkPerson: getPerson });
        if (!spent.ok) {
            audit('connect_ticket.submit_refused', { reason: spent.reason, ticket_id: peek.id, user_id: req.user.id, org_id: peek.orgId });
            return res.status(404).json(INVALID);
        }
        const base = { ticket_id: spent.id, provider: provider.id, kind: spent.kind, user_id: spent.userId, org_id: spent.orgId };
        audit('connect_ticket.submitted', base);
        const family = tester.family || null;

        const failed = (stage, plain) => {
            const summary = `${provider.label} did not connect: ${scrubSecrets(plain, fields)}`.slice(0, 400);
            recordConnectResult(getDb(), spent.id, { status: 'failed', summary });
            audit('connect_ticket.failed', { ...base, stage });
            return res.status(422).json({ id: spent.id, status: 'failed', provider: provider.id, label: provider.label, summary });
        };

        // 4) LIVE test before anything is stored (V8)
        let facts;
        try {
            facts = await tester(fields, { orgId: spent.orgId });
        } catch {
            facts = { ok: false, reason: 'Quox could not run the test just now. Nothing was saved.' };
        }
        if (!facts || !facts.ok) return failed('live_test', facts?.reason || 'The test did not pass. Nothing was saved.');
        audit('connect_ticket.tested', base);

        // 5) the vault write, owned by the person
        let created;
        try {
            created = await vault.create({
                orgId: spent.orgId, userId: spent.userId, integrationType: provider.integrationType,
                label: credentialLabel(provider, family, facts, fields), fields, visibility: CONNECT_VISIBILITY,
                ticketId: spent.id, provider: provider.id, req,
            });
        } catch {
            created = { ok: false, message: 'The vault could not save it.' };
        }
        if (!created?.ok || !created.credential?.id) return failed('vault_write', created?.message || 'The vault could not save it.');
        const credentialId = created.credential.id;

        // 6) mail: the InboxQ mailbox for the person; if that fails, nothing half made
        if (family === 'mail') {
            let reg;
            try {
                reg = await registerMailAccount({ orgId: spent.orgId, ownerUserId: spent.userId, credentialId, emailAddress: fields.username });
            } catch {
                reg = { ok: false, reason: 'Quox could not reach InboxQ to add the mailbox.' };
            }
            if (!reg?.ok) {
                let removed = false;
                try { removed = await vault.remove({ credentialId, orgId: spent.orgId, userId: spent.userId }); } catch { removed = false; }
                if (!removed) audit('connect_ticket.rollback_failed', { ...base, credential_id: credentialId });
                return failed('mailbox_register', `${reg?.reason || 'InboxQ could not add the mailbox.'} ${removed
                    ? 'Nothing was kept.'
                    : 'The saved password could not be removed automatically; delete it under Settings, Vault.'}`);
            }
        }

        const summary = connectedSummary(provider, family, facts, fields);
        recordConnectResult(getDb(), spent.id, { status: 'connected', summary, credentialId });
        audit('connect_ticket.connected', { ...base, credential_id: credentialId });
        return res.json({ id: spent.id, status: 'connected', provider: provider.id, label: provider.label, summary, credential_id: credentialId });
    });

    // ---- P6: an oauth ticket's one step: spend it, start the consent -------------------------
    const peekOauthTicket = (req, res, next) => {
        pageHeaders(res);
        if (isNonHumanPrincipal(req)) return res.status(403).json({ error: 'human_required', message: 'Only the person the link was made for can use it.' });
        const formToken = typeof req.body?.form_token === 'string' ? req.body.form_token : null;
        const peek = peekConnectFormToken(getDb(), formToken);
        if (!peek || peek.userId !== req.user?.id || peek.kind !== 'oauth') {
            audit('connect_ticket.consent_refused', { reason: peek ? 'wrong_person_or_kind' : 'unknown', user_id: req.user?.id || null });
            return res.status(404).json(INVALID);
        }
        req.connectPeek = peek;
        req.params = { ...req.params, orgId: peek.orgId }; // the ticket's org, never a body field
        return next();
    };

    openRouter.post('/oauth/start', authenticate(), peekOauthTicket, requireOrgMembership, (req, res) => {
        const peek = req.connectPeek;
        const provider = connectProvider(peek.provider);
        const op = provider ? getOauthProvider(provider.oauthProvider) : null;
        if (!provider || provider.kind !== 'oauth' || !op) return res.status(404).json(INVALID);
        // Checks the person cannot fix by retrying come first, so they do NOT spend the link.
        const base = configuredBaseUrl();
        if (!base) return res.status(409).json({ error: 'no_app_address', message: 'This Quox has no public address set, so Google could not send you back. Set it with `quox server config app-url <https://address>`.' });
        const client = resolveProviderClient(op, peek.orgId, { readApp });
        if (!client) return res.status(409).json({ error: 'oauth_app_not_configured', message: `${provider.label} connects through Google, and this organisation has no Google OAuth app set up. Ask an organisation admin.` });

        // ONE transaction: the guarded spend (re-checks expiry, use, person, membership: V2) and the
        // broker state bound to this ticket. Either both happen or neither does.
        let spent; let st;
        try {
            getDb().transaction(() => {
                spent = submitConnectTicket(getDb(), req.body.form_token, { sessionUserId: req.user.id, checkPerson: getPerson });
                if (!spent.ok) return;
                st = createOauthState(getDb(), { provider: op.id, callbackId: op.callbackId, orgId: spent.orgId, userId: spent.userId, connectTicketId: spent.id });
            })();
        } catch {
            return res.status(500).json({ error: 'internal_error', message: 'Quox could not start the sign-in. Ask Quox for a new link.' });
        }
        if (!spent || !spent.ok) {
            audit('connect_ticket.consent_refused', { reason: spent?.reason || 'unknown', ticket_id: peek.id, user_id: req.user.id, org_id: peek.orgId });
            return res.status(404).json(INVALID);
        }
        audit('connect_ticket.consent_started', { ticket_id: spent.id, provider: provider.id, kind: spent.kind, user_id: spent.userId, org_id: spent.orgId });
        const url = buildAuthorizeUrl({ provider: op, client, redirectUri: redirectUriFor(base, op), state: st.state, codeChallenge: st.codeChallenge });
        // Bind the consent to THIS browser (VULCAN FND_01M7MTH9CK94VR9AZ1PBPKGE0C): the callback refuses any other.
        res.append('Set-Cookie', oauthNonceCookie(st.nonce, st.state));
        return res.json({ id: spent.id, provider: provider.id, label: provider.label, authorize_url: url });
    });

    const internalRouter = Router();
    internalRouter.use((req, res, next) => {
        const expected = process.env.INTERNAL_SERVICE_KEY;
        const got = req.headers['x-service-key'];
        if (!expected || !got || !safeCompare(String(got), expected)) return res.status(401).json({ error: 'unauthorized' });
        return next();
    });
    // The collector passes the person from its verified turn record (VULCAN V1); this route trusts the
    // service key for WHO is asking, and still checks that person is a human member here.
    internalRouter.post('/tickets', (req, res) => {
        const { org_id: orgId, user_id: userId, provider, requested_by: requestedBy, corr } = req.body || {};
        if (!orgId || !userId) return res.status(400).json({ error: 'person_required', message: 'A connect link needs the person and org of the chat turn.' });
        return mint(res, { orgId, userId, providerId: provider, requestedBy: requestedBy || 'collector', corr, via: 'collector' });
    });
    // The person's latest link for one provider, when the chat has no ticket id (the person made it with the CLI).
    // Same person-from-the-collector rule as above; never crosses person or org.
    internalRouter.get('/tickets', (req, res) => {
        noStore(res);
        const { user_id: userId, org_id: orgId, provider } = req.query;
        if (!userId || !orgId) return res.status(400).json({ error: 'person_required' });
        if (!provider || typeof provider !== 'string') return res.status(400).json({ error: 'provider_required' });
        // A comma-separated list of stored names (gmail,google_mail): at most 4, each [a-z0-9_]{1,40}.
        const names = provider.split(',');
        if (names.length > 4 || !names.every((n) => /^[a-z0-9_]{1,40}$/.test(n))) return res.status(400).json({ error: 'provider_invalid' });
        const st = getLatestConnectTicketStatus(getDb(), { userId: String(userId), orgId: String(orgId), provider: names });
        if (!st) return res.status(404).json({ error: 'not_found' });
        return res.json(st);
    });
    internalRouter.get('/tickets/:id', (req, res) => {
        noStore(res);
        const { user_id: userId, org_id: orgId } = req.query;
        if (!userId || !orgId) return res.status(400).json({ error: 'person_required' });
        const st = getConnectTicketStatus(getDb(), req.params.id, { userId: String(userId), orgId: String(orgId) });
        if (!st) return res.status(404).json({ error: 'not_found' });
        return res.json(st);
    });

    return { orgRouter, openRouter, internalRouter };
}

export default createConnectTicketRouters;
