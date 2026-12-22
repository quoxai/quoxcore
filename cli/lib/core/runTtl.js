/**
 * runTtl (CLI-QUOXON-13): the shared core behind `quox approvals run-ttl` (show) and
 * `quox approvals run-ttl set <minutes>`. It reads and sets the org setting run_request_ttl_min: how long a run
 * request sent to a slot no person holds (an org owner decides it) stays open. Unset keeps the built-in 15 minutes;
 * run requests to a slot a person holds keep their fixed 10 minutes.
 *
 * The server route is human-org-admin only; agent identities and service keys are refused there, and every change
 * is audited (AEE). Bad minutes are refused here before any call, and again by the server.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxUserError } from './errors.js';

export const RUN_TTL_MIN = 5;
export const RUN_TTL_MAX = 240;

/** <minutes>: a whole number 5-240, or throws a QuoxUserError naming the bounds. */
export function parseMinutes(text) {
  const s = String(text ?? '').trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isInteger(n) || n < RUN_TTL_MIN || n > RUN_TTL_MAX) {
    throw new QuoxUserError(`minutes must be a whole number between ${RUN_TTL_MIN} and ${RUN_TTL_MAX} (got "${text ?? ''}"). Usage: quox approvals run-ttl set <minutes>`, { code: 'bad_minutes' });
  }
  return n;
}

/** Human-readable lines from a { setting } response. */
export function runTtlLines(data) {
  const s = (data && data.setting) || {};
  const set = Number.isInteger(s.run_request_ttl_min);
  return [
    `owner-routed run requests expire after: ${s.owner_routed_min} min (${set ? 'org setting' : 'default'})`,
    `run requests to a slot a person holds: ${s.holder_routed_min} min (fixed)`,
    `allowed range: ${s.min ?? RUN_TTL_MIN}-${s.max ?? RUN_TTL_MAX} min`,
  ];
}

/** Plain-words refusal for a 401/403 from the server. */
function refusal(e) {
  if (e && (e.status === 403 || e.status === 401)) {
    return new QuoxUserError('Only a signed-in human org admin can change or read the run request expiry. Agent identities and service keys are refused.', { code: 'admin_only', status: e.status });
  }
  return e;
}

export async function getRunTtl(client) {
  const ep = resolveEndpoint('v1.approvals.run-ttl.get');
  try { return await client.get(ep.path, { service: ep.service, retries: 0 }); } catch (e) { throw refusal(e); }
}

export async function setRunTtl(client, minutes) {
  const ep = resolveEndpoint('v1.approvals.run-ttl.put');
  try { return await client.put(ep.path, { service: ep.service, body: { run_request_ttl_min: minutes }, retries: 0 }); } catch (e) { throw refusal(e); }
}

/** Run an action end to end -> { data, changed }. show reads; set writes. */
export async function runRunTtl(client, { action = 'show', minutes } = {}) {
  if (action === 'show' || action === 'status') return { data: await getRunTtl(client), changed: false };
  if (action !== 'set') throw new QuoxUserError(`Unknown action "${action}": use show or set <minutes>.`, { code: 'bad_args' });
  const n = parseMinutes(minutes);
  return { data: await setRunTtl(client, n), changed: true };
}
