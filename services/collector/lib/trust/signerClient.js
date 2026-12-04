'use strict';
/**
 * TRUST-LAYER P2: the collector side of the signer boundary (services/signer).
 *
 * createSignerClient({ url, serviceKey })   raw HTTP calls (node:http): sign, health, keys, log. Never throws for a
 *                                           transport problem without an error code (signer_unreachable,
 *                                           signer_timeout, signer_refused:<reason>, signer_not_configured).
 * createSignerFacade({ client })            what getHookKeypair() returns in signer mode. It has NO private key:
 *   { mode:'signer', publicKey, keyId,      publicKey/keyId are the ward-tip key the signer serves (cached,
 *     signTip, signVoltManifest,            refreshed in the background), so verifiers keep working.
 *     signReport, keyFor, refreshKeys }     Every signature the signer returns is verified here against the key
 *                                           the signer serves for that purpose before it is used.
 *
 * The URL and service key come from the deployment env (SIGNER_URL, SIGNER_SERVICE_KEY); whether they are used at
 * all is the governed instance setting trust.signer_mode (lib/trust/trustSettings.js).
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');

const DEFAULT_URL = 'http://quox-signer:3120';
const DEFAULT_TIMEOUT_MS = 5000;
const KEY_REFRESH_MS = 5 * 60 * 1000;
const KEY_RETRY_MS = 30 * 1000; // after a failed key fetch, retry sooner than the normal refresh
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function codedError(code, message, extra = {}) {
  const e = new Error(message || code);
  e.code = code;
  Object.assign(e, extra);
  return e;
}

function createSignerClient({ url = process.env.SIGNER_URL || DEFAULT_URL, serviceKey = process.env.SIGNER_SERVICE_KEY || '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = new URL(url);
  const lib = base.protocol === 'https:' ? https : http;
  const configured = typeof serviceKey === 'string' && serviceKey.length > 0;

  function request(method, path, body, { auth = true } = {}) {
    if (auth && !configured) return Promise.reject(codedError('signer_not_configured', 'SIGNER_SERVICE_KEY is not set'));
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = { accept: 'application/json' };
      if (payload) { headers['content-type'] = 'application/json'; headers['content-length'] = payload.length; }
      if (auth) headers.authorization = `Bearer ${serviceKey}`;
      const req = lib.request({
        protocol: base.protocol, hostname: base.hostname, port: base.port || (base.protocol === 'https:' ? 443 : 80),
        path: `${base.pathname.replace(/\/$/, '')}${path}`, method, headers, timeout: timeoutMs,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          resolve({ status: res.statusCode, json, text });
        });
        res.on('error', (e) => reject(codedError('signer_unreachable', e.message)));
      });
      req.on('timeout', () => { req.destroy(codedError('signer_timeout', `no answer in ${timeoutMs}ms`)); });
      req.on('error', (e) => reject(e && e.code === 'signer_timeout' ? e : codedError('signer_unreachable', `${(e && e.code) || ''} ${(e && e.message) || ''}`.trim())));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function sign(purpose, typedRequest, { canon } = {}) {
    const body = { purpose, request: typedRequest };
    if (canon) body.canon = canon;
    const r = await request('POST', '/v1/sign', body);
    if (r.status !== 200 || !r.json || r.json.ok !== true) {
      const reason = (r.json && r.json.reason) || `http_${r.status}`;
      throw codedError(`signer_refused:${reason}`, `signer refused ${purpose}: ${reason}`, { httpStatus: r.status });
    }
    return r.json;
  }

  async function getJson(path, { auth = true } = {}) {
    const r = await request('GET', path, undefined, { auth });
    if (r.status !== 200 || !r.json) throw codedError(`signer_http_${r.status}`, `GET ${path} answered HTTP ${r.status}`, { httpStatus: r.status });
    return r.json;
  }

  return {
    url: base.toString().replace(/\/$/, ''),
    configured,
    sign,
    health: () => getJson('/health', { auth: false }),
    keys: () => getJson('/v1/keys'),
    log: ({ purpose, since, limit } = {}) => {
      const q = new URLSearchParams();
      if (purpose) q.set('purpose', purpose);
      if (since) q.set('since', since);
      if (limit) q.set('limit', String(limit));
      const s = q.toString();
      return getJson(`/v1/log${s ? `?${s}` : ''}`);
    },
  };
}

function publicKeyFromB64(b64) {
  const raw = Buffer.from(String(b64 || ''), 'base64');
  if (raw.length !== 32) return null;
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
}

function createSignerFacade({ client, now = () => Date.now(), refreshMs = KEY_REFRESH_MS } = {}) {
  const keys = new Map(); // purpose -> { keyId, publicKey (KeyObject), publicKeyB64 }
  let fetchedAt = -Infinity;
  let inflight = null;
  let lastKeyError = null;

  function refreshKeys() {
    if (inflight) return inflight;
    inflight = client.keys()
      .then((r) => {
        const next = new Map();
        for (const k of (r && Array.isArray(r.keys) ? r.keys : [])) {
          const pk = publicKeyFromB64(k.public_key);
          if (!pk || typeof k.key_id !== 'string') continue;
          const derived = pk.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex').slice(0, 16);
          if (derived !== k.key_id) continue; // a key_id that its key does not derive is not used
          next.set(k.purpose, { keyId: k.key_id, publicKey: pk, publicKeyB64: k.public_key });
        }
        keys.clear();
        for (const [p, v] of next) keys.set(p, v);
        fetchedAt = now();
        lastKeyError = null;
        return keys;
      })
      .catch((e) => { lastKeyError = String((e && (e.code || e.message)) || e); fetchedAt = now() - refreshMs + KEY_RETRY_MS; return keys; })
      .finally(() => { inflight = null; });
    return inflight;
  }

  function maybeRefresh() {
    if (now() - fetchedAt >= refreshMs) refreshKeys();
  }

  /** Sign through the signer and verify the answer against the key the signer serves for that purpose. */
  async function signVerified(purpose, typedRequest, opts) {
    const r = await client.sign(purpose, typedRequest, opts);
    if (typeof r.sig !== 'string' || typeof r.key_id !== 'string' || typeof r.public_key !== 'string') {
      throw codedError('signer_bad_response', 'signer answered without sig, key_id and public_key');
    }
    if (!keys.has(purpose) || keys.get(purpose).keyId !== r.key_id) await refreshKeys();
    const known = keys.get(purpose);
    if (!known || known.keyId !== r.key_id || known.publicKeyB64 !== r.public_key) {
      throw codedError('signer_key_unknown', `the signer signed ${purpose} with key ${r.key_id}, which it does not serve for ${purpose}`);
    }
    return r;
  }

  function verifyBytes(purpose, bytes, sigB64) {
    const known = keys.get(purpose);
    if (!known) return false;
    try { return crypto.verify(null, bytes, known.publicKey, Buffer.from(sigB64, 'base64')); } catch { return false; }
  }

  const facade = {
    mode: 'signer',
    signerUrl: client.url,
    get publicKey() { maybeRefresh(); const k = keys.get('ward-tip'); return k ? k.publicKey : null; },
    get keyId() { maybeRefresh(); const k = keys.get('ward-tip'); return k ? k.keyId : null; },
    keyFor(purpose) { maybeRefresh(); return keys.get(purpose) || null; },
    lastKeyError: () => lastKeyError,
    refreshKeys,

    /** ward-tip: { chain_id, tip_seq, tip_chain_hash } -> { sig, key_id }. */
    async signTip(req) {
      const r = await signVerified('ward-tip', req);
      if (!verifyBytes('ward-tip', Buffer.from(req.tip_chain_hash, 'utf8'), r.sig)) throw codedError('signer_signature_invalid', 'the signer tip signature does not verify');
      return { sig: r.sig, key_id: r.key_id };
    },

    /** volt-bundle: the manifest -> the signer's answer ({ sig, key_id, public_key, message, signed_at }). */
    async signVoltManifest(manifest, { canon = 'quox-sortkeys-v1', expectedBytes } = {}) {
      const r = await signVerified('volt-bundle', { manifest }, { canon });
      if (expectedBytes && !verifyBytes('volt-bundle', expectedBytes, r.sig)) throw codedError('signer_signature_invalid', 'the signer bundle signature does not verify over the expected message');
      return r;
    },

    /** report: { kind, report_id, report } -> the signer's answer (incl. message, report_sha256). */
    async signReport({ kind, reportId, report }, { canon = 'quox-sortkeys-v1', expectedBytes } = {}) {
      const r = await signVerified('report', { kind, report_id: reportId, report }, { canon });
      if (expectedBytes && !verifyBytes('report', expectedBytes, r.sig)) throw codedError('signer_signature_invalid', 'the signer report signature does not verify over the expected message');
      return r;
    },
  };
  return facade;
}

/** True when a getHookKeypair() result is the signer-mode facade (never a private key holder). */
function isSignerFacade(kp) {
  return !!(kp && kp.mode === 'signer' && !kp.privateKey);
}

module.exports = { createSignerClient, createSignerFacade, isSignerFacade, publicKeyFromB64, DEFAULT_URL };
