/**
 * QUOXIDENTITY AS-12: `quox oculus on [names...]` / `quox oculus off`, the switch for the OCULUS watcher on THIS host
 * (docs/OCULUS_AGENT_CONTRACT.md "CLI first"). The watcher is the AS-10b tick (`quox sessions watch --oculus`, run by
 * a user timer): rules only, no model. It reads this file to know whether OCULUS is on and which sessions to watch.
 *
 * Contract rule 7: nothing outside a live chat turn runs as OCULUS without a person-held attach, so `on` needs a
 * person's login AND an active attach lease held by a person. The tick reads the switch only; it never widens it.
 * The file is host-local because the tick is (it reads this host's tmux); written tmp then rename.
 */
import os from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { RESUMABLE_NAME } from './savedConversations.js';

export const OCULUS_WATCH_PATH = join(os.homedir(), '.quox', 'oculus-watch.json');

const offState = () => ({ v: 1, on: false, names: [] });

/**
 * Why `on` is refused, or null when it may go ahead. `me` is the caller's user id (GET /api/auth/me); the CLI always
 * passes it, null when it could not be read, so an unknown caller is refused (VULCAN: the holder must be the caller).
 */
export function onRefusal(args = {}) {
  const { agent = true, lease = null } = args;
  if (agent) return 'Not done: this login is an agent, and turning OCULUS on to watch for you is a person\'s act. Use your own login.';
  if (!lease) return 'Not done: OCULUS is not attached, and its watcher only runs for a person who holds it. Attach first: quox agent attach oculus';
  if (lease.state && lease.state !== 'active') return `Not done: the OCULUS attach lease is ${lease.state}. Attach again: quox agent attach oculus`;
  if (!lease.holder_user_id) return 'Not done: the OCULUS attach lease names no person holding it, so the watcher has nobody to act for.';
  if ('me' in args) {
    if (!args.me) return 'Not done: could not tell who you are (no user id from the server), so OCULUS cannot be turned on for you.';
    if (args.me !== lease.holder_user_id) return 'Not done: OCULUS is held by someone else, and its watcher acts only for the person who holds it. Attach it yourself first: quox agent attach oculus';
  }
  return null;
}

/** Turn on (no names: every session; names: added to the list). */
export function applyOn(prev, names = [], { now = new Date(), lease = null } = {}) {
  const was = prev && prev.on === true && Array.isArray(prev.names) ? prev.names : [];
  const add = (names || []).map(String);
  const list = add.length ? [...new Set([...was, ...add])].sort() : (prev && prev.on === true ? was : []);
  return {
    v: 1,
    on: true,
    names: add.length || (prev && prev.on === true) ? list : [],
    since: prev && prev.on === true && prev.since ? prev.since : now.toISOString(),
    lease_id: lease ? lease.id || null : null,
    holder_user_id: lease ? lease.holder_user_id || null : null,
  };
}

export function applyOff(_prev, { now = new Date() } = {}) {
  return { ...offState(), off_at: now.toISOString() };
}

/** null: off (watch nothing). []: every session. Otherwise the names. */
export function watchNamesOf(state) {
  if (!state || state.on !== true) return null;
  return Array.isArray(state.names) ? state.names.map(String) : [];
}

export function readOculusWatch(path = OCULUS_WATCH_PATH) {
  try {
    const j = JSON.parse(readFileSync(path, 'utf8'));
    return j && typeof j === 'object' ? j : offState();
  } catch {
    return offState();
  }
}

export function writeOculusWatch(path = OCULUS_WATCH_PATH, state = offState()) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function watchStatusLine(state) {
  const names = watchNamesOf(state);
  if (names === null) return 'OCULUS is not watching this host. Turn it on: quox oculus on [names...]';
  const since = state.since ? ` (since ${state.since})` : '';
  return names.length ? `OCULUS is watching ${names.join(', ')} on this host${since}.` : `OCULUS is watching every session on this host${since}.`;
}

export const WATCH_USAGE = 'Usage: /oculus watch [names... | all | off]  (bare: what OCULUS watches)';

/** The words after `/oculus watch`. -> { kind: 'status' | 'off' } | { kind: 'on', names } | { kind: 'usage', message } */
export function parseWatchArgs(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { kind: 'status' };
  if (words.length === 1 && /^off$/i.test(words[0])) return { kind: 'off' };
  if (words.length === 1 && /^all$/i.test(words[0])) return { kind: 'on', names: [] };
  const bad = words.find((w) => /^(all|off)$/i.test(w) || !RESUMABLE_NAME.test(w));
  if (bad) return { kind: 'usage', message: `"${bad}" is not a session name here (letters, digits, - and _). ${WATCH_USAGE}` };
  return { kind: 'on', names: [...new Set(words)] };
}

const named = (what, fn) => async () => { try { return await fn(); } catch (e) { if (e && typeof e === 'object') e.what = what; throw e; } };

/**
 * Turn the watcher on, shared by `quox oculus on` and Quoxon's `/oculus watch`. An agent is refused before any read.
 * readAttach / readMe throw on a non-2xx (an error body is not data); the error comes back with `.what` naming the read.
 * -> { ok, line }
 */
export async function oculusOn({ names = [], agent = true, readAttach, readMe, path = OCULUS_WATCH_PATH, now = new Date() } = {}) {
  if (agent) return { ok: false, line: onRefusal({ agent: true }) };
  const attach = await named('OCULUS attach status', readAttach)();
  const lease = attach && attach.active_lease ? attach.active_lease : null;
  let me = null;
  if (lease) {
    const body = await named('Who am I', readMe)();
    me = body && body.user && body.user.id ? String(body.user.id) : null;
  }
  const refused = onRefusal({ agent: false, lease, me });
  if (refused) return { ok: false, line: refused };
  const next = applyOn(readOculusWatch(path), names, { now, lease });
  writeOculusWatch(path, next);
  return { ok: true, line: watchStatusLine(next) };
}

/** Turn it off: always allowed. -> { ok, line } */
export function oculusOff({ path = OCULUS_WATCH_PATH, now = new Date() } = {}) {
  const next = applyOff(readOculusWatch(path), { now });
  writeOculusWatch(path, next);
  return { ok: true, line: watchStatusLine(next) };
}
