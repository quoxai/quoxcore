/**
 * Last conversation per (profile, cwd), so `quox chat --continue` keeps context without the user
 * copying a session id. Best-effort: a read/write failure never breaks a chat turn.
 */
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, readlinkSync } from 'node:fs';

const stateFile = () => process.env.QUOX_CHAT_STATE || join(homedir(), '.config', 'quox', 'chat-last.json');
/**
 * Who is calling: $QUOX_SESSION when set, else this terminal's tty, else nothing (a headless
 * caller with no session id falls back to profile + cwd only). Parallel terminals/sessions must
 * never share a "last conversation".
 */
export function callerScope(env = process.env) {
  if (env.QUOX_SESSION) return `session:${String(env.QUOX_SESSION).slice(0, 64)}`;
  for (const fd of [0, 1, 2]) {
    try {
      const t = readlinkSync(`/proc/self/fd/${fd}`);
      if (/^\/dev\/(pts\/\d+|tty\w*)$/.test(t)) return `tty:${t}`;
    } catch { /* not linux, or fd closed */ }
  }
  return '';
}
const keyOf = (profile, cwd) => `${profile || 'default'}|${cwd || process.cwd()}|${callerScope()}`;

function read() {
  try { return JSON.parse(readFileSync(stateFile(), 'utf8')) || {}; } catch { return {}; }
}

export function lastConversation(profile, cwd) {
  const v = read()[keyOf(profile, cwd)];
  return typeof v === 'string' && v ? v : undefined;
}

export function saveLastConversation(profile, cwd, id) {
  if (!id) return;
  try {
    const all = read();
    all[keyOf(profile, cwd)] = id;
    const f = stateFile();
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(all, null, 2));
  } catch { /* best-effort */ }
}
