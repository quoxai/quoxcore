'use strict';

/**
 * InboxQ credential resolver.
 *
 * Resolves an `email_account` vault credential to its plaintext IMAP/SMTP
 * fields, JUST IN TIME, via the SAME auth internal decrypt endpoint every
 * other credentialed collector tool uses (email_read/email_send/browser_login).
 * The lease/approval gate on the auth side (VAULT-P5.G) decides whether the
 * decrypt is allowed for this org (+ optional agent). The plaintext is used
 * only to open the IMAP connection and is NEVER logged, returned to a client,
 * or written to the InboxQ store.
 */

const { buildInternalServiceHeaders } = require('../internalServiceHeaders');

const AUTH_BASE_URL = `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`;

/**
 * @param {string} orgId
 * @param {string} credentialId
 * @param {object} [opts] { agentId, fetchImpl }
 * @returns {Promise<{imap_host,imap_port,username,password,smtp_host,smtp_port,smtp_secure,from}>}
 * @throws Error('credential_resolve_failed' | 'lease_required' | 'credential_incomplete')
 */
async function resolveEmailCredential(orgId, credentialId, { agentId = null, fetchImpl = fetch } = {}) {
  if (!orgId || !credentialId) throw new Error('credential_resolve_failed');

  // AQ-9H LADON-P1B: a "fixture:<seed>[:<run>]" id is never sent to the vault. It resolves only through
  // the fixture gate (instance setting FIXTURE_PROVIDERS on AND a scratch-marked org) and throws
  // fixture_provider_refused otherwise; there is no fallback.
  if (String(credentialId).startsWith('fixture:')) return resolveFixtureCredential(orgId, credentialId);

  const url = `${AUTH_BASE_URL}/setup/internal/credential-decrypt/${encodeURIComponent(credentialId)}`
    + `?org_id=${encodeURIComponent(orgId)}${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ''}`;

  let resp;
  try {
    resp = await fetchImpl(url, {
      headers: buildInternalServiceHeaders(),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error('credential_resolve_failed');
  }

  if (resp.status === 403) {
    const data = await resp.json().catch(() => ({}));
    throw new Error(data?.reason || 'lease_required');
  }
  if (!resp.ok) throw new Error('credential_resolve_failed');

  const data = await resp.json().catch(() => ({}));
  const c = data?.credentials || data?.credential || null;
  if (!c) throw new Error('credential_resolve_failed');

  // VAULT-OAUTH P6: a mailbox connected by Google consent has no password. Its refresh token stays in
  // auth; the broker hands back a short-lived access token, carried as an opaque XOAUTH2 pass.
  if (c.oauth_provider === 'google') {
    const { fetchBrokerAccessToken } = require('../oauthBrokerClient');
    const { makeXoauth2Pass } = require('./xoauth2');
    let token;
    try {
      token = await fetchBrokerAccessToken('google_mail', orgId, credentialId, { fetchImpl });
    } catch (e) {
      throw new Error((e && e.code) || 'credential_resolve_failed');
    }
    return {
      auth: 'xoauth2',
      imap_host: c.imap_host || 'imap.gmail.com',
      imap_port: c.imap_port || 993,
      username: c.username || token.username || null,
      password: makeXoauth2Pass(token.accessToken),
      smtp_host: c.smtp_host || null,
      smtp_port: c.smtp_port || 465,
      smtp_secure: c.smtp_secure !== false,
      from: c.from || c.username || null,
    };
  }

  const out = {
    imap_host: c.imap_host || null,
    imap_port: c.imap_port || 993,
    username: c.username || null,
    password: c.password || null,
    smtp_host: c.smtp_host || null,
    smtp_port: c.smtp_port || 465,
    smtp_secure: c.smtp_secure !== false,
    from: c.from || c.username || null,
  };
  return out;
}

/**
 * AQ-9H LADON-P1B: resolve a fixture credential id. Gate first (throws fixture_provider_refused), then
 * the seed (throws seed_not_found / seed_not_ready / invalid_run), then a capability object stands in for
 * the password: lib/inboxq/providers/index.js routes a call to the fixture provider only for a capability
 * minted here, so no stored credential string can ever reach fixture mail.
 */
function resolveFixtureCredential(orgId, credentialId) {
  const { assertFixtureProviderAllowed } = require('../fixtureProviderGate');
  const fixture = require('./providers/fixture');
  const { loadSeed, DEFAULT_RUN } = require('../fixtureSeeds');
  assertFixtureProviderAllowed(orgId, { surface: 'inboxq' });
  const parsed = fixture.parseFixtureCredentialId(credentialId);
  if (!parsed || parsed.invalid) throw Object.assign(new Error('credential_resolve_failed'), { code: 'credential_resolve_failed' });
  const run = parsed.run || DEFAULT_RUN;
  const seed = loadSeed(parsed.seed, { run });
  const address = seed.account.address;
  return {
    provider: 'fixture',
    seed: parsed.seed,
    run,
    imap_host: fixture.FIXTURE_HOST,
    imap_port: 993,
    username: address,
    password: fixture.mintCapability({ orgId, seed: parsed.seed, run }),
    smtp_host: null,
    smtp_port: 465,
    smtp_secure: true,
    from: address,
  };
}

module.exports = { resolveEmailCredential, resolveFixtureCredential, AUTH_BASE_URL };
