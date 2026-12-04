/**
 * QUOXON chatgen-doctor / chatgen-config-profile-list: when a PERSON runs `quox doctor` or `quox config profile list`
 * on their own login, the CLI shares a small allowlisted snapshot with their own server store, so a conversation can
 * answer "is my quox setup healthy?" or "which CLI profiles do I have?" from it (with its age) without ever running
 * doctor or touching CLI config (both stay never for chat). Collector route: services/collector/routes/cliSnapshots.js,
 * which enforces the same allowlist again and refuses agent, attach and service credentials.
 *
 * Shared fields, and nothing else:
 *   doctor   : the base CLI version, and per check its name, status (pass/warn/fail/skip) and a reason code.
 *   profiles : per profile its name, org name and whether it is signed in.
 * Never raw output, details, ports, latencies, paths, hostnames, URLs, env, tokens, emails or ids.
 * Best-effort: a failure here never changes what the command prints or its exit code.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { BASE_VERSION } from './version.js';

/** A fixed reason code for one doctor check, from its status and kind. Never its raw detail text. */
export function doctorReasonCode(check) {
  const status = check && check.status;
  const name = String((check && check.name) || '');
  const detail = String((check && check.detail) || '');
  if (status === 'pass') return 'ok';
  if (status === 'skip') return 'not_set_up';
  if (status === 'error') return 'check_error';
  if (name === 'Auth token') return /expired/i.test(detail) ? 'token_expired' : 'not_signed_in';
  if (name === 'CLI version') return 'cli_stale';
  if (/^Qlarity/.test(name)) return 'not_enforced';
  if (status === 'warn') return /configured URL/i.test(detail) ? 'wrong_url' : 'http_error';
  if (status === 'fail') return 'unreachable';
  return 'unknown';
}

const SHARED_STATUS = { pass: 'pass', warn: 'warn', fail: 'fail', skip: 'skip', error: 'fail' };

/** The doctor snapshot body: { cli_version, checks: [{ name, status, reason_code }] }. */
export function buildDoctorSnapshot(checks, cliVersion = BASE_VERSION) {
  return {
    cli_version: cliVersion,
    checks: (Array.isArray(checks) ? checks : []).map((c) => ({
      name: String(c.name || ''),
      status: SHARED_STATUS[c.status] || 'fail',
      reason_code: doctorReasonCode(c),
    })),
  };
}

const normUrl = (u) => (typeof u === 'string' && u.trim() ? u.trim().replace(/\/+$/, '').toLowerCase() : null);

/**
 * The profiles snapshot body: { profiles: [{ name, org_name, signed_in }] }. VULCAN 2026-11-16: ONLY the profiles
 * whose server URL equals the active profile's, so names for other servers never reach this one. No active URL:
 * nothing is shared.
 */
export function buildProfilesSnapshot(config) {
  const all = config?._data?.profiles || {};
  const active = normUrl(typeof config.getActiveProfile === 'function' ? config.getActiveProfile()?.url : null);
  return {
    profiles: (config.listProfiles() || [])
      .filter((p) => active && normUrl(p.url) === active)
      .map((p) => ({
        name: p.name,
        org_name: all[p.name]?.auth?.org_name || null,
        signed_in: !!p.loggedIn,
      })),
  };
}

/** The help line both sharing commands carry (VULCAN 2026-11-16). */
export const SHARE_HELP = 'Also shares a summary with your Quox so chat can answer questions about it (allowlisted names and statuses only; never tokens, URLs, emails or raw output). --no-share skips it.';

/**
 * POST the snapshot to the person's own store. Only when signed in with a person's login (a resident automation
 * profile is skipped; the server also refuses any agent, attach or service credential). -> true when stored.
 */
export async function shareSnapshot({ client, config, kind, body }) {
  try {
    if (!client || typeof client.post !== 'function' || !config) return false;
    const auth = typeof config.getAuth === 'function' ? config.getAuth() : null;
    if (!auth || !auth.access_token || auth.kind === 'resident') return false;
    const ep = resolveEndpoint('cliSnapshots.create', { kind });
    await client.post(ep.path, { service: ep.service, body, timeout: 3000, retries: 0 });
    return true;
  } catch {
    return false;
  }
}
