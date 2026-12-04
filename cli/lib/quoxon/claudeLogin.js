/**
 * QUOXON terminal login for the server's own Claude sign-in (owner 2026-11-13: "a terminal method to quick connect
 * it and login on quoxon/terminal ... the command / location is not intuitive").
 *
 * One module for both surfaces, so `quox provider login|status|logout claude` and /claude login|status|logout in
 * quoxon say the same thing over the same calls (api.claudeStatus / claudeLoginStart / claudeLoginCode /
 * claudeLoginCancel / claudeLogout, which hit the collector's /api/v1/providers/claude/* routes). The server runs
 * `claude auth login` in its own runtime (the same sign-in as the dashboard's Settings Terminal) and hands back the
 * URL; the person signs in in their own browser and pastes the code. Pure text builders; no I/O here.
 */

import { subOf } from './slash/subcommands.js';

export const CLAUDE_LOGIN_CLI = 'quox provider login claude';
export const CLAUDE_LOGIN_SLASH = '/claude login';
export const CLAUDE_SUBS = ['login', 'status', 'logout', 'cancel'];

/** The offer added beside "Switch to <model>?" when Claude is the limited one. */
export const CLAUDE_SWITCH_EXTRA = `or ${CLAUDE_LOGIN_SLASH}`; // short: the ask line must not wrap past its y/N

const hours = (m) => (m >= 120 ? `${Math.round(m / 60)}h` : `${m}m`);

// COLLECTOR-RES-P7 (2026-11-27 incident, box overloaded): a call the server did not answer in time is a busy
// server, not a signed-out one. The seconds come from the client's own timeout message, so the line names the real
// wait (12 s on these calls).
const TIMEOUT_RE = /^Request timed out after (\d+)ms/;
/** Seconds the call waited when `r` is a client timeout, else null. */
export function timeoutSecs(r) {
  const m = TIMEOUT_RE.exec(String(r?.error || r?.message || ''));
  return m ? Math.round(Number(m[1]) / 1000) : null;
}
const SLOW_NEXT = 'Nothing changed. Try again in a minute; quox collector status shows why it is slow.';
export const statusTimeoutLine = (secs) => `? Claude: the server did not answer in ${secs} s (it is busy, not signed out). ${SLOW_NEXT}`;
export const loginTimeoutLine = (secs) => `Not done: the server did not answer in ${secs} s, so the sign-in was not started. ${SLOW_NEXT}`;
/** Shown once when the server answered a start as pending (202): the poll follows it. */
export const CLAUDE_PENDING_LINE = '◐ Starting the sign-in on the server (it is busy)…';
/** The polls ran out before the server printed the link. Each surface names its own verbs: quoxon has /claude cancel;
 *  the CLI has no cancel verb, and starting again replaces the waiting sign-in. */
export function stillStartingLine({ cmd = CLAUDE_LOGIN_CLI } = {}) {
  if (cmd === CLAUDE_LOGIN_SLASH) return 'The sign-in is still starting on the server. /claude status in a minute shows it; /claude cancel stops it.';
  return `The sign-in is still starting on the server. quox provider status claude in a minute shows it; ${cmd} again replaces it.`;
}
export const CLAUDE_STILL_STARTING_LINE = stillStartingLine({ cmd: CLAUDE_LOGIN_SLASH });
const asOf = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? null : `${d.toISOString().slice(11, 16)} UTC`; };

/** A refused or failed call -> one plain line naming what to do. `cmd` is how this surface spells the command. */
export function refusalText(r, { cmd = CLAUDE_LOGIN_CLI, verb = 'sign this server in to Claude', start = false } = {}) {
  const secs = start ? timeoutSecs(r) : null;
  if (secs != null) return loginTimeoutLine(secs);
  if (r?.status === 403) {
    const why = String(r.error || `only a person who is an instance admin can ${verb}`).replace(/[.\s]+$/, '');
    return `Not done: ${why}.${/agent/i.test(why) ? '' : ' Agents cannot do this.'} A person who is an instance admin runs ${cmd}.`;
  }
  if (r?.status === 503) return `Not done: ${r.error || 'the server could not confirm you are an instance admin right now'}. Try again in a moment.`;
  if (r?.missing || r?.status === 404 || r?.status === 405) return `This Quox server is too old for terminal Claude sign-in. Update it (quox server update), or sign in from the dashboard: Settings > Core Integrations > Claude Subscription > Open Terminal.`;
  return `Not done: ${r?.error || r?.message || 'the server did not answer'}.`;
}

// A status the server answered from its last good read because the fresh one failed or timed out.
const staleNote = (st) => (st?.stale && asOf(st.as_of) ? ` (as of ${asOf(st.as_of)}, the server is slow)` : '');

/** /claude status and quox provider status claude -> [[text, tone]]. */
export function statusLines(st, { cmd = CLAUDE_LOGIN_CLI } = {}) {
  if (!st?.ok && st?.status) return [[refusalText(st, { cmd, verb: 'see this server\'s Claude sign-in' }), 'warn']];
  const secs = st?.ok === false ? timeoutSecs(st) : null;
  if (secs != null) return [[statusTimeoutLine(secs), 'warn']];
  if (st?.installed === false) return [['✖ Claude Code is not installed on this server, so there is nothing to sign in to. Install it: quox provider install claude-code', 'warn']];
  const out = [];
  if (st?.logged_in) {
    const who = st.email ? ` as ${st.email}` : '';
    const plan = st.subscription ? ` (${st.subscription} plan)` : '';
    const exp = Number.isFinite(st.expires_in_minutes) ? `, token renews in ${hours(st.expires_in_minutes)}` : '';
    out.push([`✔ Claude: this server is signed in${who}${plan}${exp}${staleNote(st)}`, 'ok']);
  } else if (st?.ok === false) {
    out.push([`? Claude: the server could not read its sign-in (${st.error || 'no answer'}).`, 'warn']);
  } else {
    out.push([`✖ Claude: this server is not signed in${st?.credential_reason === 'expired' ? ' (the sign-in expired)' : ''}. Sign in: ${cmd}${staleNote(st)}`, 'warn']);
  }
  if (st?.limited) {
    const line = st.limited_line || (st.limited_until ? `claude limited until ${st.limited_until}` : 'claude limited');
    out.push([`⚠ ${line}: chat on it fails until then. To use another Claude account now: ${cmd}`, 'warn']);
  }
  if (st?.login_in_progress) out.push(['◐ A sign-in is waiting for its code. Starting again replaces it.', 'dim']);
  return out;
}

/** After the server started the sign-in -> [[text, tone]]: the URL on its own line, then what to do. */
export function startLines(r, { paste = 'Paste the code it shows here.' } = {}) {
  return [
    ['Open this link in your browser and sign in to the Claude account this server should use:', 'accent'],
    [r.url, null],
    [`${paste} The sign-in waits 10 minutes.`, 'dim'],
  ];
}

/**
 * Follow a start the server answered 202 pending: poll every intervalMs for up to maxMs until the link is ready.
 * Shared by /claude login and quox provider login claude; the caller prints CLAUDE_PENDING_LINE once before this.
 * -> { ok: true, login_id, url, needs_code, expires_at } (ready for startLines)
 *  | { ok: false, exhausted: true, login_id } (CLAUDE_STILL_STARTING_LINE)
 *  | { ok: false, failed: true, line } (the server said it failed, or refused the poll)
 *  | { ok: false, stopped: true } (stop() said the caller no longer wants it).
 * A poll that timed out is not a failure: the next one asks again.
 */
export async function followPendingStart(api, started, { sleep, intervalMs = 2000, maxMs = 60000, cmd = CLAUDE_LOGIN_CLI, stop = () => false } = {}) {
  const id = started?.login_id;
  const nap = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let waited = 0; waited < maxMs; waited += intervalMs) {
    await nap(intervalMs);
    if (stop()) return { ok: false, stopped: true, login_id: id }; // cancelled, or the window closed
    const p = await api.claudeLoginPoll(id);
    if (p?.state === 'url' && p.url) return { ok: true, login_id: id, url: p.url, needs_code: p.needs_code !== false, expires_at: p.expires_at || null };
    if (p?.state === 'failed') return { ok: false, failed: true, line: `✖ The sign-in did not start on the server${p.message ? `: ${String(p.message).replace(/[.\s]+$/, '')}` : ''}. Start again: ${cmd}` };
    if (p?.status === 404) return { ok: false, failed: true, line: `That sign-in is not running any more. Start again: ${cmd}` };
    if (p?.status === 403 || p?.status === 503) return { ok: false, failed: true, line: refusalText(p, { cmd }) };
  }
  return { ok: false, exhausted: true, login_id: id };
}

/** After the code went in -> [[text, tone]]. */
export function finishLines(r, { cmd = CLAUDE_LOGIN_CLI } = {}) {
  if (!r?.ok) {
    if (r?.status === 404) return [[`That sign-in is not running any more (it waits 10 minutes). Start again: ${cmd}`, 'warn']];
    if (r?.status === 403 || r?.status === 503) return [[refusalText(r, { cmd }), 'warn']];
    return [[`✖ Claude did not accept that code${r?.error ? ` (${r.error})` : ''}. Start again: ${cmd}`, 'warn']];
  }
  const who = r.email ? ` as ${r.email}` : '';
  const plan = r.subscription ? ` (${r.subscription} plan)` : '';
  return [[`✔ This server is signed in to Claude${who}${plan}. Chat on the Claude subscription uses it from the next turn.`, 'ok']];
}

const LIMIT_RE = /claude limited until|claude limited\b|hit (?:its|your) (?:weekly|5-hour|session|usage) limit/i;
const SIGNED_OUT_RE = /not logged in|please run \/login|claude (?:cli )?(?:oauth )?(?:token )?(?:has )?expired|authenticate claude|re-authenticate claude|claude is not signed in/i;

/**
 * A chat failure that a Claude sign-in fixes -> the one hint line naming the command, else null.
 * Only for Claude: an OpenAI limit is not fixed by signing in to Claude.
 */
export function claudeHintFor(ev, { cmd = CLAUDE_LOGIN_SLASH } = {}) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.type !== 'error' && ev.type !== 'turn.finished') return null;
  const s = [ev.error, ev.message, ev.detail].filter((x) => typeof x === 'string').join(' ');
  if (!s) return null;
  const p = String(ev.provider || '').toLowerCase();
  if (p && p !== 'anthropic' && p !== 'claude' && p !== 'claude-cli') return null;
  if (LIMIT_RE.test(s)) return `Claude is limited on this server. To use another Claude account now: ${cmd} (or wait for the reset).`;
  if (SIGNED_OUT_RE.test(s)) return `Claude is not signed in on this server. Sign it in from here: ${cmd}`;
  return null;
}

/** The status-area line under a "claude limited until ..." banner (shown when no switch offer takes that row). */
export function limitedHintLine(entries, { cmd = CLAUDE_LOGIN_SLASH } = {}) {
  const hit = (Array.isArray(entries) ? entries : []).some((e) => String(e?.provider || '').toLowerCase() === 'anthropic');
  return hit ? `  another Claude account: ${cmd}` : null;
}

/** `/claude <arg>` -> { kind: 'login'|'status'|'logout'|'cancel' } ; bare /claude is status; anything else is usage. */
export function parseClaudeArg(arg) {
  const w = String(arg ?? '').trim().toLowerCase().split(/\s+/)[0] || '';
  if (!w) return { kind: 'status' };
  const sub = subOf('claude', w);
  return sub ? { kind: sub } : { kind: 'usage' };
}

export const CLAUDE_USAGE = 'Usage: /claude login | status | logout | cancel  (the same as quox provider login|status|logout claude)';
