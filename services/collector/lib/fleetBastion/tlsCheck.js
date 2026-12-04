'use strict';

/**
 * TLS check for an org's own Bastion (HYPERION-NEXT P13 S1, VULCAN amendment 3).
 *
 * `quox fleet bastion set` checks the credential's base_url before the binding is stored:
 *   1. https only, no credentials in the URL;
 *   2. the org egress policy (lib/proxmoxEgressPolicy.js assertOrgProxmoxEgress: loopback, metadata, compose names and
 *      the instance infra CIDRs are refused unless the org holds an exception; DNS resolved once and the socket pinned
 *      to the checked address). The port is the one written in base_url (or 443 when none is written);
 *   3. a TLS handshake that writes NO bytes (so no token can reach an unchecked peer), then OUR verdict:
 *        - a tls_fingerprint is pinned: the peer certificate's SHA-256 must match it (a pin is a promise about this host,
 *          so a mismatch is refused even when the public chain is valid);
 *        - no pin: the chain must verify against the public CAs AND the certificate must match the host name.
 *      A certificate that passes neither is refused. Verification is never switched off: rejectUnauthorized:false only
 *      lets us read the certificate and decide, the same way proxmoxApi.getPveAgent pins a Proxmox certificate.
 *
 * Errors carry a code (unsupported_scheme, invalid_base_url, credentials_in_url, egress_refused, tls_refused,
 * connect_failed, timeout) and a plain message. They never carry the token: this module is never given it.
 */

const net = require('node:net');
const tls = require('node:tls');
const { normalizeFingerprint, fingerprintMatches } = require('../proxmoxApi.js');
const { assertOrgProxmoxEgress } = require('../proxmoxEgressPolicy.js');

const TLS_TIMEOUT_MS = 8000;

class BindingError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'BindingError';
    this.code = code;
    this.status = status;
  }
}

/** @returns {string} the https origin. Throws BindingError. */
function parseBastionBaseUrl(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) throw new BindingError('invalid_base_url', 'The Bastion credential has no URL');
  let u;
  try { u = new URL(s); } catch { throw new BindingError('invalid_base_url', 'The Bastion URL is not a valid URL (use https://host:port)'); }
  if (u.protocol !== 'https:') throw new BindingError('unsupported_scheme', 'The Bastion URL must start with https://');
  if (u.username || u.password) throw new BindingError('credentials_in_url', 'The Bastion URL must not carry a username or password');
  return u.origin;
}

/** A pin, when given, must be SHA-256 (64 hex digits, any case, colons optional). '' / null = no pin. */
function validPinOrEmpty(fp) {
  if (fp === undefined || fp === null || String(fp).trim() === '') return '';
  const n = normalizeFingerprint(fp);
  if (n.length !== 64 || /[^0-9a-fA-F:\s]/.test(String(fp))) return null;
  return n;
}

/**
 * The one TLS trust decision for an org Bastion, shared by `set` (verifyBastionTls) and every outbound call
 * (client.js, P13 S2). pin = a normalised SHA-256 (64 hex) or ''. A pin wins: a mismatch is refused even when the
 * public chain is valid. No pin: the chain must verify (authorized) AND the certificate must match the host name.
 * @returns {{ ok: true, verified_by: 'pinned_fingerprint'|'public_chain' } | { ok: false, reason: 'no_certificate'|'pin_mismatch'|'untrusted' }}
 */
function tlsVerdict({ pin, host, authorized, cert }) {
  if (!cert || !cert.fingerprint256) return { ok: false, reason: 'no_certificate' };
  if (pin) {
    return fingerprintMatches(pin, cert.fingerprint256) ? { ok: true, verified_by: 'pinned_fingerprint' } : { ok: false, reason: 'pin_mismatch' };
  }
  let nameOk = false;
  try { nameOk = tls.checkServerIdentity(host, cert) === undefined; } catch { nameOk = false; }
  if (authorized === true && nameOk) return { ok: true, verified_by: 'public_chain' };
  return { ok: false, reason: 'untrusted' };
}

/**
 * @param {{ baseUrl: string, tlsFingerprint?: string|null, orgId: string }} input
 * @param {{ tlsConnect?: Function, egressDeps?: object, timeoutMs?: number }} [deps]
 * @returns {Promise<{ ok: true, host: string, port: number, verified_by: 'public_chain'|'pinned_fingerprint', fingerprint256: string }>}
 */
async function verifyBastionTls({ baseUrl, tlsFingerprint, orgId } = {}, deps = {}) {
  const origin = parseBastionBaseUrl(baseUrl);
  const pin = validPinOrEmpty(tlsFingerprint);
  if (pin === null) throw new BindingError('invalid_tls_fingerprint', 'The TLS fingerprint must be SHA-256 in colon hex (32 pairs, AA:BB:...)');
  const u = new URL(origin);
  const port = u.port ? Number(u.port) : 443;
  // The egress policy allows only 8006 or the port WRITTEN in base_url; write the effective port so a default 443 is
  // "the port in base_url" too, never any other.
  const explicit = `https://${u.hostname}:${port}`;
  let pinned;
  try {
    pinned = await assertOrgProxmoxEgress({ targetUrl: explicit, baseUrl: explicit, orgId }, deps.egressDeps || {});
  } catch (e) {
    const reason = e && e.code === 'egress_refused' && e.reason ? e.reason : 'the address could not be checked';
    throw new BindingError('egress_refused', `That Bastion URL is not allowed: ${reason}.`);
  }
  const host = pinned.host;
  const tlsConnect = deps.tlsConnect || tls.connect;
  const timeoutMs = deps.timeoutMs || TLS_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let settled = false;
    let sock;
    let timer = null;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch { /* already gone */ }
      fn(v);
    };
    try {
      sock = tlsConnect({
        host: pinned.address,
        port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false,
        timeout: timeoutMs,
      });
    } catch {
      return reject(new BindingError('connect_failed', 'Could not open a connection to the Bastion', 502));
    }
    timer = setTimeout(() => done(reject, new BindingError('timeout', `No TLS answer from the Bastion within ${Math.max(1, Math.round(timeoutMs / 1000))}s`, 504)), timeoutMs);
    if (timer.unref) timer.unref();
    sock.once('secureConnect', () => {
      let cert = null;
      try { cert = sock.getPeerCertificate(); } catch { cert = null; }
      const v = tlsVerdict({ pin, host, authorized: sock.authorized === true, cert });
      if (v.ok) return done(resolve, { ok: true, host, port, verified_by: v.verified_by, fingerprint256: cert.fingerprint256 });
      if (v.reason === 'no_certificate') return done(reject, new BindingError('tls_refused', 'The Bastion did not present a certificate, so it was not bound'));
      if (v.reason === 'pin_mismatch') return done(reject, new BindingError('tls_refused', 'The Bastion certificate does not match the pinned TLS fingerprint, so it was not bound. Check the fingerprint on the Bastion host.'));
      return done(reject, new BindingError('tls_refused', 'The Bastion certificate is not trusted: it does not chain to a public CA for this host name and no TLS fingerprint is pinned. Add the SHA-256 fingerprint to the vault credential (tls_fingerprint) to pin it.'));
    });
    sock.once('timeout', () => done(reject, new BindingError('timeout', `No TLS answer from the Bastion within ${Math.max(1, Math.round(timeoutMs / 1000))}s`, 504)));
    sock.once('error', (e) => done(reject, new BindingError('connect_failed', `Could not connect to the Bastion: ${(e && e.code) || 'network error'}`, 502)));
  });
}

module.exports = { BindingError, parseBastionBaseUrl, validPinOrEmpty, verifyBastionTls, tlsVerdict, TLS_TIMEOUT_MS };
