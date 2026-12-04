/**
 * agentEnroll.js — SDK-AGENT-ENROL: per-host, org-bound fleet agent
 * credentials for `quox fleet enrol <host>`.
 *
 * Before this, an enrolled quoxagent host heartbeated with the ONE fleet-wide
 * AGENT_SERVICE_KEY (or nothing), and the heartbeat's org_id was whatever the
 * host claimed. This module gives each host its own credential, minted through
 * the same single-use enrolment shape as lib/qlusterEnroll.js and
 * lib/gpuEnroll.js:
 *
 *   - A human org admin issues a single-use enrolment token for ONE host_id
 *     (32 random bytes, sha256 at rest, 15 min TTL). The org is the admin's
 *     session org, never a request body value.
 *   - The installer on the host exchanges that token (the token IS the auth)
 *     for a per-host key (32 random bytes, sha256 at rest). Atomic single use;
 *     the host_id must match the token's; any prior active credential for the
 *     host in the same org is revoked.
 *   - The collector auth gate accepts that key on the heartbeat path ONLY,
 *     verified by hash + the heartbeat's host_id, and the heartbeat's org then
 *     comes from the credential. A small verify cache (<=60s) bounds
 *     revocation lag, like qlusterEnroll's bearer cache.
 *
 * There is no 'default' org anywhere: a missing org is a refusal.
 *
 * Everything is a factory over an injected better-sqlite3 db so it unit-tests
 * against :memory: without booting server.js.
 */

'use strict';

const crypto = require('crypto');

const AGENT_ENROLL_TTL_MS = 15 * 60 * 1000;
const AGENT_CRED_CACHE_TTL_MS = 60 * 1000; // revocation bound
const AGENT_CRED_CACHE_MAX = 10000;
const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

function ensureAgentEnrollSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_enroll_tokens (
      token_hash  TEXT PRIMARY KEY,
      org_id      TEXT NOT NULL,
      host_id     TEXT NOT NULL,
      created_by  TEXT,
      created_at  INTEGER NOT NULL,
      expires_at  INTEGER NOT NULL,
      used_at     INTEGER
    );
    CREATE TABLE IF NOT EXISTS agent_credentials (
      host_id     TEXT NOT NULL,
      org_id      TEXT NOT NULL,
      key_hash    TEXT NOT NULL UNIQUE,
      created_at  INTEGER NOT NULL,
      revoked_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_agent_credentials_host ON agent_credentials(host_id);
  `);
}

function generateSecret() {
  return crypto.randomBytes(32).toString('hex');
}
function hashSecret(secret) {
  return crypto.createHash('sha256').update(String(secret), 'utf8').digest('hex');
}
function isValidHostId(hostId) {
  return typeof hostId === 'string' && HOST_ID_RE.test(hostId);
}

function createAgentEnrollStore(db, deps = {}) {
  const {
    now = () => Date.now(),
    ttlMs = AGENT_ENROLL_TTL_MS,
    cacheTtlMs = AGENT_CRED_CACHE_TTL_MS,
    genSecret = generateSecret,
  } = deps;
  if (!db) throw new Error('createAgentEnrollStore: db required');
  if (cacheTtlMs > AGENT_CRED_CACHE_TTL_MS) {
    throw new Error(`createAgentEnrollStore: cacheTtlMs (${cacheTtlMs}) exceeds 60s revocation bound`);
  }

  const cache = new Map(); // key_hash -> { row|null, cachedAt }
  function dropHostFromCache(hostId) {
    for (const [k, v] of cache) {
      if (!v.row || v.row.host_id === hostId) cache.delete(k);
    }
  }

  function activeCredentialOrg(hostId) {
    const row = db
      .prepare('SELECT org_id FROM agent_credentials WHERE host_id = ? AND revoked_at IS NULL LIMIT 1')
      .get(hostId);
    return row ? row.org_id : null;
  }

  function issue(orgId, hostId, createdBy) {
    if (typeof orgId !== 'string' || !orgId) throw new Error('agentEnroll.issue: org_id required');
    if (!isValidHostId(hostId)) throw new Error('agentEnroll.issue: valid host_id required');
    const token = genSecret();
    const created = now();
    const expiresAt = created + ttlMs;
    db.prepare(
      'INSERT INTO agent_enroll_tokens (token_hash, org_id, host_id, created_by, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)'
    ).run(hashSecret(token), orgId, hostId, createdBy || null, created, expiresAt);
    return { token, org_id: orgId, host_id: hostId, expires_at: expiresAt };
  }

  const exchangeTx = db.transaction((th, hostId, t) => {
    const row = db.prepare('SELECT org_id, host_id FROM agent_enroll_tokens WHERE token_hash = ?').get(th);
    if (!row) return { ok: false, error: 'invalid_or_used_token' };
    // Mismatch is refused WITHOUT burning the token, so a typo on the host does
    // not cost the operator a fresh issue.
    if (row.host_id !== hostId) return { ok: false, error: 'host_mismatch' };
    // A host already enrolled in ANOTHER org is not silently moved: an org-B
    // token must never revoke org-A's credential for a host of the same name.
    const otherOrg = activeCredentialOrg(hostId);
    if (otherOrg && otherOrg !== row.org_id) return { ok: false, error: 'host_enrolled_in_other_org' };
    const upd = db
      .prepare('UPDATE agent_enroll_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND host_id = ?')
      .run(t, th, t, hostId);
    if (upd.changes === 0) return { ok: false, error: 'invalid_or_used_token' };
    const revoked = db
      .prepare('UPDATE agent_credentials SET revoked_at = ? WHERE host_id = ? AND org_id = ? AND revoked_at IS NULL')
      .run(t, hostId, row.org_id).changes;
    const key = genSecret();
    db.prepare(
      'INSERT INTO agent_credentials (host_id, org_id, key_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)'
    ).run(hostId, row.org_id, hashSecret(key), t);
    return { ok: true, key, org_id: row.org_id, host_id: hostId, replaced: revoked };
  });

  function exchange(token, hostId) {
    if (!token || typeof token !== 'string' || !isValidHostId(hostId)) return { ok: false, error: 'missing_fields' };
    const result = exchangeTx(hashSecret(token), hostId, now());
    if (result.ok) dropHostFromCache(hostId);
    return result;
  }

  function verify(key, hostId) {
    if (!key || typeof key !== 'string' || !hostId) return null;
    const kh = hashSecret(key);
    const t = now();
    let entry = cache.get(kh);
    if (!entry || t - entry.cachedAt >= cacheTtlMs) {
      const row = db
        .prepare('SELECT host_id, org_id, revoked_at FROM agent_credentials WHERE key_hash = ?')
        .get(kh) || null;
      if (cache.size >= AGENT_CRED_CACHE_MAX) cache.clear();
      entry = { row, cachedAt: t };
      cache.set(kh, entry);
    }
    const row = entry.row;
    if (!row || row.revoked_at || row.host_id !== hostId || !row.org_id) return null;
    return { org_id: row.org_id, host_id: row.host_id };
  }

  function revoke(hostId, orgId) {
    if (!hostId || !orgId) return 0;
    const changes = db
      .prepare('UPDATE agent_credentials SET revoked_at = ? WHERE host_id = ? AND org_id = ? AND revoked_at IS NULL')
      .run(now(), hostId, orgId).changes;
    dropHostFromCache(hostId);
    return changes;
  }

  return { issue, exchange, verify, revoke, activeCredentialOrg };
}

// ─── Route handlers ──────────────────────────────────────────────────────
function defaultIsHumanAdmin(req) {
  // Lazy: utils/httpAuth.js exits at require time without a JWT secret.
  return require('../utils/httpAuth.js').isHumanAdmin(req);
}

function sessionOrg(req) {
  const o = req && req.user && (req.user.org_id || req.user.orgId);
  return typeof o === 'string' && o ? o : null;
}

function safeWitness(witness, envelope) {
  if (typeof witness !== 'function') return;
  try { witness(envelope); } catch (err) {
    console.warn('[agent-enrol] witness failed (non-fatal):', err.message);
  }
}

// POST /api/v1/agents/enroll/issue — human org admin only; org from session.
function createAgentEnrollIssueHandler(deps = {}) {
  const { getStore, witness, isHumanAdmin = defaultIsHumanAdmin } = deps;
  return function agentEnrollIssueHandler(req, res) {
    try {
      if (!isHumanAdmin(req)) return res.status(403).json({ error: 'human_org_admin_required' });
      const orgId = sessionOrg(req);
      if (!orgId) return res.status(403).json({ error: 'org_required', message: 'Your session carries no org; enrolment needs one.' });
      const hostId = req.body && req.body.host_id;
      if (!isValidHostId(hostId)) return res.status(400).json({ error: 'invalid_host_id' });
      const store = getStore();
      if (!store) return res.status(503).json({ error: 'store_unavailable' });
      const existing = store.activeCredentialOrg(hostId);
      if (existing && existing !== orgId) return res.status(409).json({ error: 'host_enrolled_in_other_org' });
      const r = store.issue(orgId, hostId, req.user.id || null);
      safeWitness(witness, {
        type: 'event',
        from: `human.${req.user.id || 'unknown'}`,
        to: `host.${hostId}`,
        intent: 'quox.fleet.agent.enrol.issue',
        corr: `AGENT_ENROL_${hostId}_${r.expires_at}`,
        org_id: orgId,
        payload: { host_id: hostId, org_id: orgId, expires_at: r.expires_at },
      });
      // Token returned ONCE; only its hash is persisted.
      return res.status(201).json({ enrol_token: r.token, org_id: orgId, host_id: hostId, expires_at: r.expires_at });
    } catch (err) {
      return res.status(500).json({ error: 'agent_enrol_issue_failed', detail: err.message });
    }
  };
}

// POST /api/v1/agents/enroll/exchange — UNauthed: the token is the auth.
function createAgentEnrollExchangeHandler(deps = {}) {
  const { getStore, witness } = deps;
  return function agentEnrollExchangeHandler(req, res) {
    try {
      const body = req.body || {};
      const token = body.enrol_token;
      const hostId = body.host_id;
      if (!token || !hostId) return res.status(400).json({ error: 'missing_fields' });
      const store = getStore();
      if (!store) return res.status(503).json({ error: 'store_unavailable' });
      const r = store.exchange(token, hostId);
      if (!r.ok) {
        const status = r.error === 'missing_fields' ? 400 : r.error === 'host_enrolled_in_other_org' ? 409 : 401;
        return res.status(status).json({ error: r.error });
      }
      safeWitness(witness, {
        type: 'event',
        from: `host.${hostId}`,
        to: `org.${r.org_id}`,
        intent: 'quox.fleet.agent.enrol.exchange',
        corr: `AGENT_ENROL_${hostId}`,
        org_id: r.org_id,
        payload: { host_id: hostId, org_id: r.org_id, replaced_credentials: r.replaced },
      });
      return res.status(201).json({ agent_key: r.key, org_id: r.org_id, host_id: hostId });
    } catch (err) {
      return res.status(500).json({ error: 'agent_enrol_exchange_failed', detail: err.message });
    }
  };
}

// POST /api/v1/agents/enroll/revoke — human org admin; own org only.
function createAgentEnrollRevokeHandler(deps = {}) {
  const { getStore, witness, isHumanAdmin = defaultIsHumanAdmin } = deps;
  return function agentEnrollRevokeHandler(req, res) {
    try {
      if (!isHumanAdmin(req)) return res.status(403).json({ error: 'human_org_admin_required' });
      const orgId = sessionOrg(req);
      if (!orgId) return res.status(403).json({ error: 'org_required' });
      const hostId = req.body && req.body.host_id;
      if (!isValidHostId(hostId)) return res.status(400).json({ error: 'invalid_host_id' });
      const store = getStore();
      if (!store) return res.status(503).json({ error: 'store_unavailable' });
      const n = store.revoke(hostId, orgId);
      if (n === 0) return res.status(404).json({ error: 'no_active_credential' });
      safeWitness(witness, {
        type: 'event',
        from: `human.${req.user.id || 'unknown'}`,
        to: `host.${hostId}`,
        intent: 'quox.fleet.agent.enrol.revoke',
        corr: `AGENT_ENROL_${hostId}`,
        org_id: orgId,
        payload: { host_id: hostId, org_id: orgId, revoked: n },
      });
      return res.json({ ok: true, host_id: hostId, revoked: n });
    } catch (err) {
      return res.status(500).json({ error: 'agent_enrol_revoke_failed', detail: err.message });
    }
  };
}

// Heartbeat attribution. When the collector auth gate authenticated the
// heartbeat with a per-host credential (req.agentCredential), the org is the
// credential's and a different self-asserted heartbeat.org_id is ignored and
// logged. A heartbeat for an ENROLLED host_id without its credential is refused
// (opts.activeCredentialOrg). Otherwise the heartbeat is returned unchanged.
// TODO(VULCAN): shared AGENT_SERVICE_KEY heartbeats still self-assert org_id
// (server.js heartbeat handler, hbOrg). Tightening that is a separate VULCAN
// call, deliberately not made here so existing hosts keep working.
function resolveHeartbeatAttribution(req, heartbeat, opts = {}) {
  const log = opts.log || ((m) => console.warn(m));
  const cred = req && req.agentCredential;
  if (!cred || !cred.org_id) {
    // VULCAN review 2026-11-13: an enrolled host_id must present its own credential. Without this a keyless
    // (belt open) or shared-key heartbeat could speak for the enrolled host and name another org.
    if (typeof opts.activeCredentialOrg === 'function' && heartbeat && heartbeat.host_id) {
      let enrolledOrg;
      try { enrolledOrg = opts.activeCredentialOrg(heartbeat.host_id); } catch (err) {
        log(`[agent-enrol] enrolment check failed for host=${String(heartbeat.host_id).slice(0, 80)}: ${err.message}`);
        return { heartbeat, authClass: null, orgMismatch: false, refused: 'host_enrolment_check_failed' };
      }
      if (enrolledOrg) {
        log(`[agent-enrol] refused heartbeat without its per-host key: host=${String(heartbeat.host_id).slice(0, 80)} enrolled_org=${enrolledOrg}`);
        return { heartbeat, authClass: null, orgMismatch: false, refused: 'host_enrolled_use_host_key' };
      }
    }
    return { heartbeat, authClass: null, orgMismatch: false };
  }
  const claimed = heartbeat && heartbeat.org_id;
  const orgMismatch = claimed !== undefined && claimed !== null && claimed !== '' && claimed !== cred.org_id;
  if (orgMismatch) {
    log(`[agent-enrol] heartbeat org_id ignored: host=${cred.host_id} claimed=${String(claimed).slice(0, 80)} credential_org=${cred.org_id}`);
  }
  return { heartbeat: { ...heartbeat, org_id: cred.org_id }, authClass: 'host', orgMismatch };
}

// ─── enroll/exchange rate limit (keyed on the socket peer) ────────────────
// VULCAN follow-up: the shared qluster/gpu limiter keys on the first
// X-Forwarded-For entry, which any caller can set. Agents exchange directly
// against the collector (:9848), and the collector's `trust proxy 1` trusts the
// first hop unconditionally, so req.ip is caller-controlled there too. This
// limiter keys on req.socket.remoteAddress: the one address a caller cannot
// choose.
//
// VULCAN re-review: on a public install (docker-compose.public.yml binds the
// collector to 127.0.0.1) agents arrive through the dashboard nginx
// (`location /collector/` proxies to collector:9848 and sets X-Real-IP, not
// XFF), so every agent shared nginx's bucket and one caller could block
// enrolment for all. X-Real-IP is now taken, and ONLY taken, when the socket
// peer is a trusted proxy, decided by an exact rule grounded in the deploy:
//   - loopback (127.0.0.0/8, ::1): a proxy in the collector's own netns;
//   - an address the compose `dashboard` service name (the nginx container)
//     resolves to on the compose network, via Docker DNS. The compose network
//     has no fixed subnet, so the name, not a CIDR, is the narrow anchor. It is
//     re-resolved in the background every 30s (nginx's own resolver valid=30s),
//     so a recreated container moves the trust; a failed lookup trusts nothing.
// X-Forwarded-For is never read. A malformed X-Real-IP falls back to the peer.
const AGENT_EXCHANGE_RATE_LIMIT = 5;            // 5/min/peer
const AGENT_EXCHANGE_RATE_WINDOW_MS = 60 * 1000;
const AGENT_EXCHANGE_PROXY_SERVICE = 'dashboard'; // docker-compose.yml service running nginx.conf
const AGENT_EXCHANGE_PROXY_REFRESH_MS = 30 * 1000;

function normalizePeerIp(value) {
  if (typeof value !== 'string') return null;
  let ip = value.trim();
  if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(ip)) ip = ip.slice(7);
  return require('net').isIP(ip) ? ip : null;
}

function isLoopbackIp(ip) {
  return ip === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip);
}

function agentEnrollExchangeRateLimit(deps = {}) {
  const {
    limit = AGENT_EXCHANGE_RATE_LIMIT,
    windowMs = AGENT_EXCHANGE_RATE_WINDOW_MS,
    now = () => Date.now(),
    store = new Map(),
    dnsLookup = require('dns').lookup,
    proxyService = AGENT_EXCHANGE_PROXY_SERVICE,
    proxyRefreshMs = AGENT_EXCHANGE_PROXY_REFRESH_MS,
  } = deps;

  // The nginx container's current addresses. Refreshed in the background so the
  // request path stays synchronous; until the first answer lands nothing but
  // loopback is trusted (fail closed: requests key on the socket peer).
  let proxyAddrs = new Set();
  let resolvedAt = -Infinity;
  let inFlight = false;
  function refreshProxyAddrs() {
    if (inFlight) return;
    inFlight = true;
    resolvedAt = now();
    try {
      dnsLookup(proxyService, { all: true }, (err, addrs) => {
        inFlight = false;
        const next = new Set();
        if (!err && Array.isArray(addrs)) {
          for (const a of addrs) {
            const ip = normalizePeerIp(a && a.address);
            if (ip) next.add(ip);
          }
        }
        proxyAddrs = next;
      });
    } catch {
      inFlight = false;
      proxyAddrs = new Set();
    }
  }
  refreshProxyAddrs();

  function bucketKey(req) {
    const raw = (req.socket && req.socket.remoteAddress) || '';
    const peer = normalizePeerIp(raw);
    if (!peer) return raw || 'unknown';
    if (!isLoopbackIp(peer) && !proxyAddrs.has(peer)) return peer;
    const h = req.headers && req.headers['x-real-ip'];
    const realIp = normalizePeerIp(Array.isArray(h) ? '' : h);
    return realIp || peer;
  }

  return function agentExchangeRateLimit(req, res, next) {
    const t = now();
    if (t - resolvedAt >= proxyRefreshMs) refreshProxyAddrs();
    const key = bucketKey(req);
    const bucket = (store.get(key) || []).filter((ts) => t - ts < windowMs);
    if (bucket.length >= limit) {
      store.set(key, bucket);
      return res.status(429).json({ error: 'rate_limited' });
    }
    bucket.push(t);
    store.set(key, bucket);
    return next();
  };
}

module.exports = {
  AGENT_ENROLL_TTL_MS,
  AGENT_CRED_CACHE_TTL_MS,
  ensureAgentEnrollSchema,
  generateSecret,
  hashSecret,
  isValidHostId,
  createAgentEnrollStore,
  createAgentEnrollIssueHandler,
  createAgentEnrollExchangeHandler,
  createAgentEnrollRevokeHandler,
  resolveHeartbeatAttribution,
  agentEnrollExchangeRateLimit,
};
