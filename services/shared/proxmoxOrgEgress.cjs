/**
 * proxmoxOrgEgress.cjs (HYPERION-NEXT P12; FND_01M84ACSM41ZHF4WM97ZFN3ENW collector side,
 * FND_01M84BENW7502ADPTHA2A33C5G auth side)
 *
 * THE ONE egress policy for an ORG-supplied Proxmox connection (vault integration type `proxmox`:
 * base_url / token_id / token_secret / tls_fingerprint). Both services use it:
 *   - collector: lib/proxmoxEgressPolicy.js is a thin wrapper (instance settings via configResolver);
 *   - auth: services/integrationHealthService.js testConnection('proxmox') for a non-operator org
 *     (settings via instance_config then env).
 * Pure: no collector or auth dependency. Settings are passed in.
 *
 * Rules (all must pass, any failure is a refusal):
 *   1. https only; no embedded credentials (user:pass@) in the base URL or the request URL.
 *   2. The request host is the base URL host (a request can never be re-aimed at another host).
 *   3. Port: 8006, or exactly the port WRITTEN in the stored base_url. Nothing else (an unwritten
 *      https port means 443, which is refused unless base_url says :443).
 *   4. Deny list (shared with the collector's monitoring egress policy, quox#1061): loopback,
 *      unspecified, link-local incl. 169.254.169.254 metadata, multicast/reserved, IPv4-mapped forms,
 *      localhost / *.localhost, docker/cloud internal names, Quox compose service names, quox-* names.
 *      RFC1918, CGNAT and ULA stay allowed in general.
 *   5. Instance infra denylist PROXMOX_ORG_INFRA_CIDRS: comma-separated IPv4/IPv6 CIDRs (a bare
 *      address counts as /32 or /128). Default when unset: the empty list. Malformed = refuse every
 *      org connection (fail closed).
 *   6. Per-org exceptions: the UNION of two sources, exact host:port inside the infra CIDRs for that org
 *      only, never lifting rules 1 to 4:
 *        a. the env SEED PROXMOX_ORG_INFRA_EXCEPTIONS, JSON {"<orgId>": ["host:port", ...]} (operator
 *           bootstrap; malformed JSON = no env exceptions, fail closed);
 *        b. the instance-admin SETTING (the collector's exceptions store, `quox admin egress exceptions
 *           add|remove`), passed in as settings.storeExceptions(orgId) (sync or async). It is read lazily,
 *           only when an address is inside the infra CIDRs and the env seed does not already except it. A
 *           store that cannot be read contributes NO exceptions (fail closed) and settings.onStoreError is
 *           told, so the caller can log and count it.
 *   7. DNS: resolved ONCE, EVERY address checked, refused when resolution fails or returns nothing.
 *      The returned `lookup` pins the connection to the first checked address (no rebinding); the
 *      hostname stays the SNI / Host, so TLS fingerprint pinning works unchanged.
 *
 * A refusal is an Error with code 'egress_refused', a plain reason, noBastionFallback = true, and
 * never the token or the URL.
 */

'use strict';

const net = require('net');
const dns = require('dns').promises;

const INFRA_CIDRS_KEY = 'PROXMOX_ORG_INFRA_CIDRS';
const INFRA_EXCEPTIONS_KEY = 'PROXMOX_ORG_INFRA_EXCEPTIONS';
const PVE_DEFAULT_PORT = 8006;

// ---------------------------------------------------------------------------
// Deny list (moved here from services/collector/lib/monitoringEgressPolicy.js, which re-exports it)
// ---------------------------------------------------------------------------
const DENIED_HOSTNAMES = new Set([
  'localhost',
  'host.docker.internal', 'gateway.docker.internal', 'metadata.google.internal', 'metadata',
  // Quox compose service names (docker-compose*.yml)
  'dashboard', 'auth', 'files', 'collector', 'tasks', 'repobrain', 'orchestrator', 'memory',
  'quoxbrain', 'qlarity', 'quoxplan', 'quoxsignal', 'quoxseo', 'qdrant', 'postgres',
  'quoxflow', 'powers-host', 'screencap', 'synapse', 'matrix', 'redis',
]);

function ipv4Denied(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0) return true;               // 0/8 unspecified
  if (a === 127) return true;             // loopback
  if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 metadata
  if (a >= 224) return true;              // multicast + reserved + broadcast
  return false;
}

function mappedV4(lower) {
  if (lower.includes('.')) {
    const v4 = lower.slice(lower.lastIndexOf(':') + 1);
    return net.isIP(v4) === 4 ? v4 : null;
  }
  const m = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (m) {
    const hi = parseInt(m[1], 16);
    const lo = parseInt(m[2], 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return null;
}

function ipv6Denied(ip) {
  const lower = ip.toLowerCase();
  const v4 = mappedV4(lower);
  if (v4) return ipv4Denied(v4);
  if (lower === '::1' || lower === '::') return true;
  if (/^fe[89ab]/.test(lower)) return true; // fe80::/10 link-local
  if (lower.startsWith('ff')) return true;  // multicast
  return false;
}

function isDeniedIp(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) return ipv4Denied(ip);
  if (fam === 6) return ipv6Denied(ip);
  return true;
}

function hostOf(u) {
  // URL keeps IPv6 literals bracketed; strip for net.isIP.
  return u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
}

function isDeniedHostname(host) {
  if (DENIED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost')) return true;
  if (host.startsWith('quox-')) return true; // quox-* container / compose-project names
  return false;
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------
function refused(reason) {
  const e = new Error(`Proxmox connection refused by the egress policy: ${reason}`);
  e.code = 'egress_refused';
  e.reason = reason;
  e.noBastionFallback = true;
  return e;
}

/** The port literally written in the URL string, or null (URL() drops a default :443). */
function writtenPort(rawUrl) {
  const m = String(rawUrl).trim().match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?(\[[^\]]*\]|[^/?#:]*):(\d+)(?:[/?#]|$)/i);
  return m ? Number(m[2]) : null;
}

function effectivePort(u) {
  if (u.port) return Number(u.port);
  return u.protocol === 'https:' ? 443 : 80;
}

/**
 * Parse PROXMOX_ORG_INFRA_CIDRS into a net.BlockList.
 * @returns {{ list: net.BlockList, count: number }}
 * @throws egress_refused on any malformed entry (fail closed)
 */
function parseInfraCidrs(raw) {
  const list = new net.BlockList();
  let count = 0;
  for (const part of String(raw || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, prefixRaw, extra] = part.split('/');
    const fam = net.isIP(addr);
    const max = fam === 4 ? 32 : 128;
    const prefix = prefixRaw === undefined ? max : (/^[0-9]{1,3}$/.test(prefixRaw) ? Number(prefixRaw) : NaN);
    if (!fam || extra !== undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw refused(`the instance setting ${INFRA_CIDRS_KEY} is malformed, so no organisation Proxmox connection is allowed until an instance admin fixes it`);
    }
    list.addSubnet(addr, prefix, fam === 4 ? 'ipv4' : 'ipv6');
    count++;
  }
  return { list, count };
}

function inInfra(infra, ip) {
  if (!infra.count) return false;
  const fam = net.isIP(ip);
  if (fam === 4) return infra.list.check(ip, 'ipv4');
  if (fam === 6) {
    const v4 = mappedV4(ip.toLowerCase());
    if (v4 && infra.list.check(v4, 'ipv4')) return true;
    return infra.list.check(ip, 'ipv6');
  }
  return true;
}

/** Exact host:port entries for one org; malformed JSON or shape = none (fail closed). */
function exceptionsFor(raw, orgId) {
  if (!orgId || !raw || !String(raw).trim()) return new Set();
  let obj;
  try { obj = JSON.parse(String(raw)); } catch { return new Set(); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return new Set();
  if (!Object.prototype.hasOwnProperty.call(obj, orgId)) return new Set();
  const arr = obj[orgId];
  if (!Array.isArray(arr)) return new Set();
  return new Set(arr.filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase()));
}

/**
 * Strictly parse one exception "host:port". Host: an IPv4 literal, a bracketed IPv6 literal, or a DNS
 * hostname (labels of a-z, 0-9 and -, not starting or ending with -, up to 253 characters). Port: 1 to
 * 65535, digits only. Returns the normalised key the policy matches on (lowercase, IPv6 bracketed, the
 * same shape as the request's host:port), or null when it is not exactly that.
 * @returns {{ host: string, port: number, key: string }|null}
 */
function parseHostPort(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > 300 || /[\s/@?#]/.test(s)) return null;
  let host; let portRaw;
  const v6 = s.match(/^\[([0-9a-f:.]+)\]:([0-9]{1,5})$/);
  if (v6) {
    if (net.isIP(v6[1]) !== 6) return null;
    // Canonical compressed form, the same one URL() gives the request host (2001:DB8:0::5 -> 2001:db8::5).
    try { host = hostOf(new URL(`https://[${v6[1]}]/`)); } catch { return null; }
    portRaw = v6[2];
  } else {
    const m = s.match(/^([^:\[\]]+):([0-9]{1,5})$/);
    if (!m) return null;
    host = m[1].replace(/\.$/, ''); portRaw = m[2];
    if (net.isIP(host) !== 4) {
      if (/^[0-9.]+$/.test(host)) return null; // looks numeric but is not a valid IPv4 literal
      if (host.length > 253) return null;
      const labels = host.split('.');
      if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
    }
  }
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const key = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  return { host, port, key };
}

/** Every env-seed entry as rows { org_id, host_port } (for a list surface). Malformed JSON = none. */
function envExceptionRows(raw) {
  if (!raw || !String(raw).trim()) return [];
  let obj;
  try { obj = JSON.parse(String(raw)); } catch { return []; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const rows = [];
  for (const orgId of Object.keys(obj).sort()) {
    if (!Array.isArray(obj[orgId])) continue;
    for (const x of obj[orgId]) {
      if (typeof x === 'string' && x.trim()) rows.push({ org_id: orgId, host_port: x.trim().toLowerCase() });
    }
  }
  return rows;
}

function pinnedLookup(address, family) {
  return function lookupPinned(_hostname, options, cb) {
    const callback = typeof options === 'function' ? options : cb;
    const o = typeof options === 'function' ? {} : (options || {});
    if (o.all) return process.nextTick(() => callback(null, [{ address, family }]));
    return process.nextTick(() => callback(null, address, family));
  };
}

/** A setting is a string value, or a getter called lazily (only once the URL checks have passed). */
function settingValue(v) {
  const out = typeof v === 'function' ? v() : v;
  return typeof out === 'string' ? out : '';
}

/**
 * Check one request to an org-supplied Proxmox connection. Method agnostic: it only looks at where the
 * request goes.
 *
 * @param {{ targetUrl: string, baseUrl: string, orgId: string }} req
 * @param {{ cidrs?: string|(() => string), exceptions?: string|(() => string), isOperator?: boolean,
 *           resolver?: { lookup: Function }, storeExceptions?: (orgId: string) => string[]|Promise<string[]>,
 *           onStoreError?: (err: Error) => void }} [settings]
 *   isOperator === true: the instance operator's own connection, not subject to the policy; returns
 *   { operator: true } without checking or resolving anything.
 * @returns {Promise<{ host: string, port: number, address: string, family: 4|6, addresses: string[], lookup: Function }|{ operator: true }>}
 * @throws {Error} code 'egress_refused'
 */
async function assertOrgProxmoxEgress({ targetUrl, baseUrl, orgId } = {}, settings = {}) {
  if (settings.isOperator === true) return { operator: true };

  let base; let target;
  try { base = new URL(String(baseUrl).trim()); } catch { throw refused('the stored base URL is not a valid URL'); }
  try { target = new URL(String(targetUrl).trim()); } catch { throw refused('the request URL is not a valid URL'); }

  if (base.protocol !== 'https:' || target.protocol !== 'https:') throw refused('only https is allowed');
  if (base.username || base.password || target.username || target.password) throw refused('embedded credentials are not allowed');

  const host = hostOf(base);
  if (!host) throw refused('the base URL has no host');
  if (hostOf(target) !== host) throw refused('the request host is not the stored base URL host');

  const port = effectivePort(target);
  const written = writtenPort(baseUrl);
  if (port !== PVE_DEFAULT_PORT && port !== written) {
    throw refused(`port ${port} is not allowed (only ${PVE_DEFAULT_PORT}, or the port written in the stored base URL)`);
  }

  const isLiteral = net.isIP(host) !== 0;
  if (isLiteral) {
    if (isDeniedIp(host)) throw refused(`blocked address ${host} (loopback, link-local, metadata, multicast or unspecified)`);
  } else if (isDeniedHostname(host)) {
    throw refused(`blocked host ${host} (internal service or localhost)`);
  }

  let cidrsRaw; let excRaw;
  try { cidrsRaw = settingValue(settings.cidrs); } catch { throw refused(`the instance setting ${INFRA_CIDRS_KEY} could not be read`); }
  try { excRaw = settingValue(settings.exceptions); } catch { excRaw = ''; }
  const infra = parseInfraCidrs(cidrsRaw);
  const hostKey = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
  let excepted = exceptionsFor(excRaw, orgId).has(hostKey);
  // The store (instance-admin setting) is read lazily: only when an address is inside the infra CIDRs and the
  // env seed has not already excepted this host:port. Unreadable = contributes nothing (fail closed).
  let storeChecked = false;
  const exceptedByStore = async () => {
    if (storeChecked || typeof settings.storeExceptions !== 'function' || !orgId) return excepted;
    storeChecked = true;
    try {
      const list = await settings.storeExceptions(orgId);
      if (!Array.isArray(list)) throw new Error('the exceptions store answered something that is not a list');
      excepted = list.some((x) => typeof x === 'string' && x.trim().toLowerCase() === hostKey);
    } catch (err) {
      if (typeof settings.onStoreError === 'function') {
        try { settings.onStoreError(err); } catch { /* the reporter must never widen the policy */ }
      }
    }
    return excepted;
  };

  let addresses;
  if (isLiteral) {
    addresses = [host];
  } else {
    const resolver = settings.resolver || dns;
    try {
      addresses = (await resolver.lookup(host, { all: true })).map((r) => r && r.address).filter(Boolean);
    } catch {
      throw refused(`could not resolve ${host}`);
    }
    if (!addresses.length) throw refused(`could not resolve ${host}`);
  }

  for (const ip of addresses) {
    if (!net.isIP(ip) || isDeniedIp(ip)) {
      throw refused(`blocked host ${host} resolves to ${ip} (loopback, link-local, metadata, multicast or unspecified)`);
    }
    if (inInfra(infra, ip) && !excepted && !(await exceptedByStore())) {
      throw refused(`${host} resolves to ${ip}, inside this instance's own infrastructure (${INFRA_CIDRS_KEY}); only an instance admin can grant an organisation an exception`);
    }
  }

  const address = addresses[0];
  const family = net.isIP(address);
  return { host, port, address, family, addresses, lookup: pinnedLookup(address, family) };
}

module.exports = {
  assertOrgProxmoxEgress,
  INFRA_CIDRS_KEY,
  INFRA_EXCEPTIONS_KEY,
  PVE_DEFAULT_PORT,
  isDeniedIp,
  isDeniedHostname,
  mappedV4,
  hostOf,
  parseHostPort,
  envExceptionRows,
  _internals: { writtenPort, parseInfraCidrs, exceptionsFor, refused },
};
