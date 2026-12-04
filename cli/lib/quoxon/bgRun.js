/**
 * QUOXON RUN-REQUEST, background runs (owner 2026-11-11: "did u fix the commands running in background instead of
 * taking over the terminal? ... y(background)/n/r to run interactive in foreground"). y on a run request no longer hands
 * the terminal over: the command runs detached (its own session, so no controlling terminal), stdin closed, so no
 * prompt can ever hang it. ssh and git fail fast instead of prompting (SSH_ASKPASS_REQUIRE=never, GIT_TERMINAL_PROMPT=0:
 * env only, the command is never rewritten). stdout and stderr go to a private per-run log under ~/.quox/runs (0700 dir,
 * 0600 file); the run can be killed (its whole process group); a run that wanted a password or a terminal says so.
 */
import { spawn as cpSpawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { cleanRunOutput } from './slotRun.js';
import { redactSecrets } from './secretShape.js';
import { isWebPty, SHELL_REFUSED } from './webPty.js';

export const runsDir = (home = homedir()) => join(home, '.quox', 'runs');

/** The env a background run gets: the caller's, plus "never prompt" for ssh and git. */
export function bgRunEnv(env = process.env) {
  return { ...env, SSH_ASKPASS_REQUIRE: 'never', GIT_TERMINAL_PROMPT: '0' };
}

// What a command prints when it wanted a person at a terminal (and, with no terminal, gave up).
const NEEDS = [
  /a terminal is required to read the password/i, /\bno tty present\b/i, /sudo: a password is required/i,
  /Permission denied \([^)]*(password|keyboard-interactive)[^)]*\)/i, /Host key verification failed/i,
  /could not read (Username|Password) for/i, /terminal prompts disabled/i, /the input device is not a TTY/i,
  /cannot open \/dev\/tty/i, /\/dev\/tty: No such device or address/i, /stdin is not a (tty|terminal)/i,
  /read_passphrase: can't open \/dev\/tty/i, /Inappropriate ioctl for device/i,
  // RUN-TTY: quox's own prompts with no terminal (core/confirm.js confirmInteractive, exit 2; confirmDestructive).
  /No terminal to answer y\/N here/, /this needs confirmation; re-run with --force \(or -y\) in a non-interactive shell/,
];
/** The line that shows the run needed interaction, or null. */
export function needsInteraction(text) {
  for (const line of String(text ?? '').split('\n')) if (NEEDS.some((re) => re.test(line))) return line.trim().slice(0, 200);
  return null;
}

/** 45s, 2m, 1h 3m. */
export function elapsedText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const strip = (t) => String(t ?? '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[@-_]/g, '');
/** A run's log for /runs <id>: escapes stripped, secrets redacted, the last maxLines lines. -> { lines, cut } | { error }. */
export function readRunLog(logPath, { maxLines = 400, read = readFileSync } = {}) {
  let raw;
  try { raw = read(logPath, 'utf8'); } catch (e) { return { error: `${e?.code || 'cannot read'}: ${logPath}`, lines: [], cut: 0 }; }
  const text = redactSecrets(strip(raw)).replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{10,}/g, 'Bearer [REDACTED:bearer]');
  const lines = text.replace(/\r\n/g, '\n').split('\n').map((l) => { const i = l.lastIndexOf('\r'); return i >= 0 ? l.slice(i + 1) : l; });
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const cut = Math.max(0, lines.length - maxLines);
  return { lines: lines.slice(cut), cut };
}

/**
 * Start one background run. -> handle { id, pid, logPath, startedAt, state, kill() }. onExit gets
 * { code, signal, ms, output, truncated, interaction } or { error, ms, ... } exactly once.
 */
export function startBgRun({ id, cmd, cwd, env = process.env, shell, dir = runsDir(), spawn = cpSpawn, now = Date.now, onExit = () => {} }) {
  const sh = shell || env.SHELL || '/bin/sh';
  const startedAt = now();
  const handle = { id, cmd, pid: null, logPath: null, startedAt, state: 'running', kill: () => {} };
  let done = false;
  const finish = (r) => {
    if (done) return; done = true;
    let raw = '';
    try { if (handle.logPath) raw = readFileSync(handle.logPath, 'utf8'); } catch { raw = ''; }
    const out = cleanRunOutput(raw);
    handle.state = r.error ? 'failed' : r.signal ? 'killed' : 'done';
    clearTimeout(handle.hardKill);
    try { onExit({ ...r, ms: now() - startedAt, output: out.text, truncated: out.truncated, interaction: needsInteraction(raw) }); } catch { /* the caller's own fault */ }
  };
  // VULCAN FND_01M7GYHTWE6BD950ZVVFWSQD1E: the browser terminal (inside the collector or the webterm sandbox) never
  // starts a local program; a background run there was a shell as the server's own user.
  if (isWebPty(env)) {
    queueMicrotask(() => finish({ error: SHELL_REFUSED, code: null, signal: null }));
    return handle;
  }
  let fd = null;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* not ours */ }
    handle.logPath = join(dir, `${String(id).replace(/[^\w-]/g, '') || 'run'}-${startedAt}.log`);
    fd = openSync(handle.logPath, 'w', 0o600);
  } catch (e) {
    queueMicrotask(() => finish({ error: `${e?.code || 'failed'}: cannot write the run log (${e?.message || e})`, code: null, signal: null }));
    return handle;
  }
  let child;
  try {
    // detached: its own session and process group, so no controlling terminal (a /dev/tty prompt fails at once) and
    // kill reaches every process it started. stdin is /dev/null: a read gets end of input, never waits.
    child = spawn(sh, ['-lc', cmd], { cwd, env: bgRunEnv(env), stdio: ['ignore', fd, fd], detached: true });
  } catch (e) {
    try { closeSync(fd); } catch { /* closed */ }
    queueMicrotask(() => finish({ error: `${e?.code || 'failed'}: ${e?.message || e}`, code: null, signal: null }));
    return handle;
  }
  try { closeSync(fd); } catch { /* the child holds its own copy */ }
  handle.pid = child.pid ?? null;
  child.on('error', (e) => finish({ error: `${e?.code || 'failed'}: ${e?.message || e}`, code: null, signal: null }));
  child.on('exit', (code, signal) => finish({ code: code ?? null, signal: signal || null }));
  handle.kill = (sig = 'SIGTERM') => {
    if (done) return false;
    const to = (s) => { try { if (handle.pid) process.kill(-handle.pid, s); else child.kill(s); } catch { try { child.kill(s); } catch { /* gone */ } } };
    to(sig);
    handle.hardKill = setTimeout(() => { if (!done) to('SIGKILL'); }, 5000);
    handle.hardKill.unref?.();
    return true;
  };
  return handle;
}
