'use strict';
/**
 * WAZ-1: direct HTTPS transport to the Wazuh indexer, for installs where the indexer is reachable from the collector.
 * Basic auth goes in a header on the TLS socket: the secret is never in argv, a log line, Bastion's audit trail,
 * an AEE payload or an HTTP response. TLS verifies by default; a pinned CA is honoured; `insecure` is an explicit
 * per-credential flag and nothing else turns verification off.
 * SSRF: the indexer is a LAN target by nature (like the vault's lanAllowed types), so private ranges are allowed,
 * but loopback (the collector's own services), link-local/metadata, unspecified and multicast are refused.
 */
const https = require('https');
const dns = require('node:dns/promises');
const net = require('node:net');

const INDEXES = new Set(['wazuh-alerts-*', 'wazuh-states-vulnerabilities-*']);
const TIMEOUT_MS = 10000;

function ipBlocked(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
  }
  const l = String(ip).toLowerCase();
  if (l === '::' || l === '::1' || /^fe[89ab]/.test(l) || /^ff/.test(l)) return true;
  const m = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return m ? ipBlocked(m[1]) : false;
}

async function assertLanSafeHost(host, lookup = dns.lookup) {
  const h = String(host).replace(/^\[|\]$/g, '');
  const addrs = net.isIP(h) ? [{ address: h }] : await lookup(h, { all: true });
  if (!addrs.length) throw Object.assign(new Error('indexer host did not resolve'), { code: 'wazuh_indexer_blocked_egress' });
  for (const a of addrs) {
    if (ipBlocked(a.address)) throw Object.assign(new Error('indexer host resolves to a blocked address (loopback, link-local or reserved)'), { code: 'wazuh_indexer_blocked_egress' });
  }
}

/** One indexer search over HTTPS. Returns { ok, json } or { ok:false, error, detail }; detail never carries a secret. */
async function runDirectIndexerQuery({ index, body, conn, request = https.request, lookup }) {
  if (!INDEXES.has(index)) return { ok: false, error: 'wazuh_bad_query', detail: `index not allowed: ${index}` };
  let parsed;
  try { parsed = JSON.parse(body); } catch { return { ok: false, error: 'wazuh_bad_query', detail: 'search body must be JSON' }; }
  let u;
  try { u = new URL(conn.indexerUrl); } catch { return { ok: false, error: 'wazuh_indexer_bad_url', detail: 'indexer_url is not a valid URL' }; }
  if (u.protocol !== 'https:') return { ok: false, error: 'wazuh_indexer_bad_url', detail: 'indexer_url must be https' };
  if (!conn.password) return { ok: false, error: 'wazuh_indexer_credential_missing', detail: 'indexer_password is not set in the Wazuh vault entry.' };
  try { await assertLanSafeHost(u.hostname, lookup); } catch (e) {
    return { ok: false, error: e.code || 'wazuh_indexer_unreachable', detail: e.message };
  }
  const payload = JSON.stringify(parsed);
  const opts = {
    method: 'POST', hostname: u.hostname, port: u.port || 443, path: `/${index}/_search`,
    headers: {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
      Authorization: `Basic ${Buffer.from(`${conn.user}:${conn.password}`).toString('base64')}`,
    },
    rejectUnauthorized: !conn.insecure,
    timeout: TIMEOUT_MS,
  };
  if (conn.ca) opts.ca = conn.ca;
  return new Promise((resolve) => {
    const req = request(opts, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 20e6) req.destroy(new Error('response too large')); });
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) return resolve({ ok: false, error: 'wazuh_indexer_auth_failed', detail: `The indexer refused the credential (${res.statusCode}).` });
        if (res.statusCode < 200 || res.statusCode >= 300) return resolve({ ok: false, error: 'wazuh_exec_failed', detail: `The indexer answered ${res.statusCode}.` });
        try { resolve({ ok: true, json: JSON.parse(data) }); } catch { resolve({ ok: false, error: 'wazuh_parse_error', detail: 'The indexer answer was not JSON.' }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    // err.message can name host/port/TLS reason, never the Authorization header.
    req.on('error', (e) => resolve({ ok: false, error: 'wazuh_indexer_unreachable', detail: `Indexer request failed: ${String(e.message).slice(0, 120)}` }));
    req.end(payload);
  });
}

/**
 * Pick the transport. direct: needs indexer_url. host: Bastion exec. auto: direct when indexer_url is set and
 * the direct call reaches the indexer (a network-level failure only falls back to host; an auth failure does not).
 */
async function runIndexerRead({ index, body, conn, wazuhHost, callBastion, listAgents, resolveHost, orgId, deps = {} }) {
  const direct = deps.runDirectIndexerQuery || runDirectIndexerQuery;
  const host = deps.runIndexerQuery || require('./wazuhIndexerExec.js').runIndexerQuery;
  const viaHost = () => host({ index, body, wazuhHost, callBastion, listAgents, resolveHost, orgId, operatorVerdict: deps.operatorVerdict });
  const t = conn.transport || 'auto';
  if (t === 'host') return viaHost();
  if (t === 'direct') {
    if (!conn.indexerUrl) return { ok: false, error: 'wazuh_indexer_bad_url', detail: 'indexer_transport is direct but indexer_url is not set in the Wazuh vault entry.' };
    return direct({ index, body, conn });
  }
  if (!conn.indexerUrl) return viaHost();
  const r = await direct({ index, body, conn });
  if (r.ok || !['wazuh_indexer_unreachable', 'wazuh_indexer_blocked_egress'].includes(r.error)) return r;
  return viaHost();
}

module.exports = { runDirectIndexerQuery, runIndexerRead, assertLanSafeHost, ipBlocked };
