/**
 * "Kuma tells you it is down; Quox tells you why." (NQ-KUMA P5)
 *
 * When a Kuma incident opens, VIGIL diagnoses it, deterministically (no LLM):
 *
 *  1. OUTSIDE-IN, always available, no host access: DNS resolve, TCP connect, HTTP(S) GET (status,
 *     latency, redirect target), TLS certificate expiry, and for keyword monitors whether the keyword
 *     is present. Every probe goes through the collector's egress policy (loopback/link-local/metadata/
 *     docker/own-network addresses are never probed; RFC1918/CGNAT only when the instance gate
 *     allow_lan_integration_targets is on, the same gate the vault honours) and connects to the ONE
 *     address that was vetted (no second DNS lookup), so a rebinding answer cannot redirect it.
 *  2. INSIDE, only when the target maps to a managed fleet host (Bastion registry: host id, host IP, or
 *     an IP the target resolved to): a fixed set of read-only commands, run through the SAME governed
 *     boundary agents use, the `ssh_exec` tool via executeTool as VIGIL (`beacon`). Every command is
 *     checked against the shared fleet read-only allowlist first; one that is not on it is never sent
 *     (that would file an approval nobody asked for). If the boundary still answers "needs approval" or
 *     refuses, the inside half is recorded as such and the diagnosis stays outside-in. Never a parallel
 *     ssh client.
 *  3. A deterministic verdict + one plain sentence from the evidence.
 *
 * Journal and command output is scrubbed (house redactor + extras), truncated, and only a few parsed
 * lines are kept. The AEE envelope carries the verdict and check NAMES, never raw output.
 *
 * Every check returns { name, ok, detail, ms } (+ internal `facts` for the verdict).
 */

'use strict';

const dnsPromises = require('dns').promises;
const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');

const { orgMonitoringUrlRefusal } = require('../monitoringEgressPolicy');
const { alwaysDeniedIpReason, interfaceCidrs, isPrivateIp, isSingleLabelHost } = require('../agentFetchEgressPolicy');
const { redactSensitive } = require('../contentRedactor');

const DNS_TIMEOUT_MS = 5000;
const TCP_TIMEOUT_MS = 5000;
const HTTP_TIMEOUT_MS = 10000;
const TLS_TIMEOUT_MS = 5000;
const INSIDE_TIMEOUT_MS = 20000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_DETAIL = 220;
const MAX_LINES_KEPT = 6;
const DISK_FULL_PCT = 95;
const TLS_WARN_DAYS = 14;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const clip = (v, n = MAX_DETAIL) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n));
function withTimeout(p, ms, label) {
  let t;
  const timer = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(`${label} timed out after ${ms}ms`), { code: 'ETIMEDOUT' })), ms); });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

/** House scrubber plus the shapes the redactor does not know: token/authorization pairs, URL userinfo, long hex/base64 blobs. */
function scrubLine(line, max = 180) {
  let t = redactSensitive(String(line == null ? '' : line));
  t = t.replace(/\b(token|passwd|pwd|authorization|auth|cookie|session|credential)s?\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
  t = t.replace(/\/\/[^/@\s]+@/g, '//[REDACTED]@');
  t = t.replace(/\b[A-Fa-f0-9]{32,}\b/g, '[REDACTED:hex]');
  t = t.replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[REDACTED:blob]');
  return clip(t, max);
}

function done(name, ok, detail, startedAt, facts) {
  return { name, ok: !!ok, detail: clip(detail), ms: Math.max(0, Date.now() - startedAt), ...(facts ? { facts } : {}) };
}

// ---------------------------------------------------------------------------
// Target parsing
// ---------------------------------------------------------------------------

/**
 * Incident target (what the hook stored) + monitor type -> what to probe.
 * { host, port, scheme: 'http'|'https'|null, url|null, kind: 'http'|'keyword'|'port'|'host' }
 */
function parseTarget(target, monitorType, keyword) {
  const raw = clip(target, 300);
  if (!raw) return null;
  const type = String(monitorType || '').toLowerCase();
  let host = ''; let port = null; let scheme = null; let url = null;
  if (/^https?:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return null; }
    scheme = u.protocol === 'https:' ? 'https' : 'http';
    host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
    port = u.port ? Number(u.port) : (scheme === 'https' ? 443 : 80);
    url = `${scheme}://${u.host}${u.pathname || '/'}${u.search || ''}`;
  } else {
    const m = raw.match(/^\[([^\]]+)\](?::(\d{1,5}))?$/) || raw.match(/^([^:]+)(?::(\d{1,5}))?$/);
    if (!m) return null;
    host = m[1].toLowerCase().replace(/\.$/, '');
    port = m[2] ? Number(m[2]) : null;
  }
  if (!host) return null;
  let kind = 'host';
  if (url) kind = (type === 'keyword' || (keyword && type !== 'http' && type !== 'json-query')) ? 'keyword' : 'http';
  else if (port) kind = 'port';
  return { host, port, scheme, url, kind, keyword: kind === 'keyword' ? String(keyword || '') : '' };
}

// ---------------------------------------------------------------------------
// Default probes (real sockets). Each takes an ALREADY-VETTED address.
// ---------------------------------------------------------------------------

const defaultProbes = {
  async dnsLookup(host) {
    const rows = await withTimeout(dnsPromises.lookup(host, { all: true }), DNS_TIMEOUT_MS, `DNS lookup of ${host}`);
    return rows.map((r) => r.address);
  },

  /** -> { connected:true } | throws with .code (ECONNREFUSED, ETIMEDOUT, EHOSTUNREACH ...) */
  tcpConnect(address, port) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: address, port });
      const fail = (err) => { s.destroy(); reject(err); };
      s.setTimeout(TCP_TIMEOUT_MS, () => fail(Object.assign(new Error(`TCP connect to port ${port} timed out after ${TCP_TIMEOUT_MS}ms`), { code: 'ETIMEDOUT' })));
      s.once('error', fail);
      s.once('connect', () => { s.destroy(); resolve({ connected: true }); });
    });
  },

  /** Certificate facts for host:port, connecting to `address`. rejectUnauthorized:false so an EXPIRED cert is reported, not refused. */
  tlsProbe(address, port, servername) {
    return new Promise((resolve, reject) => {
      const s = tls.connect({ host: address, port, servername: net.isIP(servername) ? undefined : servername, rejectUnauthorized: false });
      const fail = (err) => { s.destroy(); reject(err); };
      s.setTimeout(TLS_TIMEOUT_MS, () => fail(Object.assign(new Error(`TLS handshake timed out after ${TLS_TIMEOUT_MS}ms`), { code: 'ETIMEDOUT' })));
      s.once('error', fail);
      s.once('secureConnect', () => {
        const cert = s.getPeerCertificate();
        const validTo = cert && cert.valid_to ? Date.parse(cert.valid_to) : NaN;
        const out = { valid_to: Number.isFinite(validTo) ? new Date(validTo).toISOString() : null, authorized: !!s.authorized, authError: s.authorizationError ? String(s.authorizationError) : null };
        s.destroy();
        resolve(out);
      });
    });
  },

  /** One GET, no redirect following. -> { status, location, ms, body } (body capped, only used for the keyword test). */
  httpGet({ scheme, address, port, host, path, wantBody }) {
    return new Promise((resolve, reject) => {
      const mod = scheme === 'https' ? https : http;
      const started = Date.now();
      const req = mod.request({
        host: address, port, path: path || '/', method: 'GET', timeout: HTTP_TIMEOUT_MS,
        headers: { Host: host, 'User-Agent': 'QuoxVigil-Diagnose/1', Accept: '*/*' },
        servername: scheme === 'https' && !net.isIP(host) ? host : undefined,
        rejectUnauthorized: false,
      }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (c) => {
          if (!wantBody) return;
          size += c.length;
          if (size <= MAX_BODY_BYTES) chunks.push(c);
        });
        const finish = () => resolve({ status: res.statusCode, location: res.headers.location || null, ms: Date.now() - started, body: wantBody ? Buffer.concat(chunks).toString('utf8') : '' });
        res.on('end', finish);
        res.on('error', reject);
        if (!wantBody) { res.resume(); }
      });
      req.on('timeout', () => req.destroy(Object.assign(new Error(`HTTP request timed out after ${HTTP_TIMEOUT_MS}ms`), { code: 'ETIMEDOUT' })));
      req.on('error', reject);
      req.end();
    });
  },
};

// ---------------------------------------------------------------------------
// LAN gate (same instance gate the vault honours: allow_lan_integration_targets)
// ---------------------------------------------------------------------------

let _lanCache = { value: false, expires: 0 };
async function defaultLanAllowed() {
  if (_lanCache.expires > Date.now()) return _lanCache.value;
  try {
    const base = process.env.AUTH_SERVICE_URL || 'http://auth:3101';
    const res = await fetch(`${base}/api/internal/instance/lan-targets`, {
      headers: { 'x-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return false; // fail closed, do not cache a failure
    const body = await res.json();
    _lanCache = { value: body && body.enabled === true, expires: Date.now() + 60000 };
    return _lanCache.value;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Outside-in checks
// ---------------------------------------------------------------------------

/**
 * Vet a host and return { checks, address } where address is the ONE vetted IP to connect to (or null).
 */
async function resolveAndVet(host, deps) {
  const checks = [];
  const t0 = Date.now();
  const literal = orgMonitoringUrlRefusal(`http://${net.isIP(host) === 6 ? `[${host}]` : host}`);
  if (literal || (isSingleLabelHost(host) && !net.isIP(host))) {
    checks.push(done('egress', false, `not probed: ${literal || `${host} is an internal single-label name`}`, t0, { blocked: true }));
    return { checks, address: null, ips: [] };
  }
  let ips;
  if (net.isIP(host)) {
    ips = [host];
  } else {
    try {
      ips = await (deps.probes.dnsLookup)(host);
    } catch (err) {
      const code = err && err.code;
      if (code === 'ETIMEDOUT') checks.push(done('dns', false, `DNS lookup of ${host} timed out`, t0, { dns: 'timeout' }));
      else checks.push(done('dns', false, `${host} does not resolve (${clip(code || (err && err.message), 60)})`, t0, { dns: 'fail' }));
      return { checks, address: null, ips: [] };
    }
    if (!ips || !ips.length) {
      checks.push(done('dns', false, `${host} resolved to no addresses`, t0, { dns: 'fail' }));
      return { checks, address: null, ips: [] };
    }
    checks.push(done('dns', true, `${host} -> ${ips.slice(0, 4).join(', ')}`, t0, { dns: 'ok' }));
  }
  const lan = await deps.lanAllowed();
  const own = deps.ownCidrs();
  let address = null; const refusals = [];
  for (const ip of ips) {
    const denied = alwaysDeniedIpReason(ip, own);
    if (denied) { refusals.push(denied); continue; }
    if (isPrivateIp(ip) && !lan) { refusals.push(`${ip} is a private address and the instance lan-targets setting is off`); continue; }
    address = ip; break;
  }
  if (!address) {
    checks.push(done('egress', false, `not probed: ${refusals[0] || 'no usable address'}`, Date.now(), { blocked: true }));
  }
  return { checks, address, ips };
}

async function outsideChecks(target, deps) {
  const { checks, address, ips } = await resolveAndVet(target.host, deps);
  if (!address) return { checks, ips, address: null };

  const port = target.port;
  // TCP
  if (port) {
    const t = Date.now();
    try {
      await (deps.probes.tcpConnect)(address, port);
      checks.push(done('tcp', true, `port ${port} accepts connections`, t, { tcp: 'open' }));
    } catch (err) {
      const code = err && err.code;
      if (code === 'ECONNREFUSED') checks.push(done('tcp', false, `port ${port} refused the connection (nothing is listening)`, t, { tcp: 'refused' }));
      else if (code === 'ETIMEDOUT') checks.push(done('tcp', false, `port ${port} did not answer within ${TCP_TIMEOUT_MS / 1000}s`, t, { tcp: 'timeout' }));
      else checks.push(done('tcp', false, `port ${port} unreachable (${clip(code || (err && err.message), 60)})`, t, { tcp: 'unreachable' }));
    }
  }
  const tcpFailed = checks.some((c) => c.name === 'tcp' && !c.ok);

  // TLS expiry
  if (target.scheme === 'https' && !tcpFailed) {
    const t = Date.now();
    try {
      const cert = await (deps.probes.tlsProbe)(address, port, target.host);
      if (!cert.valid_to) {
        checks.push(done('tls', false, 'certificate has no readable expiry', t, { tls: 'unknown' }));
      } else {
        const days = Math.floor((Date.parse(cert.valid_to) - deps.now()) / 86400000);
        if (days < 0) checks.push(done('tls', false, `certificate expired ${-days} day${-days === 1 ? '' : 's'} ago`, t, { tls: 'expired', days }));
        else if (days <= TLS_WARN_DAYS) checks.push(done('tls', true, `certificate expires in ${days} day${days === 1 ? '' : 's'}`, t, { tls: 'expiring', days }));
        else checks.push(done('tls', true, `certificate valid for ${days} more days`, t, { tls: 'ok', days }));
      }
    } catch (err) {
      checks.push(done('tls', false, `TLS handshake failed (${clip((err && (err.code || err.message)), 80)})`, t, { tls: 'handshake_failed' }));
    }
  }

  // HTTP / keyword
  if ((target.kind === 'http' || target.kind === 'keyword') && !tcpFailed) {
    const t = Date.now();
    try {
      const u = new URL(target.url);
      const r = await (deps.probes.httpGet)({ scheme: target.scheme, address, port, host: target.host, path: `${u.pathname}${u.search}`, wantBody: target.kind === 'keyword' });
      const redirect = r.status >= 300 && r.status < 400 && r.location ? ` -> ${clip(String(r.location).replace(/\/\/[^/@\s]*@/, '//'), 120)}` : '';
      const bad = r.status >= 400;
      checks.push(done('http', !bad, `HTTP ${r.status} in ${r.ms}ms${redirect}`, t, { http: r.status >= 500 ? '5xx' : (bad ? '4xx' : 'ok'), status: r.status, latency_ms: r.ms }));
      if (target.kind === 'keyword' && target.keyword) {
        const tk = Date.now();
        const present = typeof r.body === 'string' && r.body.includes(target.keyword);
        checks.push(done('keyword', present, present ? 'keyword is present in the response' : 'keyword is NOT in the response', tk, { keyword: present ? 'present' : 'missing' }));
      }
    } catch (err) {
      const code = err && err.code;
      if (code === 'ETIMEDOUT') checks.push(done('http', false, `request timed out after ${HTTP_TIMEOUT_MS / 1000}s`, t, { http: 'timeout' }));
      else checks.push(done('http', false, `request failed (${clip(code || (err && err.message), 80)})`, t, { http: 'error' }));
    }
  }
  return { checks, ips, address };
}

// ---------------------------------------------------------------------------
// Inside checks (governed)
// ---------------------------------------------------------------------------

// systemctl list-units --failed is the allowlisted spelling of `systemctl --failed`; `docker ps -a` is the allowlisted
// listing (the --format variant is not on the read-only allowlist, and an off-list command would file an approval).
const INSIDE_COMMANDS = [
  { name: 'host_uptime', command: 'uptime' },
  { name: 'host_disk', command: 'df -h' },
  { name: 'host_units', command: 'systemctl list-units --failed --no-pager' },
  { name: 'host_containers', command: 'docker ps -a' },
  { name: 'host_journal', command: 'journalctl -p err -n 40 --since -30min --no-pager' },
];

let _readClassifier = null;
function readClassifier() {
  if (_readClassifier) return _readClassifier;
  for (const p of ['../../../shared/fleetReadAllowlist.cjs', '../../services-shared/fleetReadAllowlist.cjs', '../../../services-shared/fleetReadAllowlist.cjs']) {
    try {
      const m = require(p);
      if (m && typeof m.isAllowlistedFleetRead === 'function') { _readClassifier = m.isAllowlistedFleetRead; return _readClassifier; }
    } catch { /* try the next layout */ }
  }
  _readClassifier = () => false; // fail closed: nothing runs
  return _readClassifier;
}

/** Map the monitor's host onto the Bastion registry. -> { id } | null */
function mapFleetHost(hostname, ips, hosts) {
  const h = String(hostname || '').toLowerCase();
  const ipSet = new Set((ips || []).map(String));
  for (const row of hosts || []) {
    const id = String((row && (row.id || row.host_id || row.name)) || '').toLowerCase();
    const ip = row && row.ip ? String(row.ip) : '';
    if (id && id === h) return { id: String(row.id || row.host_id || row.name) };
    if (ip && (ip === h || ipSet.has(ip))) return { id: String(row.id || row.host_id || row.name) };
  }
  return null;
}

// VULCAN FND_01M78B1G9NBXC0RA8A6SSPMJK3: the registry is the instance operator's. Another org gets no hosts (so a
// monitor on an operator address never maps to, or names, an operator host); an unconfirmable verdict or no org throws
// (the caller reports the inside checks as unavailable). Judged on the org only: diagnosis carries no user.
async function defaultFleetHosts(orgId) {
  const refusal = await require('../operatorOnlyTools').instanceFleetRefusal({ orgId: orgId || null });
  if (refusal) {
    if (refusal.success === false) throw new Error(refusal.error || 'the instance operator could not be confirmed');
    return [];
  }
  const r = await require('../agentTools').getFleetRegistryLocal();
  if (!r || r.success === false) throw new Error((r && r.error) || 'fleet registry unavailable');
  return r.hosts || [];
}

/** The governed exec boundary: the ssh_exec tool, as VIGIL, for this org. */
async function defaultExec(orgId, hostId, command) {
  const { executeTool } = require('../agentTools');
  return executeTool('ssh_exec', { host: hostId, command }, { orgId, agentId: 'beacon', source: 'kuma_diagnose', bastionTimeoutMs: INSIDE_TIMEOUT_MS });
}

function parseDisk(out) {
  const full = [];
  for (const line of String(out || '').split('\n')) {
    if (/^(tmpfs|devtmpfs|udev|overlay|shm|squashfs|none|efivarfs|Filesystem)\b/.test(line)) continue;
    const m = line.match(/(\d{1,3})%\s+(\/\S*)\s*$/);
    if (m && Number(m[1]) >= DISK_FULL_PCT) full.push({ mount: m[2], pct: Number(m[1]) });
  }
  return full;
}

function parseFailedUnits(out) {
  const units = [];
  for (const line of String(out || '').split('\n')) {
    const m = line.match(/^[\s●*×]*([A-Za-z0-9@._:\\-]+\.(?:service|socket|mount|timer|target))\s+\S+\s+failed\b/);
    if (m && !units.includes(m[1])) units.push(m[1]);
  }
  return units;
}

function parseContainers(out) {
  const bad = [];
  const lines = String(out || '').split('\n').filter(Boolean);
  for (const line of lines.slice(1)) {
    const name = line.trim().split(/\s+/).pop();
    if (/\bExited \((?!0\))\d+\)/.test(line) || /\bRestarting\b/.test(line) || /\bDead\b/.test(line)) bad.push(name);
  }
  return bad;
}

async function insideChecks(orgId, hostId, deps) {
  const checks = [];
  const classify = deps.readClassifier();
  let status = 'ran';
  for (const { name, command } of INSIDE_COMMANDS) {
    const t = Date.now();
    if (!classify(command)) {
      status = 'needs_approval';
      checks.push(done(name, false, 'skipped: this command is not on the read-only allowlist, so it would need a human approval', t, { skipped: true }));
      continue;
    }
    let r;
    try {
      r = await withTimeout(deps.exec(orgId, hostId, command), INSIDE_TIMEOUT_MS, name);
    } catch (err) {
      checks.push(done(name, false, `could not run: ${scrubLine(err && err.message, 120)}`, t, { error: true }));
      if (status === 'ran') status = 'unavailable';
      continue;
    }
    if (r && (r.pending || r.awaiting_approval || r.status === 'awaiting_approval' || r.requires_approval)) {
      status = 'needs_approval';
      checks.push(done(name, false, 'needs approval, not run', t, { skipped: true }));
      break; // the boundary wants a human: stop asking, stay outside-in
    }
    if (r && r.success === false && !r.stdout) {
      const refused = r.refused || /approv|refus|forbidden|403|not registered|unavailable/i.test(String(r.error || ''));
      if (status === 'ran') status = refused ? 'refused' : 'unavailable';
      checks.push(done(name, false, `not available: ${scrubLine(r.error || 'no output', 120)}`, t, { error: true, command_failed: true }));
      if (refused) break;
      continue;
    }
    const out = String((r && r.stdout) || '');
    const facts = {};
    let detail; let ok = true;
    if (name === 'host_uptime') {
      detail = scrubLine(out.split('\n')[0] || 'no output', 160);
    } else if (name === 'host_disk') {
      const full = parseDisk(out);
      facts.full = full;
      ok = full.length === 0;
      detail = ok ? 'no filesystem at or above 95%' : full.map((f) => `${f.mount} ${f.pct}%`).slice(0, 4).join(', ');
    } else if (name === 'host_units') {
      const units = parseFailedUnits(out);
      facts.units = units;
      ok = units.length === 0;
      detail = ok ? 'no failed units' : `failed: ${units.slice(0, 5).join(', ')}`;
    } else if (name === 'host_containers') {
      if (r && r.success === false) { ok = true; detail = 'docker not available on this host'; facts.no_docker = true; } else {
        const bad = parseContainers(out);
        facts.containers = bad;
        ok = bad.length === 0;
        detail = ok ? 'no exited or restarting containers' : `not running: ${bad.slice(0, 5).join(', ')}`;
      }
    } else if (name === 'host_journal') {
      const lines = out.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--')).slice(-MAX_LINES_KEPT).map((l) => scrubLine(l));
      facts.journal = lines;
      detail = lines.length ? `${lines.length} recent error line${lines.length === 1 ? '' : 's'}; last: ${lines[lines.length - 1]}` : 'no error lines in the last 30 minutes';
      ok = lines.length === 0;
    }
    checks.push(done(name, ok, detail, t, facts));
  }
  return { checks, status };
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

const byName = (checks, n) => checks.find((c) => c.name === n);
const factOf = (checks, n, k) => { const c = byName(checks, n); return c && c.facts ? c.facts[k] : undefined; };

/**
 * Deterministic: evidence in, { verdict, summary } out. Root cause beats symptom
 * (a full disk or a failed unit explains the refused port).
 */
const WELL_KNOWN_SERVICES = {
  80: ['nginx', 'apache', 'httpd', 'caddy', 'traefik'], 443: ['nginx', 'apache', 'httpd', 'caddy', 'traefik'],
  5432: ['postgres'], 3306: ['mysql', 'mariadb'], 6379: ['redis'], 22: ['ssh'],
};
const STOP_TOKENS = new Set(['www', 'com', 'org', 'net', 'dev', 'the', 'service', 'http', 'https', 'port', 'check', 'monitor', 'prod', 'host', 'server']);
function nameTokens(...parts) {
  const out = new Set();
  for (const p of parts) for (const t of String(p || '').toLowerCase().split(/[^a-z0-9]+/)) if (t.length >= 3 && !STOP_TOKENS.has(t) && !/^\d+$/.test(t)) out.add(t);
  return [...out];
}

function decideVerdict({ monitorName, target, checks, hostId }) {
  const who = clip(monitorName, 80) || target.host;
  const units = factOf(checks, 'host_units', 'units') || [];
  const diskFull = factOf(checks, 'host_disk', 'full') || [];
  const boxes = factOf(checks, 'host_containers', 'containers') || [];
  const bitDisk = diskFull.length ? `disk ${diskFull[0].mount} is ${diskFull[0].pct}% full` : '';
  const bitUnits = units.length ? `${units[0]} failed${units.length > 1 ? ` (+${units.length - 1} more)` : ''}` : '';
  const bitBoxes = boxes.length ? (boxes.length === 1 ? `container ${boxes[0]} is not running` : `${boxes.length} containers not running`) : '';
  const hostBits = [bitDisk, bitUnits, bitBoxes].filter(Boolean);
  // Old shape, used when a host finding IS the verdict: "<s>. On <host>: a; b"
  const withHost = (s) => (hostBits.length ? `${s}. On ${hostId}: ${hostBits.join('; ')}` : s);
  // New shape, used when a host finding is only context: "<s>. Also on <host>: a; b"
  const alsoHost = (s) => (hostBits.length ? `${s}. Also on ${hostId}: ${hostBits.join('; ')}` : s);

  // A host finding becomes the verdict only when it plausibly explains the monitored target.
  const tokens = nameTokens(monitorName, target.host, hostId);
  const svcNames = WELL_KNOWN_SERVICES[target.port] || [];
  const matches = (name) => {
    const base = String(name).toLowerCase().replace(/\.service$/, '');
    return [...svcNames, ...tokens].some((t) => t.length >= 3 && (base.includes(t) || (base.length >= 3 && t.includes(base))));
  };
  const explUnits = units.filter(matches);
  // A container can serve any port, so when it is the ONLY finding on the host it is the candidate even unnamed.
  const explBoxes = boxes.filter(matches).length ? boxes.filter(matches) : (boxes.length === 1 && !units.length ? boxes : []);
  const tcpNow = factOf(checks, 'tcp', 'tcp');
  const httpNow = factOf(checks, 'http', 'http');
  const targetDown = ['refused', 'timeout', 'unreachable'].includes(tcpNow) || httpNow === 'timeout';

  // Host findings stand even when the outside probe was refused by policy
  // (a fleet host named by a single-label name cannot be probed from the collector, but its units can be read).
  const egress = byName(checks, 'egress');
  const explained = (diskFull.length && (targetDown || (egress && !egress.ok))) || explUnits.length || explBoxes.length;
  if (egress && !egress.ok && !explained) return { verdict: 'blocked_by_policy', summary: alsoHost(`${who}: Quox could not probe it from outside (${egress.detail.replace(/^not probed: /, '')})`) };
  const dns = byName(checks, 'dns');
  if (dns && !dns.ok) return { verdict: dns.facts && dns.facts.dns === 'timeout' ? 'timeout' : 'dns_fail', summary: `${who} down: ${dns.detail}` };

  const tls = factOf(checks, 'tls', 'tls');
  const tcp = factOf(checks, 'tcp', 'tcp');
  const http = factOf(checks, 'http', 'http');
  const kw = factOf(checks, 'keyword', 'keyword');
  const tcpDetail = byName(checks, 'tcp') && byName(checks, 'tcp').detail;

  if (tls === 'expired') return { verdict: 'tls_expired', summary: `${who} down: TLS ${byName(checks, 'tls').detail}` };
  const refusedBit = tcp === 'refused' ? `; port ${target.port} refused` : '';
  if (diskFull.length && (targetDown || (egress && !egress.ok))) return { verdict: 'host_disk_full', summary: withHost(`${who} down: the host's disk is full`) };
  if (explUnits.length) return { verdict: `unit_failed:${explUnits[0]}`, summary: withHost(`${who} down`) + refusedBit };
  if (explBoxes.length) return { verdict: `container_exited:${explBoxes[0]}`, summary: withHost(`${who} down`) + refusedBit };
  if (tcp === 'refused') return { verdict: 'tcp_refused', summary: alsoHost(`${who} down: nothing is listening on port ${target.port} (connection refused)`) };
  if (tcp === 'timeout' || tcp === 'unreachable' || http === 'timeout') return { verdict: 'timeout', summary: alsoHost(`${who} down: ${tcp ? tcpDetail : byName(checks, 'http').detail}; the network path or the host itself is down`) };
  if (http === '5xx') return { verdict: 'http_5xx', summary: alsoHost(`${who} down: the app answers with an error (${byName(checks, 'http').detail})`) };
  if (kw === 'missing') return { verdict: 'keyword_missing', summary: alsoHost(`${who} down: it answers, but the keyword the monitor looks for is not in the page`) };
  if (http === '4xx') return { verdict: 'http_4xx', summary: `${who} down: ${byName(checks, 'http').detail}` };
  if (tls === 'handshake_failed') return { verdict: 'tls_handshake_failed', summary: `${who} down: ${byName(checks, 'tls').detail}` };
  if (http === 'error') return { verdict: 'http_error', summary: `${who} down: ${byName(checks, 'http').detail}` };
  const reachable = checks.some((c) => ['tcp', 'http'].includes(c.name) && c.ok);
  if (reachable) return { verdict: 'not_reproducible', summary: withHost(`${who} looks reachable from the collector right now; the outage may have been brief or limited to Kuma's vantage point`) };
  return { verdict: 'unknown', summary: `${who} down: no probe could be run for this monitor type` };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

function makeDeps(over = {}) {
  return {
    probes: { ...defaultProbes, ...(over.probes || {}) },
    lanAllowed: over.lanAllowed || defaultLanAllowed,
    ownCidrs: over.ownCidrs || (() => interfaceCidrs()),
    fleetHosts: over.fleetHosts || defaultFleetHosts,
    exec: over.exec || defaultExec,
    readClassifier: over.readClassifier || readClassifier,
    now: over.now || (() => Date.now()),
  };
}

/**
 * Run the full diagnosis for one incident row. Pure of persistence: returns
 * { verdict, summary, checks:[{name,ok,detail,ms}], inside:{status,host} }.
 * inside.status: 'ran' | 'no_host' (target is not a fleet host) | 'needs_approval' | 'refused' | 'unavailable'
 */
async function runDiagnosis({ orgId, incident, deps: over } = {}) {
  if (!orgId) throw Object.assign(new Error('orgId required'), { code: 'org_required' });
  const deps = makeDeps(over);
  const target = parseTarget(incident.target, incident.monitor_type, incident.keyword);
  if (!target) {
    return { verdict: 'unknown', summary: `${clip(incident.monitor_name, 80) || 'The monitor'}: it has no host or URL Quox can probe`, checks: [], inside: { status: 'no_host', host: null } };
  }
  const t0 = Date.now();
  const out = await outsideChecks(target, deps);
  let checks = out.checks.slice();

  let inside = { status: 'no_host', host: null };
  let hostId = null;
  try {
    const hosts = await deps.fleetHosts(orgId);
    const mapped = mapFleetHost(target.host, out.ips, hosts);
    if (mapped) { hostId = mapped.id; inside = { status: 'ran', host: hostId }; }
  } catch (err) {
    inside = { status: 'unavailable', host: null };
    checks.push(done('fleet_lookup', false, `fleet registry unavailable: ${clip(err && err.message, 100)}`, t0));
  }
  if (hostId) {
    const r = await insideChecks(orgId, hostId, deps);
    checks = checks.concat(r.checks);
    inside = { status: r.status, host: hostId };
  }
  const { verdict, summary } = decideVerdict({ monitorName: incident.monitor_name, target, checks, hostId });
  // facts drive the verdict and are internal; callers get {name, ok, detail, ms}.
  return {
    verdict, summary: clip(summary, 400),
    checks: checks.map(({ name, ok, detail, ms }) => ({ name, ok, detail, ms })),
    inside,
  };
}

// ---------------------------------------------------------------------------
// Settings + store-facing entry points
// ---------------------------------------------------------------------------

const SETTING_KEY = 'KUMA_AUTO_DIAGNOSE';
// Registry default; also the answer when the settings store cannot be read.
const AUTO_DIAGNOSE_DEFAULT = true;
let _settings = null;
function setSettingsResolver(fn) { _settings = typeof fn === 'function' ? fn : null; }
/** kuma.auto_diagnose through the house settings waterfall (org setting > env > registry default 'on'). */
function autoDiagnoseEnabled(orgId) {
  try {
    const getSetting = _settings || require('../configResolver').getSetting;
    const r = getSetting(orgId, SETTING_KEY);
    return r && typeof r.on === 'boolean' ? r.on : AUTO_DIAGNOSE_DEFAULT;
  } catch { return AUTO_DIAGNOSE_DEFAULT; }
}

let _depsOverride = null;
function setDiagnoseDeps(d) { _depsOverride = d || null; }

/**
 * Diagnose one stored incident and record it. trigger: 'auto' | 'manual' | 'agent'.
 * Returns the stored diagnosis + incident_id, or throws {code:'not_found'}.
 */
async function diagnoseIncident(orgId, incidentId, { trigger = 'manual' } = {}) {
  const alerts = require('./kumaAlerts');
  const inc = alerts.getIncident(orgId, incidentId);
  if (!inc) throw Object.assign(new Error('incident not found'), { code: 'not_found' });
  const diag = await runDiagnosis({ orgId, incident: inc, deps: _depsOverride || undefined });
  return alerts.recordDiagnosis(orgId, inc.id, diag, { trigger });
}

/** Wired as kumaAlerts' diagnoser: gated by the org setting. */
async function autoDiagnose(orgId, incidentId) {
  if (!autoDiagnoseEnabled(orgId)) return { skipped: 'setting_off' };
  return diagnoseIncident(orgId, incidentId, { trigger: 'auto' });
}

/** By incident id, or by monitor id (newest open incident, else newest). */
async function diagnoseByRef(orgId, { incidentId, monitorId } = {}, opts = {}) {
  const alerts = require('./kumaAlerts');
  let id = incidentId;
  if (!id && monitorId !== undefined && monitorId !== null && String(monitorId) !== '') {
    const inc = alerts.findIncidentForMonitor(orgId, monitorId);
    if (!inc) throw Object.assign(new Error(`no Kuma incident recorded for monitor ${monitorId}`), { code: 'not_found' });
    id = inc.id;
  }
  if (!id) throw Object.assign(new Error('incident_id or monitor_id is required'), { code: 'invalid_input' });
  return diagnoseIncident(orgId, id, opts);
}

module.exports = {
  runDiagnosis, diagnoseIncident, diagnoseByRef, autoDiagnose, autoDiagnoseEnabled, AUTO_DIAGNOSE_DEFAULT,
  setSettingsResolver, setDiagnoseDeps,
  parseTarget, decideVerdict, mapFleetHost, scrubLine, parseDisk, parseFailedUnits, parseContainers,
  defaultProbes, INSIDE_COMMANDS, SETTING_KEY,
  // WAZ P7: lib/wazuhDiagnose.js reuses the exact same fleet mapping, registry read and read-only classifier.
  readClassifier, defaultFleetHosts,
};
