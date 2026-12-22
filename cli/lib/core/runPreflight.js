/**
 * CLI-QUOXON-13 (owner friction 2026-12-05): a run request (`quox slot say --run`) is run by the RECEIVER, from the
 * receiver's own working directory, after the owner says yes. Two shapes failed only then:
 *   - `quox ... offload` with no --dir: offload syncs the git toplevel of the directory it runs in, which is the
 *     receiver's, not the sender's. Refused when the sender is not inside a git repo either (nothing says which repo).
 *   - `bash <file>` / `sh <file>` with a relative file: relative to the sender. Made absolute from the sender's cwd, and
 *     refused when the file does not exist or cannot be read.
 * Pure: the filesystem is injected (deps), real by default. -> { ok: true, cmd } | { ok: false, error }.
 */
import { existsSync, statSync, accessSync, constants } from 'node:fs';
import { dirname, join, resolve, isAbsolute, basename } from 'node:path';
import { homedir } from 'node:os';

function realInGitRepo(cwd) {
  let d = resolve(cwd || '.');
  for (;;) {
    if (existsSync(join(d, '.git'))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
}
function realFileState(p) {
  let st;
  try { st = statSync(p); } catch { return null; }
  if (!st.isFile()) return { file: false, readable: true };
  try { accessSync(p, constants.R_OK); return { file: true, readable: true }; } catch { return { file: true, readable: false }; }
}
const DEFAULT_DEPS = { inGitRepo: realInGitRepo, fileState: realFileState, home: null };

const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const OFFLOAD_SUBS = new Set(['status', 'leases', 'release']);
// VULCAN residual: every check below reads the SENDER's filesystem and cwd, never the receiver's; each message says so.
export const senderNote = (cwd) => `Checked on this machine (the sender's), in ${cwd}; the receiver's machine was not checked.`;
const shQuote = (s) => (/^[\w./@%+=:,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function offloadProblem(cmd, cwd, d) {
  const words = cmd.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && ENV_RE.test(words[i])) i++;
  if (basename(words[i] || '') !== 'quox') return null;
  const dd = words.indexOf('--', i);
  const own = words.slice(i + 1, dd < 0 ? words.length : dd); // after -- is the remote command, not quox's
  const at = own.indexOf('offload');
  if (at < 0) return null;
  if (OFFLOAD_SUBS.has(own[at + 1])) return null;
  if (own.some((w) => w === '--dir' || w.startsWith('--dir='))) return null;
  if (d.inGitRepo(cwd)) return null;
  return `quox offload runs from the receiver's own working directory, and syncs that directory's git repo, not yours (${cwd} is not inside a git repo). Add --dir <repo> so it syncs the repo you mean, e.g. quox offload --dir /path/to/repo -- <command>. ${senderNote(cwd)}`;
}

const SCRIPT_RE = /^(\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*)(bash|sh)(\s+)(?:'([^']*)'|"([^"\\$`]*)"|([^\s'"\\$`;&|<>()]+))(?=\s|$)([\s\S]*)$/;

function scriptCheck(cmd, cwd, d) {
  const m = SCRIPT_RE.exec(cmd);
  if (!m) return { ok: true, cmd };
  const [, pre, sh, gap, sq, dq, bare, rest] = m;
  const file = sq ?? dq ?? bare;
  if (!file || file.startsWith('-')) return { ok: true, cmd }; // bash -c, bash -lc: no file
  const home = d.home || homedir();
  const tilde = file === '~' || file.startsWith('~/');
  const abs = tilde ? join(home, file.slice(1)) : isAbsolute(file) ? file : resolve(cwd, file);
  const st = d.fileState(abs);
  if (!st) return { ok: false, error: `${sh} ${file}: ${abs} does not exist (the receiver runs it as written; check the path, or send an absolute one). ${senderNote(cwd)}` };
  if (!st.file) return { ok: false, error: `${sh} ${file}: ${abs} is not a file. ${senderNote(cwd)}` };
  if (!st.readable) return { ok: false, error: `${sh} ${file}: ${abs} cannot be read. ${senderNote(cwd)}` };
  if (tilde || isAbsolute(file)) return { ok: true, cmd };
  return { ok: true, cmd: `${pre}${sh}${gap}${shQuote(abs)}${rest}` };
}

export function runPreflight(cmd, cwd, deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const c = String(cmd ?? '');
  const where = cwd || process.cwd();
  const off = offloadProblem(c, where, d);
  if (off) return { ok: false, error: off };
  return scriptCheck(c, where, d);
}
