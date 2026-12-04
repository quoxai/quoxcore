/**
 * monitoringEgressPolicy.js (quox#1061)
 *
 * Egress policy for ORG-supplied monitoring integration URLs (today:
 * ALERTMANAGER_URL). An org member who can `quox settings set` must not be
 * able to aim the collector's server-side fetch at the collector's own
 * internals (cross-tenant SSRF).
 *
 * The collector's general guard (securityDomainVerification.assertSafeEgressHost)
 * also blocks RFC1918, which would make a LAN Alertmanager (the normal case)
 * impossible. This policy keeps the same shape (resolve DNS once, check
 * EVERY resolved address, refuse on any failure) but with a monitoring
 * deny list:
 *   - scheme other than http/https, or embedded credentials
 *   - loopback (127/8, ::1), unspecified (0/8, ::), link-local incl. cloud
 *     metadata (169.254/16, fe80::/10), multicast/reserved (224/4+, ff00::/8),
 *     IPv4-mapped forms of all of these
 *   - localhost / *.localhost, docker/cloud internal names, and the Quox
 *     stack's own compose service names and quox-* container names
 * RFC1918, CGNAT and IPv6 ULA stay ALLOWED, after the deny list.
 *
 * Instance-scope and env values are owner/operator controlled and are NOT
 * run through this policy.
 *
 * Residual: the use-time check resolves DNS, then fetch() resolves again.
 * A rebinding window between the two remains (no connection pinning
 * without a declared undici dependency); redirects are not followed.
 */

'use strict';

const net = require('net');
const dns = require('dns').promises;

// The deny list lives ONCE in services/shared/proxmoxOrgEgress.cjs (HYPERION-NEXT P12, FND_01M84BENW7502ADPTHA2A33C5G):
// the org Proxmox egress policy in both collector and auth uses the same list. Behaviour here is unchanged.
function loadShared() {
  const errors = [];
  for (const p of ['../../shared/proxmoxOrgEgress.cjs', '../services-shared/proxmoxOrgEgress.cjs']) {
    try { return require(p); } catch (e) { if (e && e.code === 'MODULE_NOT_FOUND') errors.push(p); else throw e; }
  }
  throw new Error(`monitoringEgressPolicy: shared module not found (tried ${errors.join(', ')})`);
}
const { isDeniedIp, isDeniedHostname, mappedV4, hostOf } = loadShared();

/**
 * Synchronous literal check (set time and the first step of use time).
 * @returns {string|null} refusal reason, or null when the literal is acceptable
 */
function orgMonitoringUrlRefusal(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl).trim()); } catch { return 'not a valid URL'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'only http or https is allowed';
  if (u.username || u.password) return 'embedded credentials are not allowed';
  const host = hostOf(u);
  if (!host) return 'URL has no host';
  if (net.isIP(host)) {
    return isDeniedIp(host) ? `blocked address ${host} (loopback, link-local, metadata or unspecified)` : null;
  }
  if (isDeniedHostname(host)) return `blocked host ${host} (internal service or localhost)`;
  return null;
}

/**
 * Use-time check: literal check, then resolve DNS once and check every
 * resolved address. Throws with a plain reason on refusal.
 */
async function assertOrgMonitoringUrlSafe(rawUrl, deps = {}) {
  const literal = orgMonitoringUrlRefusal(rawUrl);
  if (literal) throw new Error(literal);
  const host = hostOf(new URL(String(rawUrl).trim()));
  if (net.isIP(host)) return { ips: [host] };
  const resolver = deps.resolver || dns;
  let ips;
  try {
    ips = (await resolver.lookup(host, { all: true })).map((r) => r.address);
  } catch {
    throw new Error(`could not resolve ${host}`);
  }
  if (!ips.length) throw new Error(`could not resolve ${host}`);
  for (const ip of ips) {
    if (isDeniedIp(ip)) throw new Error(`blocked host ${host} resolves to ${ip} (loopback, link-local, metadata or unspecified)`);
  }
  return { ips };
}

// HYPERION-NEXT P12 (FND_01M84ACSM41ZHF4WM97ZFN3ENW): lib/proxmoxEgressPolicy.js reuses the same deny list
// (isDeniedIp, isDeniedHostname, mappedV4, hostOf). Exported only; the Alertmanager behaviour is unchanged.
module.exports = { orgMonitoringUrlRefusal, assertOrgMonitoringUrlSafe, isDeniedIp, isDeniedHostname, mappedV4, hostOf };
