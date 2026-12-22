/**
 * callMe: the shared core behind `quox approvals call-me` and the TUI
 * /callmeforapprovals. It reads and flips the ApprovalsQ call-me policy (the
 * switch for the watcher that phones a human when a high-risk approval sits
 * unanswered). The server route is human-org-admin only; agent identities and
 * service keys are refused there, and every write is audited (AEE).
 *
 * It NEVER approves or denies anything. on/off flip `enabled` only (plus the
 * optional --after / --quiet / --questions / --now knobs); `set` changes only the knobs
 * given. Every other stored field is preserved.
 */

import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxUserError } from './errors.js';

const HHMM = /^(\d{1,2}):(\d{2})$/;
const ok = (s) => { const m = HHMM.exec(s); return Boolean(m && Number(m[1]) <= 23 && Number(m[2]) <= 59); };

/** "22:00-08:00" -> { start, end }, or throws a QuoxUserError naming the fix. */
export function parseQuiet(text) {
  const m = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(String(text || '').trim());
  if (!m || !ok(m[1]) || !ok(m[2])) {
    throw new QuoxUserError(`--quiet must look like 22:00-08:00 (got "${text}")`, { code: 'bad_quiet_hours' });
  }
  return { start: m[1], end: m[2] };
}

/** --after <minutes>: integer 1-1440, or throws. */
export function parseAfter(text) {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 1440) {
    throw new QuoxUserError(`--after must be whole minutes between 1 and 1440 (got "${text}")`, { code: 'bad_after' });
  }
  return n;
}

/**
 * Build the PUT body for an action (on|off|set) plus options { after, quiet, questions }.
 * questions (QUOX-VOICE-OUTBOUND P6): true/false rings (or not) about `quox ask --call` cards from sessions;
 * undefined leaves the stored value alone. `set` changes only the knobs given, never on/off.
 */
export function buildChange(action, { after, quiet, questions, now } = {}) {
  if (action !== 'on' && action !== 'off' && action !== 'set') {
    throw new QuoxUserError(`Unknown action "${action}". Use status, on or off (or set to change a setting only).`, { code: 'bad_action' });
  }
  const body = action === 'set' ? {} : { enabled: action === 'on' };
  if (after !== undefined && after !== null && after !== '') body.age_threshold_minutes = parseAfter(after);
  if (quiet) body.quiet_hours = parseQuiet(quiet);
  if (typeof questions === 'boolean') body.questions = questions;
  if (typeof now === 'boolean') body.ring_now = now;
  if (action === 'set' && Object.keys(body).length === 0) {
    throw new QuoxUserError('set has nothing to change: add --now, --no-now, --questions, --no-questions, --after or --quiet.', { code: 'bad_args' });
  }
  return body;
}

/** One honest line about the watcher. Unknown is said as unknown, never guessed as alive. */
export function watcherLine(w) {
  if (!w || typeof w !== 'object') return 'watcher: unknown (the server did not report it)';
  if (w.running === false) {
    return w.reason === 'env_flag_off'
      ? 'watcher: NOT RUNNING (QUOX_APPROVALSQ_WATCHER is off on the collector, so no call will be placed)'
      : 'watcher: NOT RUNNING (it did not start, so no call will be placed)';
  }
  if (w.running === true) {
    if (!w.last_tick_at) return 'watcher: started, no check completed yet';
    const tail = w.stale ? ' STALE, it has stopped checking' : (w.last_tick_ok === false ? ' (last check had errors)' : '');
    return `watcher: alive, last check ${w.last_tick_at}${tail}`;
  }
  return 'watcher: unknown (the server did not report it)';
}

/** Human-readable status lines from a { policy, watcher } response. */
export function statusLines(data) {
  const p = (data && data.policy) || {};
  const q = p.quiet_hours || {};
  const lines = [
    `call me for approvals: ${p.enabled ? 'ON' : 'OFF'}`,
    p.ring_now === true ? 'rings: at once (next check, about a minute)' : `rings after: ${p.age_threshold_minutes} min unanswered`,
    `quiet hours: ${q.start}-${q.end} ${q.timezone || ''}`.trimEnd(),
    `min tier: ${p.min_tier}`,
    `cards from sessions: ${p.questions === true ? 'on' : 'off'}`,
    watcherLine(data && data.watcher),
  ];
  if (p.enabled && p.destination_configured === false) lines.push('calls go to: the owner mobile (QuoxVoice default; no destination number set on this policy)');
  return lines;
}

/** Plain-words refusal for a 401/403 from the server. */
function refusal(e) {
  if (e && e.status === 402) {
    return new QuoxUserError('QuoxVoice is not licensed for this org, so call-me for approvals is unavailable.', { code: 'license_required', status: 402 });
  }
  if (e && (e.status === 403 || e.status === 401)) {
    return new QuoxUserError('Only a signed-in human org admin can change or read the call-me policy. Agent identities and service keys are refused.', { code: 'admin_only', status: e.status });
  }
  return e;
}

export async function getCallMe(client) {
  const ep = resolveEndpoint('v1.approvals.call-me.get');
  try { return await client.get(ep.path, { service: ep.service, retries: 0 }); } catch (e) { throw refusal(e); }
}

export async function setCallMe(client, change) {
  const ep = resolveEndpoint('v1.approvals.call-me.put');
  try { return await client.put(ep.path, { service: ep.service, body: change, retries: 0 }); } catch (e) { throw refusal(e); }
}

/** Parse TUI args: "[on|off|status] [--after N] [--quiet HH:MM-HH:MM]" -> { action, after, quiet }. */
export function parseSlashArgs(text) {
  const toks = String(text || '').trim().split(/\s+/).filter(Boolean);
  const out = { action: 'status' };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === 'on' || t === 'off' || t === 'status' || t === 'set') out.action = t;
    else if (t === '--questions') out.questions = true;
    else if (t === '--no-questions') out.questions = false;
    else if (t === '--now') out.now = true;
    else if (t === '--no-now') out.now = false;
    else if (t === '--after') out.after = toks[++i];
    else if (t === '--quiet') out.quiet = toks[++i];
    else throw new QuoxUserError(`Unknown argument "${t}". Usage: /callmeforapprovals [on|off|set|status] [--after <minutes>] [--quiet HH:MM-HH:MM] [--now|--no-now] [--questions|--no-questions]`, { code: 'bad_args' });
  }
  return out;
}

/** Run an action end to end -> { data, changed }. status reads; on/off write. */
export async function runCallMe(client, { action = 'status', after, quiet, questions, now } = {}) {
  if (action === 'status') return { data: await getCallMe(client), changed: false };
  const body = buildChange(action, { after, quiet, questions, now });
  return { data: await setCallMe(client, body), changed: true };
}
