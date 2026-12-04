/**
 * QUOXON restore (owner 2026-11-16, 20:23Z): the person's CORE SET, the agent and stream sessions that should
 * always be running. `quox sessions core` lists and edits it; `quox restore` pre-ticks it; Quoxon's start nudge
 * offers to set it up when it is empty. Naming rule (owner): session NAME is UPPERCASE, its slot is the same word in
 * lowercase. Stored in ~/.quox/restore/core.json (0600) for now: there is no server-side per-person preference store
 * the CLI writes to yet (a known gap), so a second machine does not see it.
 */
import os from 'node:os';
import nodeFs from 'node:fs';
import path from 'node:path';

export const CORE_PATH = () => path.join(os.homedir(), '.quox', 'restore', 'core.json');
export const CORE_NAME = /^[A-Z0-9][A-Z0-9_-]{0,47}$/;
const AGENT_ID = /^[a-z0-9_-]{1,40}$/;

/** A typed name -> the core NAME (upper case), or null when it is not a usable session name. */
export function coreName(v) {
  const n = String(v || '').trim().toUpperCase();
  return CORE_NAME.test(n) ? n : null;
}
export const slotFor = (name) => String(name).toLowerCase();

/** -> { exists, sessions: [{ name, agent, slot }] }. Bad entries are dropped. */
export function loadCore({ fs = nodeFs, path: p = CORE_PATH() } = {}) {
  let o;
  try { o = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return { exists: false, sessions: [] }; }
  const sessions = (Array.isArray(o && o.sessions) ? o.sessions : [])
    .map((e) => ({ name: coreName(e && e.name), agent: e && AGENT_ID.test(String(e.agent || '')) ? e.agent : null }))
    .filter((e) => e.name)
    .map((e) => ({ ...e, slot: slotFor(e.name) }));
  return { exists: true, sessions };
}

export function saveCore(sessions, { fs = nodeFs, path: p = CORE_PATH() } = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, sessions: sessions.map(({ name, agent }) => ({ name, agent: agent || null })) }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

/** Add or update NAME (with its agent). -> { ok, sessions, line }. */
export function addCore(sessions, rawName, agent = null) {
  const name = coreName(rawName);
  if (!name) return { ok: false, sessions, line: `"${String(rawName)}" is not a session name: letters, digits, - and _ (it is kept in UPPER CASE).` };
  if (agent && !AGENT_ID.test(agent)) return { ok: false, sessions, line: `"${agent}" is not an agent id.` };
  const rest = sessions.filter((e) => e.name !== name);
  const entry = { name, agent: agent || null, slot: slotFor(name) };
  return { ok: true, sessions: [...rest, entry].sort((a, b) => a.name.localeCompare(b.name)), line: `Core: ${name}${agent ? ` · agent ${agent}` : ''} · slot ${entry.slot}` };
}

export function removeCore(sessions, rawName) {
  const name = coreName(rawName);
  if (!name || !sessions.some((e) => e.name === name)) return { ok: false, sessions, line: `${rawName} is not in your core set.` };
  return { ok: true, sessions: sessions.filter((e) => e.name !== name), line: `Removed ${name} from your core set.` };
}

/** Suggestions from the agent roster ([{ id, name }]) not already in the set: NAME = the display name in upper case. */
export function suggestCore(sessions, roster = []) {
  const have = new Set(sessions.map((e) => e.name));
  return (roster || []).map((a) => ({ name: coreName(a && (a.name || a.id)), agent: a && AGENT_ID.test(String(a.id || '')) ? a.id : null }))
    .filter((e) => e.name && e.agent && !have.has(e.name))
    .map((e) => ({ ...e, slot: slotFor(e.name) }));
}

/** The list as lines; live = lower-case names running now. */
export function coreLines(core, { live = new Set(), roster = [] } = {}) {
  if (!core.sessions.length) {
    const s = suggestCore([], roster).slice(0, 6).map((e) => e.name);
    return [
      'Ⓠ QUOX │ core │ No core sessions set up',
      'Your core set is the sessions that should always be running; quox restore ticks them after a reboot.',
      `Add one: quox sessions core add VULCAN --agent forge${s.length ? `  ·  suggestions: ${s.join(', ')} (quox sessions core suggest)` : ''}`,
    ];
  }
  const up = core.sessions.filter((e) => live.has(e.name.toLowerCase())).length;
  return [
    `Ⓠ QUOX │ core │ ${core.sessions.length} core · ${up} running`,
    ...core.sessions.map((e) => `  ${live.has(e.name.toLowerCase()) ? '◐ running' : '○ off    '}  ${e.name.padEnd(20)} ${e.agent ? `agent ${e.agent} · ` : ''}slot ${e.slot}`),
    ...(up < core.sessions.length ? ['Bring the off ones back: quox restore'] : []),
  ];
}
