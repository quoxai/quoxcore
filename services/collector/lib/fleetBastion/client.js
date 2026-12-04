'use strict';

/**
 * Outbound client for an org's OWN Bastion (HYPERION-NEXT P13 S2, quoxbastion#50). Used by `quox fleet bastion test`
 * now; S3 routes the bound org's fleet READS through it. Never used for the instance operator's Bastion (that stays
 * on BASTION_URL in bastionSshExecutor.js).
 *
 * Every call, in order (any failure refuses the call, with a plain message and a code):
 *   1. GET on a fixed allowlist of paths only (ALLOWED_PATHS). No query string, nothing built from input. P13 S3 adds
 *      bastionPost: POST_PATHS only, with a body readTemplates.js built and branded (never model text).
 *   2. https only, no credentials in the URL (tlsCheck.parseBastionBaseUrl), a pin that is SHA-256 or none.
 *   3. The org egress policy (proxmoxEgressPolicy.assertOrgProxmoxEgress, the same rules `set` checked), asked again
 *      on every call with the caller's org: loopback, metadata, compose names and the instance infra CIDRs are refused
 *      unless the org holds an exception; DNS is resolved once and the socket goes to the checked address.
 *   4. TLS (VULCAN amendment 3) on every call, a full handshake each time (no session reuse, no pooled socket): the
 *      socket is CORKED until our verdict (tlsCheck.tlsVerdict) passes, so the request line and the Bearer token are
 *      never written to a peer that failed. A pin wins: a mismatch is refused even when the public chain is valid.
 *   5. The response: a redirect is never followed, a non-2xx is an error carrying the status ("Bastion answered 401",
 *      never read as data), the body is capped in size and the whole call (connect AND body) in time, and it must be
 *      JSON.
 *
 * The token (conn.token, from resolver.js where it is not enumerable) goes into the Authorization header and nowhere
 * else: no error, log line or return value here carries it.
 */

const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const { parseBastionBaseUrl, validPinOrEmpty, tlsVerdict } = require('./tlsCheck.js');
const { assertOrgProxmoxEgress } = require('../proxmoxEgressPolicy.js');

const ALLOWED_PATHS = Object.freeze(['/api/v1/health', '/api/v1/hosts']);
// P13 S3: POST only for the server-built read templates (readTemplates.js), never a free-form body.
const POST_PATHS = Object.freeze(['/api/v1/exec', '/api/v1/tools/run']);
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

class BastionCallError extends Error {
  constructor(code, message, { status } = {}) {
    super(message);
    this.name = 'BastionCallError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

const secs = (ms) => Math.max(1, Math.round(ms / 1000));

/**
 * @param {{ base_url: string, tls_fingerprint?: string|null, token: string }} conn  from resolver.resolveOrgBastion
 * @param {string} path  one of ALLOWED_PATHS
 * @param {{ orgId: string, deps?: { egress?: Function, egressDeps?: object, tlsConnect?: Function, ca?: string, timeoutMs?: number, maxBytes?: number } }} opts
 *   deps.ca is for tests only (a private CA standing in for the public roots).
 * @returns {Promise<{ status: number, body: object, verified_by: 'pinned_fingerprint'|'public_chain' }>}
 * @throws {BastionCallError} path_not_allowed | org_required | credential_incomplete | invalid_base_url |
 *   unsupported_scheme | credentials_in_url | invalid_tls_fingerprint | egress_refused | tls_pin_mismatch |
 *   tls_untrusted | unreachable | timeout | too_large | bastion_http_error | bad_response
 */
async function bastionGet(conn, path, { orgId, deps = {} } = {}) {
  if (typeof path !== 'string' || !ALLOWED_PATHS.includes(path)) {
    throw new BastionCallError('path_not_allowed', 'That Bastion path is not on the read allowlist');
  }
  return send(conn, 'GET', path, null, { orgId, deps });
}

/**
 * HYPERION-NEXT P13 S3 (VULCAN amendment 6): a POST to the org's Bastion, for the server-built READ templates only.
 * path is one of POST_PATHS; body must come from readTemplates.js (buildExecBody / buildToolRunBody), which brands it:
 * a plain object, or anything built from model text, is refused here before any socket. Everything else (https,
 * egress per call, the pin on every call, caps, non-2xx = error) is the same as bastionGet.
 */
async function bastionPost(conn, path, body, { orgId, deps = {} } = {}) {
  if (typeof path !== 'string' || !POST_PATHS.includes(path)) {
    throw new BastionCallError('path_not_allowed', 'That Bastion path is not on the read allowlist');
  }
  const { isServerBuilt } = require('./readTemplates.js');
  if (!isServerBuilt(body, path)) {
    throw new BastionCallError('body_not_server_built', 'Only a server-built read template is ever sent to an org Bastion');
  }
  return send(conn, 'POST', path, JSON.stringify(body), { orgId, deps });
}

async function send(conn, method, path, payload, { orgId, deps = {} } = {}) {
  if (!orgId || typeof orgId !== 'string') throw new BastionCallError('org_required', 'The calling organisation could not be established');
  if (!conn || typeof conn.token !== 'string' || !conn.token) {
    throw new BastionCallError('credential_incomplete', 'The bound Bastion credential has no API token');
  }
  let origin;
  try { origin = parseBastionBaseUrl(conn.base_url); } catch (e) {
    throw new BastionCallError((e && e.code) || 'invalid_base_url', String((e && e.message) || 'The Bastion URL is not valid'));
  }
  const pin = validPinOrEmpty(conn.tls_fingerprint);
  if (pin === null) throw new BastionCallError('invalid_tls_fingerprint', 'The bound TLS fingerprint is not SHA-256 colon hex');

  const u = new URL(origin);
  const port = u.port ? Number(u.port) : 443;
  // The effective port is written out, so the egress rule "only the port written in base_url" means exactly this one.
  const explicit = `https://${u.hostname}:${port}`;
  let pinned;
  try {
    pinned = await (deps.egress || assertOrgProxmoxEgress)({ targetUrl: `${explicit}${path}`, baseUrl: explicit, orgId }, deps.egressDeps || {});
  } catch (e) {
    const reason = e && e.code === 'egress_refused' && e.reason ? e.reason : 'the address could not be checked';
    throw new BastionCallError('egress_refused', `egress refused: ${reason}`);
  }
  const host = pinned.host;
  const timeoutMs = deps.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxBytes = deps.maxBytes || DEFAULT_MAX_BYTES;
  const tlsConnect = deps.tlsConnect || tls.connect;

  return new Promise((resolve, reject) => {
    let settled = false;
    let verifiedBy = null;
    let req = null;
    let sock = null;
    let timer = null;
    const finish = (fn, v) => {
      if (settled) return false;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(v);
      return true;
    };
    const fail = (err) => {
      if (!finish(reject, err)) return;
      try { if (req) req.destroy(); } catch { /* gone */ }
      try { if (sock) sock.destroy(); } catch { /* gone */ }
    };
    timer = setTimeout(() => fail(new BastionCallError('timeout', `timeout: no answer from the Bastion within ${secs(timeoutMs)}s`)), timeoutMs);
    if (timer.unref) timer.unref();

    const createConnection = () => {
      sock = tlsConnect({
        host: pinned.address,
        port,
        servername: net.isIP(host) ? undefined : host,
        // Verification is never off: this only lets us read the certificate and decide (tlsVerdict) BEFORE a byte of
        // the request leaves, the same way `set` and proxmoxApi.getPveAgent do.
        rejectUnauthorized: false,
        ca: deps.ca,
        session: undefined,
        ALPNProtocols: ['http/1.1'],
      });
      sock.cork();
      sock.once('secureConnect', () => {
        let cert = null;
        try { cert = sock.getPeerCertificate(); } catch { cert = null; }
        const v = tlsVerdict({ pin, host, authorized: sock.authorized === true, cert });
        if (v.ok) { verifiedBy = v.verified_by; sock.uncork(); return; }
        if (v.reason === 'pin_mismatch') return fail(new BastionCallError('tls_pin_mismatch', 'TLS pin mismatch: the Bastion certificate does not match the pinned fingerprint, so nothing was sent'));
        if (v.reason === 'no_certificate') return fail(new BastionCallError('tls_untrusted', 'TLS refused: the Bastion presented no certificate, so nothing was sent'));
        return fail(new BastionCallError('tls_untrusted', 'TLS refused: the Bastion certificate does not chain to a public CA for this host name and no fingerprint is pinned, so nothing was sent'));
      });
      return sock;
    };

    try {
      const headers = { Accept: 'application/json', Authorization: `Bearer ${conn.token}` };
      if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }
      req = https.request({
        method,
        host,
        port,
        path,
        headers,
        createConnection,
      }, (res) => {
        const status = res.statusCode;
        if (!(status >= 200 && status < 300)) {
          res.resume();
          return fail(new BastionCallError('bastion_http_error', `Bastion answered ${status}`, { status }));
        }
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          return fail(new BastionCallError('too_large', `response too large: the Bastion answer is over ${maxBytes} bytes`));
        }
        const chunks = [];
        let n = 0;
        res.on('data', (c) => {
          if (settled) return;
          n += c.length;
          if (n > maxBytes) { fail(new BastionCallError('too_large', `response too large: the Bastion answer is over ${maxBytes} bytes`)); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          if (settled) return;
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = undefined; }
          if (!body || typeof body !== 'object') return fail(new BastionCallError('bad_response', 'bad response: the Bastion did not answer JSON'));
          finish(resolve, { status, body, verified_by: verifiedBy });
        });
        res.on('error', () => fail(new BastionCallError('unreachable', 'unreachable: the Bastion connection broke mid-answer')));
      });
    } catch {
      return fail(new BastionCallError('unreachable', 'unreachable: could not open a connection to the Bastion'));
    }
    req.on('error', (e) => fail(e instanceof BastionCallError ? e : new BastionCallError('unreachable', `unreachable: ${(e && e.code) || 'network error'}`)));
    // The socket is corked until the TLS verdict passes, so the body (like the request line) waits for it.
    if (payload !== null) req.end(payload); else req.end();
  });
}

module.exports = { bastionGet, bastionPost, BastionCallError, ALLOWED_PATHS, POST_PATHS, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES };
