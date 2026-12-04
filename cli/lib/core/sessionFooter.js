/**
 * QUOXIDENTITY AS-6 (owner): while a person is inside an attached session (tmux `quox-NAME`), that session's status
 * bar always says how to get back, in plain words: `Ctrl-b d · back to Quoxon` (Ctrl-b L when Quoxon itself runs in
 * tmux and switched the client over). Set per session, only on the exact target `=quox-NAME`, never server wide.
 * Set at a detached start and again on every attach (sessions started before this change get it on their next attach).
 *
 * `/session exit` (a Claude Code command that ships with QUOXPERT, not with the CLI) is named next to the key only when
 * it is actually installed, in the form that works there: a user (~/.claude/commands) or project (.claude/commands)
 * copy is `/session exit`; a copy only inside a plugin is invoked `/<plugin>:session exit` (bare `/session` is
 * 'Unknown command' then), the plugin name read from its .claude-plugin/plugin.json.
 */
import { readdirSync as realReaddir, readFileSync as realReadFile, openSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Only sessions named exactly quox-NAME, NAME letters, digits, - and _ (nothing tmux reads as target syntax). */
const QUOX_SESSION = /^quox-[A-Za-z0-9_-]{1,48}$/;

/** Is this a session name the footer may ever touch (exactly quox-NAME, no tmux target syntax)? */
export const isQuoxSession = (name) => QUOX_SESSION.test(String(name || ''));

/** The key back for this client: Ctrl-b L after a switch-client (Quoxon in tmux), else Ctrl-b d. */
export const backKey = ({ inTmux = false } = {}) => (inTmux ? 'Ctrl-b L' : 'Ctrl-b d');

/** A plugin name Claude Code puts before `:session` (letters, digits, . _ -; nothing a tmux format or shell reads). */
const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const EXIT_FORM = /^\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}:)?session exit$/;

/**
 * The exit command words for exitCmd: true means the bare `/session exit` (older callers), a string is the exact form
 * from sessionExitCommand(), anything else (false, null, an unexpected string) names nothing.
 */
export function exitWords(exitCmd) {
  if (exitCmd === true) return '/session exit';
  return typeof exitCmd === 'string' && EXIT_FORM.test(exitCmd) ? exitCmd : '';
}

/** `Ctrl-b d · back to Quoxon`, or `Ctrl-b d or /session exit · back to Quoxon` (that exact form) when installed. */
export function footerText({ inTmux = false, exitCmd = false } = {}) {
  const w = exitWords(exitCmd);
  return `${backKey({ inTmux })}${w ? ` or ${w}` : ''} · back to Quoxon`;
}

/** The ONE tmux argv (after `tmux`) that sets the footer on =quox-NAME, or null for any other name. */
export function footerArgs(tmuxSession, text) {
  if (!QUOX_SESSION.test(String(tmuxSession || ''))) return null;
  const t = '=' + tmuxSession + ':'; // the colon: tmux 3.4 refuses set-option -t =NAME (no such session)
  const plain = String(text).replace(/#/g, '##'); // a status string is a tmux format: no # expansion of our words
  return [
    'set-option', '-t', t, 'status', 'on', ';',
    'set-option', '-t', t, 'status-right-length', String(Math.max(40, plain.length + 2)), ';',
    'set-option', '-t', t, 'status-right', plain,
  ];
}

/** Best effort: set the footer on tmuxSession. Never throws, never blocks a start or an attach. -> true when set. */
export function applyFooter(spawnSync, tmuxSession, { inTmux = false, exitCmd = false } = {}) {
  const args = footerArgs(tmuxSession, footerText({ inTmux, exitCmd }));
  if (!args || typeof spawnSync !== 'function') return false;
  try {
    const r = spawnSync('tmux', args, { stdio: 'ignore' });
    return !!r && !r.error && r.status === 0;
  } catch { return false; }
}

const SKIP = new Set(['node_modules', '.git']);
const MAX_DEPTH = 6;
const MAX_DIRS = 3000;
const MAX_MANIFEST = 64 * 1024;

/** Bounded read: the first max bytes of a file, or null when it is missing or longer than max. */
function realReadHead(p, max) {
  let fd;
  try {
    fd = openSync(p, 'r');
    const buf = Buffer.alloc(max + 1);
    const n = readSync(fd, buf, 0, max + 1, 0);
    return n > max ? null : buf.subarray(0, n).toString('utf8');
  } catch { return null; } finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* best effort */ } } }
}

/** The plugin name from <pluginRoot>/.claude-plugin/plugin.json (bounded read), or null when absent or unsafe. */
function pluginName(pluginRoot, readHead) {
  const raw = readHead(join(pluginRoot, '.claude-plugin', 'plugin.json'), MAX_MANIFEST);
  if (raw == null) return null;
  try {
    const name = JSON.parse(raw).name;
    return typeof name === 'string' && PLUGIN_NAME.test(name) ? name : null;
  } catch { return null; }
}

/**
 * Which `/session exit` works for Claude Code here, or null when none is installed. A session.md in the user's
 * commands folder or the project's .claude/commands -> `/session exit`. Otherwise a plugin's commands/session.md
 * under the plugins folder (a bounded breadth-first readdir: depth 6, 3000 folders, never node_modules or .git)
 * -> `/<plugin>:session exit`, the name from that plugin's .claude-plugin/plugin.json (a plugin without a readable,
 * safe name is not offered). The file must be ours (it names a quox- session), so another tool's /session never counts.
 * roots: { commands, project, plugins } (tests inject them).
 */
export function sessionExitCommand(roots = {}) {
  const r = findSessionExit(roots);
  return r && r.form ? r.form : null;
}

/**
 * Is a copy of our session.md installed at all (user, project, or any plugin, named or not)? Kept for callers that
 * only ask yes or no; what to print comes from sessionExitCommand(), which offers only a form that is known to work.
 */
export function sessionExitAvailable(roots = {}) {
  return findSessionExit(roots, { anyPlugin: true }) !== null;
}

/** -> { form } | null. anyPlugin: a plugin copy whose name cannot be read still counts (form null). */
function findSessionExit({
  commands = join(homedir(), '.claude', 'commands'),
  project = join(process.cwd(), '.claude', 'commands'),
  plugins = join(homedir(), '.claude', 'plugins'),
  readdir = realReaddir, readFile = realReadFile, readHead = realReadHead,
} = {}, { anyPlugin = false } = {}) {
  const BARE = { form: '/session exit' };
  const ours = (p) => { try { return /quox-/.test(String(readFile(p, 'utf8'))); } catch { return false; } };
  if (commands && ours(join(commands, 'session.md'))) return BARE;
  if (project && ours(join(project, 'session.md'))) return BARE;
  if (!plugins) return null;
  const queue = [[plugins, 0]];
  let seen = 0;
  while (queue.length && seen < MAX_DIRS) {
    const [dir, depth] = queue.shift();
    seen += 1;
    let entries;
    try { entries = readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (SKIP.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.name === 'commands' && ours(join(p, 'session.md'))) {
        const name = pluginName(dir, readHead);
        if (name) return { form: `/${name}:session exit` };
        if (anyPlugin) return { form: null };
      }
      if (depth + 1 < MAX_DEPTH) queue.push([p, depth + 1]);
    }
  }
  return null;
}
