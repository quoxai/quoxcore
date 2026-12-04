'use strict';
/**
 * webtermProxy.cjs: the collector side of the quox-webterm sandbox (DEVSUITE-TERMINAL P8).
 *
 * The sandbox listens on a unix socket on a named volume that only the collector and quox-webterm mount. There is no
 * network listener and no shared secret: reaching the socket is the collector's privilege, and the sandbox still
 * checks every token with auth itself.
 *
 *   probeWebterm              GET /health over the socket; true only on a 200 within the timeout
 *   authorizeQuoxCliUpgradeAuto  verify the JWT first, then probe, then apply the role rule for where it will run
 *   bridgeToWebterm           relay one browser WebSocket to one sandbox session (data and resize only)
 *   webtermAdminRequest       the admin list/kill calls, forwarding the caller's own token
 *
 * Detection is automatic: no env switch. Socket unreachable means today's in-collector spawn, owner/admin only.
 */

const http = require('http');
const { authorizeQuoxCliUpgrade, clampTerminalSize } = require('./quoxCliSession.cjs');

const WEBTERM_SOCKET_PATH = '/run/quox-webterm/webterm.sock';
const PROBE_TIMEOUT_MS = 500;
const MAX_PENDING_FRAMES = 256;

const probeStats = { ok: 0, failed: 0, lastError: null };
function webtermProbeStats() { return { ...probeStats }; }

function probeWebterm({ socketPath = WEBTERM_SOCKET_PATH, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok, err) => {
      if (settled) return;
      settled = true;
      if (ok) probeStats.ok++;
      else { probeStats.failed++; probeStats.lastError = err || null; }
      resolve(ok);
    };
    const req = http.request({ socketPath, path: '/health', method: 'GET', timeout: timeoutMs }, (res) => {
      res.resume();
      done(res.statusCode === 200, res.statusCode === 200 ? null : `status ${res.statusCode}`);
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => done(false, (e && (e.code || e.message)) || 'error'));
    req.end();
  });
}

/**
 * The upgrade decision with sandbox auto-detection. A request with no valid token is refused before the socket is
 * probed. A probe that throws counts as unreachable, so the stricter (collector) rule applies.
 */
async function authorizeQuoxCliUpgradeAuto(req, { extractToken, verifyToken, probe = () => probeWebterm(), app } = {}) {
  const pre = authorizeQuoxCliUpgrade(req, { extractToken, verifyToken, sandboxAvailable: true, app });
  // Refused even under the wider sandbox rule (no token, an agent, an unknown app, a role below builder): no probe.
  if (!pre.ok) return pre;
  let sandboxAvailable = false;
  try { sandboxAvailable = (await probe()) === true; } catch (e) {
    probeStats.failed++;
    probeStats.lastError = String((e && e.message) || e);
    sandboxAvailable = false;
  }
  const r = authorizeQuoxCliUpgrade(req, { extractToken, verifyToken, sandboxAvailable, app });
  if (!r.ok && r.status === 403 && !sandboxAvailable) {
    return { ...r, error: 'The browser terminal sandbox is not running, so only owners and admins can open a terminal right now' };
  }
  return r;
}

/**
 * Relay one browser socket to one sandbox session. Only {type:'data', data:string} and {type:'resize'} go upstream,
 * re-serialised (a browser cannot send a second start frame or anything else). Upstream frames go to the browser.
 * Either side closing closes the other.
 */
function bridgeToWebterm({ clientWs, socketPath = WEBTERM_SOCKET_PATH, token, app, cols, rows, WebSocket = require('ws').WebSocket, log = console.log }) {
  const upstream = new WebSocket(`ws+unix:${socketPath}:/session`);
  const pending = [];
  let opened = false;
  let closed = false;

  const toClient = (obj) => { if (clientWs.readyState === 1) { try { clientWs.send(JSON.stringify(obj)); } catch { /* gone */ } } };
  const closeClient = (code, reason) => { try { clientWs.close(code, reason); } catch { /* gone */ } };
  const closeUpstream = () => {
    try {
      if (upstream.readyState === 0) upstream.terminate();
      else upstream.close(1000, 'client_closed');
    } catch { /* gone */ }
  };

  const sanitize = (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return { type: 'data', data: String(raw) }; }
    if (msg && msg.type === 'data' && typeof msg.data === 'string') return { type: 'data', data: msg.data };
    if (msg && msg.type === 'resize') { const c = clampTerminalSize(msg.cols, msg.rows); return { type: 'resize', cols: c.cols, rows: c.rows }; }
    return null;
  };

  clientWs.on('message', (raw) => {
    const frame = sanitize(raw);
    if (!frame) return;
    if (!opened) {
      if (pending.length < MAX_PENDING_FRAMES) pending.push(frame);
      return;
    }
    try { upstream.send(JSON.stringify(frame)); } catch { /* upstream gone; its close handler closes the client */ }
  });
  clientWs.on('close', () => { closed = true; closeUpstream(); });
  clientWs.on('error', () => { closed = true; closeUpstream(); });

  upstream.on('open', () => {
    if (closed) { closeUpstream(); return; }
    opened = true;
    const size = clampTerminalSize(cols, rows);
    upstream.send(JSON.stringify({ type: 'start', token, app, cols: size.cols, rows: size.rows }));
    for (const f of pending.splice(0)) upstream.send(JSON.stringify(f));
  });
  upstream.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    toClient(msg);
  });
  upstream.on('close', (code) => {
    if (!opened) return; // the error handler already told the client
    closeClient(code === 1000 || !code ? 1000 : code, 'Sandbox session ended');
  });
  upstream.on('error', (err) => {
    log(`[QuoxCLI] sandbox socket error: ${err && (err.code || err.message)}`);
    if (!opened) {
      toClient({ type: 'error', error: 'sandbox_unavailable', message: 'The browser terminal sandbox is not reachable right now. Try again.' });
      closeClient(4002, 'Sandbox unavailable');
    }
  });
  return upstream;
}

/** One admin call to the sandbox with the caller's token. -> { status, body } (status 502 when the socket fails). */
function webtermAdminRequest({ socketPath = WEBTERM_SOCKET_PATH, method, path, token, timeoutMs = 5000 }) {
  return new Promise((resolve) => {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request({ socketPath, path, method, headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 502, body: { error: 'sandbox_unavailable', detail: (e && (e.code || e.message)) || 'error' } }));
    req.end();
  });
}

module.exports = {
  WEBTERM_SOCKET_PATH,
  probeWebterm,
  webtermProbeStats,
  authorizeQuoxCliUpgradeAuto,
  bridgeToWebterm,
  webtermAdminRequest,
};
