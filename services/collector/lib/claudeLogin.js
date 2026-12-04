'use strict';
/**
 * QUOXON terminal login (owner 2026-11-13: "a terminal method to quick connect it and login on quoxon/terminal").
 *
 * Chat on the Claude subscription runs on the collector's OWN Claude Code sign-in: ~/.claude/.credentials.json
 * under RUNTIME_HOME_DIR, the file the Settings > Claude Subscription web terminal (/terminal/ws, which types
 * /login into an interactive claude) writes. This broker drives the same binary, the same HOME and the same
 * credentials file through `claude auth login --claudeai`, so a person can sign a REMOTE server in from
 * `quox provider login claude` or /claude login in quoxon: the server starts the flow and hands back the URL, the
 * person signs in in their own browser, pastes the code, the server types it in. No new credential store, no token
 * ever leaves the server, and the pasted code is never logged, audited or echoed back.
 *
 * One login at a time per server (the credentials file is instance-wide). Every exit path kills the process: no URL
 * in time, a code answered or timed out, cancel, a replacing start, and an abandoned login after its time to live.
 */

const LOGIN_ARGS = ['auth', 'login', '--claudeai'];
const URL_RE = /https:\/\/(?:claude\.ai|claude\.com|console\.anthropic\.com|platform\.claude\.com)\/[^\s\x07\x1b"'<>]+/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAX_CODE = 2048;
const OUTPUT_KEEP = 8000;
const OK_RE = /login successful|logged in as|successfully (?:logged|signed) in/i;
const FAIL_RE = /\b(?:error|invalid|failed|expired)\b/i;

function stripAnsi(s) {
  return String(s || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?<>]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
}

/** The sign-in URL from `claude auth login` output (raw PTY bytes, OSC 8 links and colours included), or null. */
function extractLoginUrl(text) {
  const raw = String(text || '');
  const m = URL_RE.exec(raw) || URL_RE.exec(stripAnsi(raw));
  return m ? m[0] : null;
}

/** A pasted code, trimmed; null when empty, too long or carrying control characters (it is typed into a PTY). */
function cleanCode(code) {
  if (typeof code !== 'string') return null;
  const c = code.trim();
  if (!c || c.length > MAX_CODE || CONTROL_RE.test(c)) return null;
  return c;
}

/** The last useful line of output for a person, with the code scrubbed out. */
function tailLine(out, code) {
  let t = stripAnsi(out);
  if (code) t = t.split(code).join('[code]');
  const lines = t.split('\n').map((l) => l.trim()).filter((l) => l && !/^paste code here/i.test(l));
  return (lines[lines.length - 1] || '').slice(0, 300);
}

function createClaudeLoginBroker({
  spawn,
  newId,
  now = Date.now,
  urlTimeoutMs = 30000,
  codeTimeoutMs = 60000,
  sessionTtlMs = 10 * 60 * 1000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof spawn !== 'function') throw new Error('createClaudeLoginBroker requires spawn');
  let cur = null; // { id, pty, out, exited, exitCode, waiters, ttl, startedAt, url }
  // COLLECTOR-RES-P7: each login's state for GET .../login/:id, so a start the route answered as pending can be
  // followed: starting (no URL yet), url (the link is ready, the code is awaited), waiting_code (a code was typed,
  // Claude has not answered), done, failed (with the reason). Never the code. The last few logins only.
  const records = new Map();
  const RECORDS_KEEP = 10;
  function record(s) {
    const r = { id: s.id, state: 'starting', url: null, error: null, message: null, expires_at: new Date(s.startedAt + sessionTtlMs).toISOString() };
    records.set(s.id, r);
    while (records.size > RECORDS_KEEP) records.delete(records.keys().next().value);
    s.rec = r;
  }
  function markState(s, state, extra = {}) {
    if (!s || !s.rec) return;
    if (s.rec.state === 'done' || s.rec.state === 'failed') return;
    Object.assign(s.rec, { state }, extra);
  }

  function end(s, why) {
    if (!s) return;
    if (why) markState(s, 'failed', why);
    if (s.ttl) { clearTimer(s.ttl); s.ttl = null; }
    if (!s.exited) { try { s.pty.kill(); } catch { /* already gone */ } }
    s.exited = true;
    if (cur === s) cur = null;
  }

  function start() {
    if (cur) end(cur, { error: 'replaced', message: 'A newer sign-in replaced this one.' });
    let pty = null;
    try { pty = spawn(LOGIN_ARGS.slice()); } catch { pty = null; }
    if (!pty) return Promise.resolve({ ok: false, error: 'pty_unavailable', message: 'This server cannot run the Claude sign-in (no terminal support in the collector).' });
    const s = { id: newId(), pty, out: '', exited: false, exitCode: null, waiters: new Set(), ttl: null, startedAt: now(), url: null };
    cur = s;
    record(s);
    const wake = () => { for (const w of [...s.waiters]) w(); };
    pty.onData((d) => {
      s.out = (s.out + String(d)).slice(-OUTPUT_KEEP);
      if (!s.url) { s.url = extractLoginUrl(s.out); if (s.url) markState(s, 'url', { url: s.url }); }
      wake();
    });
    pty.onExit(({ exitCode } = {}) => {
      s.exited = true;
      s.exitCode = exitCode == null ? null : exitCode;
      if (s.ttl) { clearTimer(s.ttl); s.ttl = null; }
      if (cur === s && !s.url) cur = null;
      wake();
      markState(s, 'failed', { error: 'exited', message: tailLine(s.out) || 'The Claude sign-in stopped.' });
    });
    s.ttl = setTimer(() => end(s, { error: 'expired', message: 'The sign-in waited 10 minutes for its code and stopped.' }), sessionTtlMs);
    if (s.ttl && s.ttl.unref) s.ttl.unref();

    return new Promise((resolve) => {
      let timer = null;
      const done = (r) => { s.waiters.delete(check); if (timer) clearTimer(timer); resolve(r); };
      const check = () => {
        if (s.url) return done({ ok: true, id: s.id, url: s.url, needs_code: true, expires_at: new Date(s.startedAt + sessionTtlMs).toISOString() });
        if (s.exited) { const message = tailLine(s.out) || 'The Claude sign-in stopped before it gave a URL.'; end(s, { error: 'exited', message }); return done({ ok: false, error: 'exited', message }); }
        return undefined;
      };
      s.waiters.add(check);
      timer = setTimer(() => { const message = tailLine(s.out) || 'The Claude sign-in did not give a URL in time.'; end(s, { error: 'no_url', message }); done({ ok: false, error: 'no_url', message }); }, urlTimeoutMs);
      check();
    });
  }

  function submitCode(id, code) {
    const s = cur;
    if (!s || s.id !== id || s.exited) return Promise.resolve({ ok: false, error: 'no_login', message: 'That sign-in is not running any more. Start again.' });
    const c = cleanCode(code);
    if (!c) return Promise.resolve({ ok: false, error: 'bad_code', message: 'That does not look like a sign-in code. Paste the whole code from the browser page.' });
    const mark = s.out.length;
    try { s.pty.write(`${c}\r`); } catch { end(s, { error: 'exited', message: 'The Claude sign-in stopped. Start again.' }); return Promise.resolve({ ok: false, error: 'exited', message: 'The Claude sign-in stopped. Start again.' }); }
    markState(s, 'waiting_code');
    return new Promise((resolve) => {
      let timer = null;
      const done = (r) => {
        s.waiters.delete(check); if (timer) clearTimer(timer);
        if (r.ok) markState(s, 'done'); else markState(s, 'failed', { error: r.error, message: r.message });
        end(s); resolve(r);
      };
      const check = () => {
        const after = s.out.slice(Math.min(mark, s.out.length));
        if (s.exited) {
          const ok = s.exitCode === 0 || (s.exitCode == null && OK_RE.test(stripAnsi(after)));
          return done(ok ? { ok: true } : { ok: false, error: 'rejected', message: tailLine(after, c) || 'Claude did not accept that code.' });
        }
        return undefined; // still running (a success line is followed by a clean exit; wait for it)
      };
      s.waiters.add(check);
      timer = setTimer(() => {
        const after = s.out.slice(Math.min(mark, s.out.length));
        const fail = FAIL_RE.test(stripAnsi(after));
        done({ ok: false, error: fail ? 'rejected' : 'timeout', message: tailLine(after, c) || 'Claude did not answer in time. Start again.' });
      }, codeTimeoutMs);
      check();
    });
  }

  function cancel(id) {
    if (!cur || (id && cur.id !== id)) return false;
    end(cur, { error: 'cancelled', message: 'The sign-in was stopped.' });
    return true;
  }

  /** A login's state by id (never the code), or null when unknown. */
  function state(id) {
    const r = records.get(String(id || ''));
    if (!r) return null;
    const out = { id: r.id, state: r.state, expires_at: r.expires_at };
    if (r.url && r.state === 'url') { out.url = r.url; out.needs_code = true; }
    if (r.error) out.error = r.error;
    if (r.message) out.message = r.message;
    return out;
  }

  function active() {
    return cur && !cur.exited ? { id: cur.id, started_at: new Date(cur.startedAt).toISOString() } : null;
  }

  return { start, submitCode, cancel, active, state };
}

const STATUS_FIELDS = [['loggedIn', 'logged_in'], ['authMethod', 'auth_method'], ['email', 'email'], ['orgName', 'org_name'], ['subscriptionType', 'subscription']];

/**
 * `claude auth status --json` as the runtime user. Only the named fields leave (an allowlist, never "everything but
 * the token"). -> { ok, installed, logged_in, auth_method, email, org_name, subscription } | { ok:false, error }.
 */
function readClaudeAuthStatus({ execFile, env, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'status', '--json'], { encoding: 'utf8', timeout: timeoutMs, env: env() }, (err, stdout) => {
      if (err && (err.code === 'ENOENT' || String(err.message || '').includes('ENOENT'))) {
        return resolve({ ok: true, installed: false, logged_in: false });
      }
      let d = null;
      try { d = JSON.parse(String(stdout || '').trim()); } catch { d = null; }
      if (!d || typeof d !== 'object') return resolve({ ok: false, error: err ? String(err.message || err).slice(0, 200) : 'unreadable status' });
      const out = { ok: true, installed: true };
      for (const [from, to] of STATUS_FIELDS) out[to] = from === 'loggedIn' ? d[from] === true : (d[from] == null ? null : String(d[from]));
      resolve(out);
    });
  });
}

/** `claude auth logout` as the runtime user. -> { ok } | { ok:false, error }. */
function runClaudeLogout({ execFile, env, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    execFile('claude', ['auth', 'logout'], { encoding: 'utf8', timeout: timeoutMs, env: env() }, (err) => {
      resolve(err ? { ok: false, error: String(err.message || err).slice(0, 200) } : { ok: true });
    });
  });
}

// Server wiring for the collector's own runtime home: the PTY spawn for `claude auth login` and the status/logout
// readers. server.js passes getters only (late-bound: the PTY loader and runtime home are defined further down that
// file), so process spawning stays in this module rather than between route registrations.
/**
 * Stale-while-revalidate over a status reader (COLLECTOR-RES-P7, 2026-11-27: on an overloaded box every status read
 * spawned `claude auth status`, and quoxon printed "could not read its sign-in" for a server that was signed in).
 * Fresh for freshMs: answered from the cache with no spawn. Up to staleMs: answered from the cache at once while one
 * background read refreshes it. Older, or none: the caller waits for the read. A failed read is never cached.
 * read({ force: true }) always reads; drop() forgets the cache (after a sign-out).
 */
function createStatusCache({ read, now = Date.now, freshMs = 60 * 1000, staleMs = 10 * 60 * 1000 }) {
  let cache = null; // { value, at }
  let inflight = null;
  const refresh = () => {
    if (!inflight) {
      let p;
      try { p = Promise.resolve(read()); } catch (e) { p = Promise.reject(e); }
      inflight = p
        .then((v) => { if (v && v.ok !== false) cache = { value: v, at: now() }; return v; },
          (e) => ({ ok: false, error: String((e && e.message) || e || 'unreadable status').slice(0, 200) }))
        .finally(() => { inflight = null; });
    }
    return inflight;
  };
  const get = ({ force = false } = {}) => {
    if (force) return refresh();
    const age = cache ? now() - cache.at : Infinity;
    if (age < freshMs) return Promise.resolve(cache.value);
    if (age < staleMs) { refresh().catch(() => {}); return Promise.resolve(cache.value); }
    return refresh();
  };
  return { get, drop: () => { cache = null; } };
}

function createRuntimeClaudeAuth({ getNodePty, cwd, home, user, execFile = require('child_process').execFile, now = Date.now, statusTimeoutMs = 5000 }) {
  const env = () => ({ ...process.env, HOME: home(), USER: user() });
  const status = createStatusCache({ read: () => readClaudeAuthStatus({ execFile, env, timeoutMs: statusTimeoutMs }), now });
  return {
    spawn: (args) => {
      const nodePty = getNodePty();
      if (!nodePty) return null;
      return nodePty.spawn('claude', args, {
        name: 'xterm-256color', cols: 500, rows: 40, cwd: cwd(),
        env: { ...env(), TERM: 'xterm-256color', BROWSER: '/bin/false' },
      });
    },
    readStatus: (opts) => status.get(opts),
    logout: async () => { try { return await runClaudeLogout({ execFile, env }); } finally { status.drop(); } },
  };
}

module.exports = { createClaudeLoginBroker, createRuntimeClaudeAuth, createStatusCache, extractLoginUrl, cleanCode, readClaudeAuthStatus, runClaudeLogout, LOGIN_ARGS };
