'use strict';

/**
 * VAULT-OAUTH P6: the collector's client for the auth service's OAuth token broker
 * (POST /api/internal/oauth/:provider/access-token, services/auth/routes/oauth-connect.js), for the
 * Google-connected mailboxes (google_mail) and calendars (google_calendar).
 *
 * The broker holds the refresh token and the org's OAuth app; only a short-lived access token comes
 * back. Unlike feedOauthTokenClient.js (best effort, null on anything), this one THROWS a short code
 * so the caller can tell a dead grant from an outage:
 *   reauth_required           the person must connect again (Google said invalid_grant)
 *   oauth_app_not_configured  the org's Google OAuth app was removed
 *   credential_resolve_failed missing / cross-org / broker unreachable
 *   token_refresh_failed      Google did not answer the refresh
 * Never logs the token.
 */

const { buildInternalServiceHeaders } = require('./internalServiceHeaders');

const AUTH_BASE_URL = `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`;
const PASSTHROUGH = new Set(['reauth_required', 'oauth_app_not_configured', 'token_refresh_failed']);

function coded(code) {
  return Object.assign(new Error(code), { code });
}

/** -> { accessToken, expiresAtMs, username } */
async function fetchBrokerAccessToken(provider, orgId, credentialId, { fetchImpl = fetch } = {}) {
  if (!provider || !orgId || !credentialId) throw coded('credential_resolve_failed');
  let resp;
  try {
    resp = await fetchImpl(`${AUTH_BASE_URL}/internal/oauth/${encodeURIComponent(provider)}/access-token`, {
      method: 'POST',
      headers: { ...buildInternalServiceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential_id: credentialId, org_id: orgId }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw coded('credential_resolve_failed');
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const code = data && typeof data.error === 'string' && PASSTHROUGH.has(data.error) ? data.error : (resp.status === 502 ? 'token_refresh_failed' : 'credential_resolve_failed');
    throw coded(code);
  }
  if (!data || typeof data.access_token !== 'string' || !data.access_token) throw coded('credential_resolve_failed');
  const expiresAtMs = Date.parse(data.expires_at || '') || (Date.now() + 50 * 60 * 1000);
  return { accessToken: data.access_token, expiresAtMs, username: typeof data.username === 'string' ? data.username : null };
}

module.exports = { fetchBrokerAccessToken, AUTH_BASE_URL };
