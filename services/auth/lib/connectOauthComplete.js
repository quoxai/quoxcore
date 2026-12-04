/**
 * VAULT-OAUTH P6: finishing a connect ticket after Google consent (the Google callback's tail).
 *
 * Called by routes/oauth-connect.js AFTER the single-use state was spent and the code exchanged
 * (PKCE). In order, and stopping at the first failure with nothing half made:
 *   1. the person is re-checked (still active, human, an org member);
 *   2. Google must have granted lasting access (a refresh token) and named the address (id_token
 *      for this client: iss, aud, exp checked);
 *   3. LIVE test with the access token BEFORE anything is stored (VULCAN V8): XOAUTH2 IMAP LOGIN + LIST
 *      for Gmail (through InboxQ's engine), a calendar list for Google Calendar;
 *   4. the vault write: the person's OWN credential (visibility personal) holding oauth_provider +
 *      oauth_refresh_token. Never a password, never the access token (it is short-lived and the
 *      broker mints fresh ones);
 *   5. Gmail: the InboxQ mailbox for the person; Calendar: the Calendar-Q connection for the person.
 *      If that fails the credential is removed again;
 *   6. the ticket says connected / failed in plain words (no secret), for chat and `--wait`.
 * Audit rows carry ids, provider and kind only.
 */
import { recordConnectResult } from './connectTicket.js';
import { connectProvider } from './connectProviders.js';
import { identityFromIdToken } from './oauthConnectFlow.js';
import { buildConnectTesters, scrubSecrets } from './connectTesters.js';
import { createOauthConnectCredential, removeConnectCredential } from './connectVault.js';
import { registerMailAccount as defaultRegisterMailAccount } from './connectMailAccount.js';
import { registerCalendarConnection as defaultRegisterCalendar } from './connectCalendar.js';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function createConnectOauthCompleter({
    getDb,
    getPerson,
    testers = buildConnectTesters(),
    vault = { create: createOauthConnectCredential, remove: removeConnectCredential },
    registerMailAccount = defaultRegisterMailAccount,
    registerCalendar = defaultRegisterCalendar,
    audit = () => {},
} = {}) {
    if (typeof getDb !== 'function') throw new Error('createConnectOauthCompleter requires getDb');
    if (typeof getPerson !== 'function') throw new Error('createConnectOauthCompleter requires getPerson');

    const metaFor = (row, cp) => ({ ticket_id: row.connectTicketId, provider: cp?.id || row.provider, kind: 'oauth', user_id: row.userId, org_id: row.orgId });
    const ticketProvider = (row) => {
        for (const id of ['google_mail', 'google_calendar']) {
            const cp = connectProvider(id);
            if (cp && cp.oauthProvider === row.provider) return cp;
        }
        return null;
    };

    function fail({ row, provider, summary, stage }) {
        const cp = ticketProvider(row);
        const label = cp?.label || provider?.label || 'The connection';
        const text = String(summary || `${label} did not connect. Nothing was saved.`).slice(0, 400);
        try { recordConnectResult(getDb(), row.connectTicketId, { status: 'failed', summary: text }); } catch { /* the page still answers */ }
        audit('connect_ticket.failed', { ...metaFor(row, cp), stage: stage || 'oauth' });
        return { connected: false, summary: text };
    }

    /** Before the code is even exchanged: is the person still someone who may connect here? -> null | summary */
    function precheck({ row }) {
        const cp = ticketProvider(row);
        const person = getPerson(row.userId, row.orgId) || {};
        if (person.ok) return null;
        return `${cp?.label || 'The connection'} did not connect: the link was made for someone who can no longer connect here. Nothing was saved.`;
    }

    async function complete({ row, provider, client, tokens, req = null }) {
        const cp = ticketProvider(row);
        if (!cp) return fail({ row, provider, summary: 'Quox does not know this connection. Nothing was saved.', stage: 'provider' });
        const say = (plain) => `${cp.label} did not connect: ${plain}`;

        const person = getPerson(row.userId, row.orgId) || {};
        if (!person.ok) return fail({ row, provider, summary: say('the link was made for someone who can no longer connect here. Nothing was saved.'), stage: 'person' });

        const refreshToken = typeof tokens?.refresh_token === 'string' && tokens.refresh_token ? tokens.refresh_token : null;
        const accessToken = typeof tokens?.access_token === 'string' && tokens.access_token ? tokens.access_token : null;
        if (!refreshToken || !accessToken) return fail({ row, provider, summary: say('Google did not give Quox lasting access. Nothing was saved. Ask Quox for a new link and allow access.'), stage: 'grant' });
        const who = identityFromIdToken(tokens.id_token, { clientId: client.clientId });
        if (!who) return fail({ row, provider, summary: say('Google did not say which account this is. Nothing was saved.'), stage: 'identity' });
        const hidden = { refresh_token: refreshToken, access_token: accessToken };

        // 3) LIVE test before anything is stored (V8)
        const tester = testers[cp.id];
        let facts;
        try {
            facts = typeof tester === 'function'
                ? await tester({ username: who.email, access_token: accessToken }, { orgId: row.orgId })
                : { ok: false, reason: 'Quox has no test for this connection.' };
        } catch {
            facts = { ok: false, reason: 'Quox could not run the test just now.' };
        }
        if (!facts || !facts.ok) return fail({ row, provider, summary: say(`${scrubSecrets(facts?.reason || 'the test did not pass.', hidden)} Nothing was saved.`), stage: 'live_test' });
        audit('connect_ticket.tested', metaFor(row, cp));

        // 4) the person's own credential
        const family = provider.family;
        const fields = family === 'mail'
            ? {
                username: who.email,
                from: who.email,
                oauth_provider: provider.app,
                oauth_refresh_token: refreshToken,
                oauth_scope: typeof tokens.scope === 'string' ? tokens.scope : null,
                imap_host: provider.imap.host,
                imap_port: String(provider.imap.port),
                smtp_host: provider.smtp.host,
                smtp_port: String(provider.smtp.port),
                smtp_secure: provider.smtp.secure,
            }
            : {
                oauth_provider: provider.app,
                oauth_refresh_token: refreshToken,
                oauth_scope: typeof tokens.scope === 'string' ? tokens.scope : null,
                account: who.email,
            };
        let created;
        try {
            created = await vault.create({
                orgId: row.orgId, userId: row.userId, integrationType: cp.integrationType,
                label: `${cp.label} (${who.email})`, fields, visibility: 'personal',
                ticketId: row.connectTicketId, provider: cp.id, req,
            });
        } catch {
            created = { ok: false, message: 'The vault could not save it.' };
        }
        if (!created?.ok || !created.credential?.id) return fail({ row, provider, summary: say(`${created?.message || 'The vault could not save it.'} Nothing was saved.`), stage: 'vault_write' });
        const credentialId = created.credential.id;

        // 5) register it for the person; roll the credential back if that fails
        let reg;
        try {
            reg = family === 'mail'
                ? await registerMailAccount({ orgId: row.orgId, ownerUserId: row.userId, credentialId, emailAddress: who.email })
                : await registerCalendar({ orgId: row.orgId, ownerUserId: row.userId, credentialId, accountLabel: who.email });
        } catch {
            reg = { ok: false, reason: family === 'mail' ? 'Quox could not reach InboxQ to add the mailbox.' : 'Quox could not reach Calendar-Q to add the calendar.' };
        }
        if (!reg?.ok) {
            let removed = false;
            try { removed = await vault.remove({ credentialId, orgId: row.orgId, userId: row.userId }); } catch { removed = false; }
            if (!removed) audit('connect_ticket.rollback_failed', { ...metaFor(row, cp), credential_id: credentialId });
            return fail({ row, provider, summary: say(`${reg?.reason || 'it could not be added.'} ${removed ? 'Nothing was kept.' : 'The saved access could not be removed automatically; delete it under Settings, Vault.'}`), stage: family === 'mail' ? 'mailbox_register' : 'calendar_register' });
        }

        const summary = family === 'mail'
            ? `${cp.label} connected, ${plural(Number(facts.folders) || 0, 'folder', 'folders')}`
            : `${cp.label} connected for ${who.email}, ${plural(Number(facts.calendars) || 0, 'calendar', 'calendars')}`;
        recordConnectResult(getDb(), row.connectTicketId, { status: 'connected', summary, credentialId });
        // Which Google account was connected, on the record (FND_01M7MTH9CK94VR9AZ1PBPKGE0C): an address, never a token.
        audit('connect_ticket.connected', { ...metaFor(row, cp), credential_id: credentialId, account_email: who.email });
        return { connected: true, summary, account: who.email };
    }

    return { precheck, complete, fail };
}

export default { createConnectOauthCompleter };
