'use strict';
/**
 * Direct TLS certificate probe from the collector (TOOL-FAILS, 2026-10-30).
 * ssl_certificates / security_certificate_check used to go only through Bastion SSH from a named fleet host, so
 * "what is the cert on quox.ai" failed on any fleet that does not know that host. A public hostname can be checked
 * with a plain TLS handshake from here: no SSH, no shell. Egress is public-only (assertSafeEgressHost).
 * The result says checked_from: 'collector' so nobody mistakes it for a fleet-host view.
 */
const tls = require('node:tls');

const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function summarise(cert, domain) {
  const out = { domain, checked_from: 'collector' };
  if (cert.valid_from) out.notBefore = cert.valid_from;
  if (cert.valid_to) {
    out.notAfter = cert.valid_to;
    const days = Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000);
    out.daysUntilExpiry = days;
    out.expired = days < 0;
    out.expiringSoon = days >= 0 && days < 30;
  }
  if (cert.subject) out.subject = Object.entries(cert.subject).map(([k, v]) => `${k}=${v}`).join(', ');
  if (cert.issuer) out.issuer = Object.entries(cert.issuer).map(([k, v]) => `${k}=${v}`).join(', ');
  return out;
}

/** @returns {Promise<{success:boolean, certificate?:object, error?:string, message?:string}>} */
async function probeTls(domain, { port = 443, timeoutMs = 8000, connect = tls.connect, assertSafe, resolver } = {}) {
  const host = String(domain || '').trim();
  if (!HOSTNAME_RE.test(host)) return { success: false, error: 'invalid_domain', message: 'domain must be a plain hostname' };
  let vetted;
  try {
    // Resolve ONCE, vet every answer, then connect to the vetted address (no second DNS lookup: rebinding TOCTOU).
    const checked = await (assertSafe || require('./securityDomainVerification.js').assertSafeEgressHost)(host, resolver ? { resolver } : {});
    vetted = checked && Array.isArray(checked.ips) && checked.ips[0];
    if (!vetted) throw new Error('no_vetted_address');
  } catch (e) {
    return { success: false, error: 'blocked_egress', message: `Not probed: ${e.message}` };
  }
  return await new Promise((resolve) => {
    let done = false;
    let sock;
    const finish = (r) => { if (!done) { done = true; try { sock && sock.destroy(); } catch { /* closed */ } resolve(r); } };
    try {
      // rejectUnauthorized false: we report the certificate, including an expired or untrusted one.
      sock = connect({ host: vetted, port, servername: host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
        const cert = sock.getPeerCertificate();
        if (!cert || !cert.valid_to) return finish({ success: false, error: 'no_certificate', message: `${host}:${port} presented no certificate` });
        finish({ success: true, certificate: summarise(cert, host) });
      });
    } catch (e) {
      return finish({ success: false, error: 'tls_connect_failed', message: `Could not connect to ${host}:${port}: ${e.message}` });
    }
    sock.on('timeout', () => finish({ success: false, error: 'tls_timeout', message: `${host}:${port} did not answer within ${timeoutMs}ms` }));
    sock.on('error', (e) => finish({ success: false, error: 'tls_connect_failed', message: `Could not connect to ${host}:${port}: ${e.message}` }));
  });
}

module.exports = { probeTls, HOSTNAME_RE };
