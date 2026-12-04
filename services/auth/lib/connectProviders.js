/**
 * VAULT-OAUTH: the providers a connect link may be minted for. The KIND comes from here, never
 * from the caller, so nobody can ask for an OAuth flow on a password provider or the reverse.
 * Each integrationType must exist in config/integrationTypeRegistry.js (pinned by test).
 * Phase 1 = app passwords and tokens (P2 adds Fastmail); Google OAuth (google_mail, google_calendar) joined in P6.
 */
export const CONNECT_PROVIDERS = Object.freeze({
    // Named mail providers PIN their IMAP server (VULCAN P2 review, SSRF): the submit ignores any
    // submitted imap_host / imap_port and dials only this.
    gmail: { integrationType: 'gmail', kind: 'secret_form', label: 'Gmail', imap: { host: 'imap.gmail.com', port: 993 } },
    icloud: { integrationType: 'icloud', kind: 'secret_form', label: 'iCloud Mail', imap: { host: 'imap.mail.me.com', port: 993 } },
    outlook: { integrationType: 'outlook', kind: 'secret_form', label: 'Outlook', imap: { host: 'outlook.office365.com', port: 993 } },
    fastmail: { integrationType: 'fastmail', kind: 'secret_form', label: 'Fastmail', imap: { host: 'imap.fastmail.com', port: 993 } },
    slack: { integrationType: 'slack', kind: 'secret_form', label: 'Slack' },
    github: { integrationType: 'github', kind: 'secret_form', label: 'GitHub' },
    // P6: Google consent (kind oauth). The link starts the hardened broker (POST /api/auth/connect/oauth/start);
    // the client is the org's Google OAuth app (`quox vault oauth-app set google`). Existing vault types:
    // the Gmail credential is an email_account with oauth_provider + oauth_refresh_token, no password.
    google_mail: { integrationType: 'gmail', kind: 'oauth', label: 'Gmail', oauthProvider: 'google_mail', oauthApp: 'google' },
    google_calendar: { integrationType: 'google_calendar', kind: 'oauth', label: 'Google Calendar', oauthProvider: 'google_calendar', oauthApp: 'google' },
});

export function connectProvider(id) {
    if (typeof id !== 'string') return null;
    const key = id.trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(CONNECT_PROVIDERS, key) ? { id: key, ...CONNECT_PROVIDERS[key] } : null;
}

export default { CONNECT_PROVIDERS, connectProvider };
