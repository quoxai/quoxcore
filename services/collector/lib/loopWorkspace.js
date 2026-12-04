'use strict';

/**
 * loopWorkspace.js — QLOOP durable workspace + runner-side done checks (2026-10-26).
 *
 * WORKSPACE. A core-local loop used to get a fresh /tmp dir per SESSION, so (a) files one loop made were gone for the
 * next, (b) a restart lost them, and (c) a turned loop's later turns ran in a different cwd than the turn before, which
 * also breaks `claude --resume` (claude keys its conversation files by cwd). Now every objective has ONE workspace,
 * <root>/<org>/<key>, shared by all its turns and surviving restarts. The key defaults to the objective id; a user can
 * name one so a follow-up loop in the same conversation reaches the same files. Org-scoped path: one org can never
 * name its way into another's workspace.
 *
 * DONE CHECKS. "The model said DONE" is not evidence. A loop may carry `done_check`: checks the RUNNER verifies itself,
 * here, against the workspace:
 *   { kind: 'file_exists', path }      path is relative to the workspace and must stay inside it (symlinks resolved)
 *   { kind: 'command_ok',  command }   exits 0 when run in the workspace. The command must be one the loop's own
 *                                       capability_scope already lets the model run (Bash / Bash(pattern)), and a
 *                                       patterned scope refuses shell chaining, so a check can never exceed the loop.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ORG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMAND_TIMEOUT_MS = 15000;
const MAX_CHECKS = 5;
const CHAIN_RE = /[;&|<>`\n\r]|\$\(/;

function workspaceRoot(existsSync = fs.existsSync) {
  // The collector's volume survives container recreation; /tmp does not. Fall back to /tmp only where no volume is mounted.
  return existsSync('/var/lib/quox') ? '/var/lib/quox/loop-workspaces' : '/tmp/core-loop-workspaces';
}

function validKey(key) { return typeof key === 'string' && KEY_RE.test(key); }

/** -> absolute workspace dir for (org, key), or null when either is not a safe single path segment. */
function workspacePath(orgId, key, root = workspaceRoot()) {
  if (typeof orgId !== 'string' || !ORG_RE.test(orgId) || !validKey(key)) return null;
  return path.join(root, orgId, key);
}

function ensureWorkspace(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The shell command patterns a capability_scope allows: { any: bool, patterns: string[] }. */
function bashAllowance(scope) {
  const out = { any: false, patterns: [] };
  if (!Array.isArray(scope)) return out;
  for (const raw of scope) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (t === 'Bash') out.any = true;
    else {
      const m = /^Bash\((.*)\)$/.exec(t);
      if (m) out.patterns.push(m[1].trim());
    }
  }
  return out;
}

function patternToRegExp(pattern) {
  // claude permission syntax: `*` glob, and a trailing `:*` means "this prefix, then anything"
  let p = pattern;
  let prefixAny = false;
  if (p.endsWith(':*')) { p = p.slice(0, -2); prefixAny = true; }
  const body = p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${prefixAny ? '(?:\\s.*)?' : ''}$`);
}

function commandAllowedByScope(scope, command) {
  const a = bashAllowance(scope);
  if (a.any) return { ok: true };
  if (a.patterns.length === 0) return { ok: false, why: "the loop's capability_scope does not allow Bash, so the runner will not run a shell command for it" };
  if (CHAIN_RE.test(command)) return { ok: false, why: 'a command check under a patterned Bash scope may not chain or redirect (; & | < > ` $( or a newline)' };
  if (a.patterns.some((pat) => patternToRegExp(pat).test(command.trim()))) return { ok: true };
  return { ok: false, why: `the command does not match any Bash pattern in the loop's capability_scope (${a.patterns.join(', ')})` };
}

function validateChecks(checks) {
  const list = Array.isArray(checks) ? checks : (checks && typeof checks === 'object' ? [checks] : null);
  if (!list || list.length === 0) return { ok: false, error: 'done_check must be a check or a list of checks' };
  if (list.length > MAX_CHECKS) return { ok: false, error: `done_check allows at most ${MAX_CHECKS} checks` };
  for (const c of list) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, error: 'each done_check must be an object' };
    if (c.kind === 'file_exists') {
      if (typeof c.path !== 'string' || !c.path.trim() || c.path.length > 300) return { ok: false, error: 'done_check file_exists needs a path (relative to the loop workspace)' };
      if (path.isAbsolute(c.path) || c.path.split(/[\\/]/).includes('..')) return { ok: false, error: 'done_check path must be relative and stay inside the loop workspace' };
    } else if (c.kind === 'command_ok') {
      if (typeof c.command !== 'string' || !c.command.trim() || c.command.length > 500) return { ok: false, error: 'done_check command_ok needs a command (max 500 characters)' };
    } else {
      return { ok: false, error: 'done_check kind must be file_exists or command_ok' };
    }
  }
  return { ok: true, list };
}

function insideWorkspace(dir, rel) {
  const abs = path.resolve(dir, rel);
  if (abs !== dir && !abs.startsWith(dir + path.sep)) return null;
  return abs;
}

function runCommand(command, cwd, env) {
  return new Promise((resolve) => {
    execFile('bash', ['-c', command], { cwd, env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, out: String(stdout || '').slice(-300) });
      resolve({ code: typeof err.code === 'number' ? err.code : null, signal: err.signal || null, out: String(stderr || stdout || err.message || '').slice(-300) });
    });
  });
}

/**
 * Run the checks. Never throws: every problem is a not-met result with the reason, because a check that could not be
 * run must read as "not verified", not "verified".
 * @returns {Promise<{ results: {met:boolean, kind:string, reason:string}[], met: boolean }>}
 */
async function verifyChecks({ workspace, checks, capabilityScope, env = null, runFn = runCommand }) {
  const v = validateChecks(checks);
  if (!v.ok) return { met: false, results: [{ met: false, kind: 'invalid', reason: v.error }] };
  if (!workspace || !fs.existsSync(workspace)) {
    return { met: false, results: [{ met: false, kind: 'workspace', reason: 'this loop has no workspace on the collector (it ran somewhere else, e.g. a fleet host), so the runner cannot verify its work' }] };
  }
  const dir = fs.realpathSync(workspace);
  const childEnv = env || (() => { try { return require('./coreLocalLoopRunner.js').minimalChildEnv(); } catch { return { PATH: process.env.PATH, HOME: os.tmpdir() }; } })();
  const results = [];
  for (const c of v.list) {
    if (c.kind === 'file_exists') {
      const abs = insideWorkspace(dir, c.path);
      let met = false;
      let reason;
      if (!abs) reason = `${c.path} is outside the workspace`;
      else {
        try {
          const real = fs.realpathSync(abs);
          if (real !== dir && !real.startsWith(dir + path.sep)) reason = `${c.path} resolves outside the workspace`;
          else { met = true; reason = `${c.path} exists`; }
        } catch { reason = `${c.path} does not exist`; }
      }
      results.push({ met, kind: c.kind, reason });
    } else {
      const allowed = commandAllowedByScope(capabilityScope, c.command);
      if (!allowed.ok) { results.push({ met: false, kind: c.kind, reason: `not run: ${allowed.why}` }); continue; }
      const r = await runFn(c.command, dir, childEnv);
      const met = r.code === 0;
      results.push({ met, kind: c.kind, reason: met ? `\`${c.command}\` exited 0` : `\`${c.command}\` ${r.signal ? `was killed by ${r.signal}` : `exited ${r.code}`}${r.out ? `: ${String(r.out).trim().slice(-160)}` : ''}` });
    }
  }
  return { met: results.every((r) => r.met), results };
}

module.exports = { workspaceRoot, workspacePath, ensureWorkspace, validKey, validateChecks, verifyChecks, commandAllowedByScope, bashAllowance, patternToRegExp, KEY_RE, MAX_CHECKS };
