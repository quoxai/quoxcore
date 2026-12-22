/**
 * Uptime Kuma 1.x and 2.x admin client (NQ-KUMA P2; 2.x profile picked from info.version).
 *
 * Kuma 1.x has no REST write API: monitor administration is socket.io only.
 * Event names and ack shapes below were checked against the uptime-kuma
 * 1.23.16 source (server/server.js socket.on handlers, server/uptime-kuma-server.js
 * sendMonitorList). They live in ONE map (KUMA_EVENTS) so a protocol drift is a
 * one-line fix.
 *
 * Every public method does connect -> login -> op -> disconnect, with the
 * disconnect in a finally on every path (nothing is held between calls, so a
 * leaked socket cannot outlive a request). Hard timeouts on connect, login,
 * each op, and the whole session.
 *
 * The socket factory is injectable (tests pass a fake). The credential is held
 * only in the closure of one client instance; it is never put in an error
 * message, a log line, or a return value.
 *
 * Errors are KumaAdminError with a stable `code`:
 *   not_configured | invalid_input | unreachable | timeout | auth_failed | kuma_error
 */

'use strict';

const crypto = require('crypto');
const maint = require('./maintenanceProtocol'); // NQ-KUMA P8: maintenance + status-page incident protocol

const KUMA_EVENTS = Object.freeze({
  LOGIN: 'login',
  ADD: 'add',
  EDIT: 'editMonitor',
  PAUSE: 'pauseMonitor',
  RESUME: 'resumeMonitor',
  DELETE: 'deleteMonitor',
  GET: 'getMonitor',
  MONITOR_LIST: 'monitorList', // server push after login: object keyed by monitor id
});

// NQ-KUMA P7: per-monitor heartbeat history. Kuma 1.23 server.js:
//   socket.on("getMonitorBeats", async (monitorID, period, callback) => { ... callback({ ok: true, data: list }) })
// where `period` is a number of HOURS back from now and each row is a heartbeat table row
// { id, important, monitor_id, status (0 down, 1 up, 2 pending, 3 maintenance), time ('YYYY-MM-DD HH:mm:ss.SSS' UTC), msg, ping, duration }.
// Recalled from the 1.23.x source; not re-checked against a live instance in P7. It is kept OUT of the
// frozen KUMA_EVENTS map (an existing test pins that map exactly) and lives in this one constant.
const KUMA_BEATS_EVENT = 'getMonitorBeats';
// NQ-KUMA-4 (quox#2217): add a notification channel. Kuma 1.23 server.js:
//   socket.on("addNotification", async (notification, notificationID, callback) => { ... callback({ ok: true, msg: "Saved", id }) })
// notificationID null = a new notification. Kept OUT of the frozen KUMA_EVENTS map (a test pins that map exactly).
const KUMA_ADD_NOTIFICATION_EVENT = 'addNotification';
const QUOX_HOOK_PATH_RE = /^\/api\/v1\/kuma\/hooks\/kh_[0-9a-f]{16}$/;
const QUOX_HOOK_SECRET_RE = /^kks_[A-Za-z0-9_-]{16,128}$/;
const BEAT_STATE = Object.freeze({ 0: 'down', 1: 'up', 2: 'pending', 3: 'maintenance' });
const MAX_BEATS_PERIOD_HOURS = 24 * 366;

const DEFAULT_TIMEOUTS = Object.freeze({ connectMs: 8000, loginMs: 8000, opMs: 15000, sessionMs: 30000 });

// quox#2084: a cold Kuma could miss the 8 s login (a full password login hashes on Kuma's side on every call). The
// token Kuma returns from login is cached here, in memory only, per session key (the org id) + origin + username,
// for a short TTL, and reused via loginByToken. Never logged, never in an error or a return value, never shared
// across keys; no key means no cache.
const KUMA_TOKEN_TTL_MS = 5 * 60 * 1000;
const tokenCache = new Map(); // key -> { token, exp }
function _resetKumaTokenCache() { tokenCache.clear(); }

class KumaAdminError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'KumaAdminError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Input validation (allowlist of fields + types; unknown fields rejected)
// ---------------------------------------------------------------------------

const MONITOR_TYPES = ['http', 'keyword', 'port', 'ping', 'dns'];
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'NS', 'PTR', 'SOA', 'SRV', 'TXT', 'CAA'];
const HOST_RE = /^[A-Za-z0-9._:-]{1,253}$/;
const STATUS_CODE_RE = /^(\d{3}(-\d{3})?)$/;

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const isStr = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

// field -> { types: monitor types it applies to (null = all), check(value) -> error string | null }
const FIELD_RULES = {
  name: { types: null, check: (v) => (isStr(v, 200) ? null : 'name must be a non-empty string up to 200 chars') },
  type: { types: null, check: (v) => (MONITOR_TYPES.includes(v) ? null : `type must be one of ${MONITOR_TYPES.join(', ')}`) },
  description: { types: null, check: (v) => (v === null || (typeof v === 'string' && v.length <= 500) ? null : 'description must be a string up to 500 chars') },
  interval: { types: null, check: (v) => (isInt(v, 20, 86400) ? null : 'interval must be an integer 20..86400 seconds') },
  retryInterval: { types: null, check: (v) => (isInt(v, 20, 86400) ? null : 'retryInterval must be an integer 20..86400 seconds') },
  resendInterval: { types: null, check: (v) => (isInt(v, 0, 1000) ? null : 'resendInterval must be an integer 0..1000') },
  maxretries: { types: null, check: (v) => (isInt(v, 0, 100) ? null : 'maxretries must be an integer 0..100') },
  timeout: { types: null, check: (v) => (typeof v === 'number' && v >= 1 && v <= 86400 ? null : 'timeout must be a number 1..86400 seconds') },
  upsideDown: { types: null, check: (v) => (typeof v === 'boolean' ? null : 'upsideDown must be a boolean') },
  url: {
    types: ['http', 'keyword'],
    check: (v) => {
      if (!isStr(v, 2048)) return 'url must be a non-empty string up to 2048 chars';
      try {
        const u = new URL(v);
        return u.protocol === 'http:' || u.protocol === 'https:' ? null : 'url must be http or https';
      } catch { return 'url is not a valid URL'; }
    },
  },
  method: { types: ['http', 'keyword'], check: (v) => (HTTP_METHODS.includes(v) ? null : `method must be one of ${HTTP_METHODS.join(', ')}`) },
  ignoreTls: { types: ['http', 'keyword'], check: (v) => (typeof v === 'boolean' ? null : 'ignoreTls must be a boolean') },
  maxredirects: { types: ['http', 'keyword'], check: (v) => (isInt(v, 0, 20) ? null : 'maxredirects must be an integer 0..20') },
  accepted_statuscodes: {
    types: ['http', 'keyword'],
    check: (v) => (Array.isArray(v) && v.length > 0 && v.length <= 20 && v.every((c) => typeof c === 'string' && STATUS_CODE_RE.test(c))
      ? null : 'accepted_statuscodes must be a non-empty array of strings like "200-299"'),
  },
  keyword: { types: ['keyword'], check: (v) => (isStr(v, 500) ? null : 'keyword must be a non-empty string up to 500 chars') },
  invertKeyword: { types: ['keyword'], check: (v) => (typeof v === 'boolean' ? null : 'invertKeyword must be a boolean') },
  hostname: { types: ['port', 'ping', 'dns'], check: (v) => (typeof v === 'string' && HOST_RE.test(v) ? null : 'hostname must be a host name or IP (letters, digits, . : - _)') },
  port: { types: ['port', 'dns'], check: (v) => (isInt(v, 1, 65535) ? null : 'port must be an integer 1..65535') },
  dns_resolve_server: { types: ['dns'], check: (v) => (typeof v === 'string' && HOST_RE.test(v) ? null : 'dns_resolve_server must be a host name or IP') },
  dns_resolve_type: { types: ['dns'], check: (v) => (DNS_TYPES.includes(v) ? null : `dns_resolve_type must be one of ${DNS_TYPES.join(', ')}`) },
};

// Required on add, per type (name + type are always required).
const REQUIRED_ON_ADD = {
  http: ['url'],
  keyword: ['url', 'keyword'],
  port: ['hostname', 'port'],
  ping: ['hostname'],
  dns: ['hostname'],
};

/**
 * Validate a monitor payload against the allowlist.
 * @param {object} input
 * @param {{mode:'add'|'edit', existingType?:string}} opts
 * @returns {object} a clean copy containing only allowlisted, validated fields
 * @throws {KumaAdminError} code invalid_input
 */
function validateMonitorInput(input, { mode, existingType } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new KumaAdminError('invalid_input', 'monitor body must be an object');
  }
  const errors = [];
  const unknown = Object.keys(input).filter((k) => !Object.prototype.hasOwnProperty.call(FIELD_RULES, k));
  if (unknown.length) errors.push(`unknown field(s): ${unknown.join(', ')}`);

  const clean = {};
  for (const k of Object.keys(input)) {
    const rule = FIELD_RULES[k];
    if (!rule) continue;
    const err = rule.check(input[k]);
    if (err) errors.push(err); else clean[k] = input[k];
  }

  const effectiveType = clean.type || existingType;
  if (mode === 'add') {
    if (!clean.name) errors.push('name is required');
    if (!clean.type) errors.push('type is required');
  }
  if (mode === 'edit' && Object.keys(clean).length === 0 && !errors.length) {
    errors.push('no editable fields supplied');
  }
  if (effectiveType && MONITOR_TYPES.includes(effectiveType)) {
    for (const k of Object.keys(clean)) {
      const rule = FIELD_RULES[k];
      if (rule.types && !rule.types.includes(effectiveType)) errors.push(`field ${k} does not apply to type ${effectiveType}`);
    }
    if (mode === 'add') {
      for (const k of REQUIRED_ON_ADD[effectiveType] || []) {
        if (clean[k] === undefined) errors.push(`${k} is required for type ${effectiveType}`);
      }
    }
  } else if (mode === 'edit' && existingType) {
    errors.push(`monitors of type ${existingType} cannot be edited through this client`);
  }
  if (errors.length) throw new KumaAdminError('invalid_input', errors.join('; '));
  return clean;
}

function validateMonitorId(id) {
  const n = typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw new KumaAdminError('invalid_input', 'monitor id must be a positive integer');
  return n;
}

/**
 * Build the monitor object Kuma 1.x's `add` handler expects.
 *
 * Kuma 1.23 `add` does bean.import(monitor): EVERY key sent becomes a DB column, so an unknown
 * (e.g. 2.x-only `conditions`) key fails the whole insert with SQLITE_ERROR "no column named ...".
 * Hence: (a) only allowlisted fields can reach here (FIELD_RULES), and (b) the defaults are
 * limited to the keys proven against a live 1.23.17 plus the two the handler dereferences
 * unguarded (accepted_statuscodes, notificationIDList). Anything else keeps its DB default.
 */
const ADD_PAYLOAD_KEYS = Object.freeze([
  'name', 'type', 'interval', 'retryInterval', 'maxretries', 'accepted_statuscodes', 'notificationIDList',
  'url', 'hostname', 'port', 'kafkaProducerBrokers', 'kafkaProducerSaslOptions',
]);

function buildAddPayload(clean, profile, notificationIDList = {}) {
  const interval = clean.interval ?? 60;
  return {
    // Kuma 2.x `add` REQUIRES `conditions` (insert fails without it); 1.23 has no such column and
    // fails WITH it. Verified live on 2.5.7 and 1.23.17. Only the v2 profile sends it.
    ...(profile && profile.major >= 2 ? { conditions: [] } : {}),
    // Kuma applies "default enabled" notifications only in its own UI; the socket `add` stores exactly
    // what it is sent. The caller passes the active defaults so an API-added monitor alerts like a UI one.
    notificationIDList: { ...notificationIDList },
    accepted_statuscodes: ['200-299'],
    maxretries: 0,
    retryInterval: interval,
    kafkaProducerBrokers: [],
    kafkaProducerSaslOptions: { mechanism: 'None' },
    ...clean,
    interval,
  };
}

// ---------------------------------------------------------------------------
// Protocol profile, picked from the `info` event Kuma emits after login (info.version).
// ---------------------------------------------------------------------------

/** Parse a Kuma version string ('2.5.7', '1.23.17') into a profile. Unknown/absent -> major 1. */
function profileFromVersion(version) {
  const m = typeof version === 'string' ? /^v?(\d+)\.(\d+)/.exec(version.trim()) : null;
  if (!m) return { major: 1, version: null, known: false };
  return { major: Number(m[1]) >= 2 ? 2 : 1, version: version.trim().slice(0, 40), known: true };
}

// Kuma 2.x acks carry i18n KEYS in `msg`, not sentences. Known keys -> plain text; unknown pass through.
const I18N_ACK = Object.freeze({
  successAdded: 'Monitor added.',
  successEdited: 'Monitor saved.',
  successPaused: 'Monitor paused.',
  successResumed: 'Monitor resumed.',
  successDeleted: 'Monitor deleted.',
  authInvalidToken: 'Invalid two-factor token.',
  authIncorrectCreds: 'Incorrect username or password.',
  authUserInactiveOrDeleted: 'The account is inactive or deleted.',
});

function humanMsg(msg) {
  if (typeof msg !== 'string') return msg;
  return Object.prototype.hasOwnProperty.call(I18N_ACK, msg) ? I18N_ACK[msg] : msg;
}

/** Reduce Kuma's monitor JSON to the safe, stable shape we expose. No secrets. */
const URL_TYPES = new Set(['http', 'keyword', 'json-query', 'real-browser']);
const PLACEHOLDER_URL = /^https?:\/\/?$/i;

/**
 * What a monitor watches, as one display string. Kuma stores the placeholder url 'https://' on
 * port/ping/dns monitors; those show hostname[:port], never the placeholder.
 */
function targetOf(type, url, hostname, port) {
  const host = hostname ? `${hostname}${port != null && port !== '' ? `:${port}` : ''}` : null;
  const realUrl = url && !PLACEHOLDER_URL.test(String(url).trim()) ? url : null;
  if (type && !URL_TYPES.has(type) && host) return host;
  return realUrl || host || null;
}

function normalizeMonitor(m) {
  if (!m || typeof m !== 'object') return null;
  const type = m.type ?? null;
  const placeholder = m.url != null && PLACEHOLDER_URL.test(String(m.url).trim());
  return {
    id: m.id ?? null,
    name: m.name ?? null,
    type,
    url: placeholder && type && !URL_TYPES.has(type) ? null : (m.url ?? null),
    hostname: m.hostname ?? null,
    port: m.port ?? null,
    interval: m.interval ?? null,
    active: m.active === undefined ? null : !!m.active,
    tags: Array.isArray(m.tags) ? m.tags.map((t) => ({ name: t.name ?? null, value: t.value ?? '' })) : [],
    // Only host-based monitors (port/ping/dns/...) carry a target: hostname[:port], never Kuma's placeholder url.
    ...(type && !URL_TYPES.has(type) && m.hostname ? { target: targetOf(type, m.url, m.hostname, m.port) } : {}),
  };
}

/**
 * Kuma `notificationList` push -> [{id, name, active, isDefault}]. Each row's `config` holds the
 * channel's secrets (webhook URLs, SMTP passwords): it is never read, kept, logged or returned.
 */
function normalizeNotifications(list) {
  if (!Array.isArray(list)) return null;
  return list.filter((n) => n && n.id != null).map((n) => ({
    id: Number(n.id),
    name: n.name == null ? null : String(n.name).slice(0, 80),
    active: n.active === undefined ? true : !!Number(n.active),
    isDefault: !!Number(n.isDefault ?? n.is_default ?? 0),
  }));
}

/**
 * NQ-KUMA-4: the webhook notifications in a `notificationList` push, reduced to {id, name, active, isDefault, path}
 * where path is ONLY the pathname of the webhook URL (no host, query or headers). Used to find a notification that
 * already posts to a Quox hook; nothing else from `config` is read, kept or returned.
 */
function webhookPaths(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const n of list) {
    if (!n || n.id == null) continue;
    let path = null;
    try {
      const cfg = typeof n.config === 'string' ? JSON.parse(n.config) : (n.config || {});
      if (cfg && cfg.type === 'webhook' && typeof cfg.webhookURL === 'string') path = new URL(cfg.webhookURL).pathname.replace(/\/+$/, '');
    } catch { path = null; }
    if (path) out.push({ id: Number(n.id), name: n.name == null ? null : String(n.name).slice(0, 80), active: n.active === undefined ? true : !!Number(n.active), isDefault: !!Number(n.isDefault ?? n.is_default ?? 0), path });
  }
  return out;
}

/** Active default notifications as Kuma's notificationIDList shape ({id: true}). */
function defaultAlertIds(notifs) {
  const out = {};
  for (const n of notifs || []) if (n.active && n.isDefault) out[n.id] = true;
  return out;
}

/** The alerts a monitor carries, by name; null when Kuma sent no notification list (unknown, not none). */
function alertsOf(monitor, notifs) {
  if (!notifs) return null;
  const ids = Object.entries((monitor && monitor.notificationIDList) || {}).filter(([, on]) => on).map(([k]) => Number(k));
  return ids.map((id) => {
    const n = notifs.find((x) => x.id === id);
    return { id, name: n ? n.name : null };
  });
}

/** `{alerts}` when known, `{}` when Kuma sent no notification list: absent means unknown, [] means none. */
function alertsField(monitor, notifs) {
  const a = alertsOf(monitor, notifs);
  return a === null ? {} : { alerts: a };
}

/** Kuma heartbeat row -> stable shape. Kuma stores UTC without a zone suffix. */
function normalizeBeat(b) {
  if (!b || typeof b !== 'object') return null;
  const raw = typeof b.time === 'string' ? b.time.trim() : '';
  const iso = raw && !/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw.replace(' ', 'T');
  const ts = Date.parse(iso);
  const status = Number(b.status);
  if (!Number.isFinite(ts) || ![0, 1, 2, 3].includes(status)) return null;
  return { status, time: new Date(ts).toISOString(), ts, msg: b.msg == null ? '' : String(b.msg).slice(0, 200), ping: b.ping == null ? null : Number(b.ping), important: !!b.important };
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238, SHA1, 30s, 6 digits) for Kuma admin accounts with 2FA on
// ---------------------------------------------------------------------------

function base32Decode(s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(s).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new KumaAdminError('auth_failed', 'totp_secret is not valid base32');
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

function totp(secretBase32, nowMs = Date.now()) {
  const counter = Math.floor(nowMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const h = crypto.createHmac('sha1', base32Decode(secretBase32)).update(buf).digest();
  const off = h[h.length - 1] & 0xf;
  const code = (h.readUInt32BE(off) & 0x7fffffff) % 1000000;
  return String(code).padStart(6, '0');
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

function defaultSocketFactory(url, opts) {
  // Lazy require: the dependency is only needed on a real call, and tests inject a fake.
  const { io } = require('socket.io-client');
  return io(url, opts);
}

/** Run a maintenanceProtocol validator, surfacing its error as the client's stable invalid_input. */
function asKuma(fn) {
  try { return fn(); } catch (err) {
    if (err instanceof maint.ProtocolError) throw new KumaAdminError('invalid_input', err.message);
    throw err;
  }
}

function safeMsg(msg) {
  const s = humanMsg(typeof msg === 'string' ? msg : (msg && msg.message) || 'unknown error');
  return s.replace(/[\r\n]+/g, ' ').slice(0, 300);
}

/**
 * @param {{baseUrl:string, username:string, password:string, totpSecret?:string}} creds
 * @param {{socketFactory?:Function, timeouts?:object, now?:Function}} [opts]
 */
function createKumaAdminClient(creds, opts = {}) {
  const { baseUrl, username, password, totpSecret } = creds || {};
  if (!baseUrl || !username || !password) {
    throw new KumaAdminError('not_configured', 'Uptime Kuma credential needs base_url, username and password');
  }
  let origin;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    origin = u.origin + (u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '');
  } catch {
    throw new KumaAdminError('not_configured', 'Uptime Kuma base_url is not a valid http(s) URL');
  }
  const factory = opts.socketFactory || defaultSocketFactory;
  const T = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts || {}) };
  const now = opts.now || Date.now;

  function emitAck(socket, event, payload, ms) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma did not answer ${event} within ${ms}ms`)), ms);
      const cb = (res) => { clearTimeout(timer); resolve(res); };
      try {
        if (payload === undefined) socket.emit(event, cb); else socket.emit(event, payload, cb);
      } catch (err) { clearTimeout(timer); reject(new KumaAdminError('unreachable', safeMsg(err))); }
    });
  }

  function waitConnect(socket) {
    return new Promise((resolve, reject) => {
      if (socket.connected) { resolve(); return; }
      const timer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma did not accept a connection within ${T.connectMs}ms`)), T.connectMs);
      socket.on('connect', () => { clearTimeout(timer); resolve(); });
      socket.on('connect_error', (err) => { clearTimeout(timer); reject(new KumaAdminError('unreachable', `Uptime Kuma unreachable: ${safeMsg(err)}`)); });
    });
  }

  const cacheKey = (typeof opts.sessionKey === 'string' && opts.sessionKey.trim()) ? `${opts.sessionKey}\u0000${origin}\u0000${username}` : null;

  // quox#2084: one retry when a login emit times out (a cold Kuma); any other failure is not retried.
  async function emitLogin(socket, payload) {
    try {
      return await emitAck(socket, KUMA_EVENTS.LOGIN, payload, T.loginMs);
    } catch (err) {
      if (!(err instanceof KumaAdminError) || err.code !== 'timeout') throw err;
      return emitAck(socket, KUMA_EVENTS.LOGIN, payload, T.loginMs);
    }
  }

  async function login(socket) {
    if (cacheKey) {
      const hit = tokenCache.get(cacheKey);
      if (hit && hit.exp > now()) {
        const r = await emitAck(socket, 'loginByToken', hit.token, T.loginMs).catch(() => null);
        if (r && r.ok === true) return;
        tokenCache.delete(cacheKey); // refused or no answer: fall back to a password login below
      } else if (hit) {
        tokenCache.delete(cacheKey);
      }
    }
    let res = await emitLogin(socket, { username, password, token: '' });
    if (res && res.tokenRequired) {
      if (!totpSecret) throw new KumaAdminError('auth_failed', 'Uptime Kuma account has 2FA enabled but the credential has no totp_secret');
      res = await emitLogin(socket, { username, password, token: totp(totpSecret, now()) });
    }
    if (!res || res.ok !== true) throw new KumaAdminError('auth_failed', `Uptime Kuma login refused: ${safeMsg(res && res.msg)}`);
    if (cacheKey && typeof res.token === 'string' && res.token) tokenCache.set(cacheKey, { token: res.token, exp: now() + KUMA_TOKEN_TTL_MS });
  }

  async function withSession(fn) {
    let socket = null;
    let sessionTimer = null;
    try {
      const run = (async () => {
        socket = factory(origin, { transports: ['websocket'], reconnection: false, timeout: T.connectMs, forceNew: true });
        // Register the monitorList listener BEFORE login: the server pushes it during login.
        let list = null; const listWaiters = [];
        socket.on(KUMA_EVENTS.MONITOR_LIST, (l) => { list = l; listWaiters.splice(0).forEach((w) => w(l)); });
        const waitList = () => new Promise((resolve, reject) => {
          if (list) { resolve(list); return; }
          const timer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma did not send monitorList within ${T.opMs}ms`)), T.opMs);
          listWaiters.push((l) => { clearTimeout(timer); resolve(l); });
        });
        // Kuma emits `info` ({version, ...}) after login; it picks the protocol profile (1.x vs 2.x).
        let info = null; const infoWaiters = [];
        // Both 1.23 and 2.5 first send a version-less info on connect; only a versioned one decides the profile.
        // NQ-KUMA: every info event carries the server's zone; keep it (even the version-less one) so maintenance times can be read as UTC.
        const serverTime = { timezone: null, offset: null };
        socket.on('info', (i) => {
          if (i && typeof i.serverTimezone === 'string' && i.serverTimezone) serverTime.timezone = i.serverTimezone;
          if (i && typeof i.serverTimezoneOffset === 'string' && i.serverTimezoneOffset) serverTime.offset = i.serverTimezoneOffset;
        });
        socket.on('info', (i) => { if (!i || typeof i.version !== 'string') return; info = i; infoWaiters.splice(0).forEach((w) => w(i)); });
        const waitInfo = () => new Promise((resolve) => {
          if (info) { resolve(info); return; }
          const timer = setTimeout(() => resolve(null), Math.min(1500, Math.max(20, Math.floor(T.opMs / 4))));
          infoWaiters.push((i) => { clearTimeout(timer); resolve(i); });
        });
        // NQ-KUMA P8: Kuma pushes `maintenanceList` after getMaintenanceList; wait for the NEXT push.
        const maintWaiters = [];
        socket.on(maint.MAINT_EVENTS.LIST_PUSH, (l) => { maintWaiters.splice(0).forEach((w) => w(l)); });
        const nextMaintList = () => new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma did not send maintenanceList within ${T.opMs}ms`)), T.opMs);
          maintWaiters.push((l) => { clearTimeout(timer); resolve(l); });
        });
        // Kuma pushes `notificationList` during login; ids/names/flags only, config (secrets) dropped at once.
        let notifs; const notifWaiters = []; let hookPaths = null;
        socket.on('notificationList', (l) => { notifs = normalizeNotifications(l); hookPaths = webhookPaths(l); notifWaiters.splice(0).forEach((w) => w(notifs)); });
        const webhookByPath = (p) => (hookPaths || []).find((n) => n.path === p) || null;
        const waitNotifs = () => new Promise((resolve) => {
          if (notifs !== undefined) { resolve(notifs); return; }
          const timer = setTimeout(() => resolve(null), Math.min(1500, Math.max(20, Math.floor(T.opMs / 4))));
          notifWaiters.push((n) => { clearTimeout(timer); resolve(n); });
        });
        // NQ-KUMA-11: Kuma pushes `uptime` (monitorID, periodHours, ratio 0..1) for 24 and 720 after login
        // (Monitor.sendStats in afterLogin). The board reads the 720h (30d) figure from here instead of
        // pulling 30 days of heartbeats. Best effort: a value that has not arrived is unknown (null).
        const uptimes = new Map(); const uptimeWaiters = [];
        socket.on('uptime', (monitorID, period, value) => {
          const n = Number(value);
          if (!Number.isFinite(n)) return;
          uptimes.set(`${monitorID}_${period}`, n);
          uptimeWaiters.slice().forEach((w) => w());
        });
        const waitUptimes = (ids, period, ms) => new Promise((resolve) => {
          const done = () => ids.every((id) => uptimes.has(`${id}_${period}`));
          const read = () => Object.fromEntries(ids.map((id) => [id, uptimes.has(`${id}_${period}`) ? uptimes.get(`${id}_${period}`) : null]));
          if (done()) { resolve(read()); return; }
          let timer = null;
          const w = () => { if (!done()) return; clearTimeout(timer); const i = uptimeWaiters.indexOf(w); if (i >= 0) uptimeWaiters.splice(i, 1); resolve(read()); };
          timer = setTimeout(() => { const i = uptimeWaiters.indexOf(w); if (i >= 0) uptimeWaiters.splice(i, 1); resolve(read()); }, Math.max(0, ms));
          uptimeWaiters.push(w);
        });
        await waitConnect(socket);
        await login(socket);
        const profile = profileFromVersion(((await waitInfo()) || {}).version);
        if (!profile.known) console.warn('[uptimeKuma] server version unknown (no info.version after login); using the Kuma 1.x protocol profile');
        return fn({ socket, waitList, waitNotifs, nextMaintList, profile, serverTime, webhookByPath, waitUptimes });
      })();
      const guard = new Promise((_, reject) => {
        sessionTimer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma session exceeded ${T.sessionMs}ms`)), T.sessionMs);
      });
      run.catch(() => {}); // the race below owns the rejection
      return await Promise.race([run, guard]);
    } catch (err) {
      if (err instanceof KumaAdminError) throw err;
      throw new KumaAdminError('unreachable', safeMsg(err));
    } finally {
      if (sessionTimer) clearTimeout(sessionTimer);
      if (socket) { try { socket.disconnect(); } catch { /* disconnect must never mask the real result */ } }
    }
  }

  async function ackOp(socket, event, payload) {
    const res = await emitAck(socket, event, payload, T.opMs);
    if (!res || res.ok !== true) throw new KumaAdminError('kuma_error', safeMsg(res && res.msg) || 'Uptime Kuma refused the operation');
    return res;
  }

  // NQ-KUMA P8: events with more than one argument before the ack (addMonitorMaintenance(id, monitors, cb)).
  async function ackOpN(socket, event, args) {
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma did not answer ${event} within ${T.opMs}ms`)), T.opMs);
      try { socket.emit(event, ...args, (r) => { clearTimeout(timer); resolve(r); }); } catch (err) { clearTimeout(timer); reject(new KumaAdminError('unreachable', safeMsg(err))); }
    });
    if (!res || res.ok !== true) throw new KumaAdminError('kuma_error', safeMsg(res && res.msg) || 'Uptime Kuma refused the operation');
    return res;
  }

  // 2.x acks carry i18n keys in msg: surface the plain-text form (1.x results stay unchanged).
  function ackNote(profile, res) {
    return profile && profile.major >= 2 && res && typeof res.msg === 'string' ? { message: humanMsg(res.msg) } : {};
  }

  // Pre-flight read: proves the monitor exists and captures its name for the evidence envelope
  // (a deleted monitor's name is otherwise gone).
  // Kuma 1.23's getMonitor throws on an unknown id (its callback gets a "Cannot read properties
  // of null (reading 'toJSON')" message). Map that to a typed not_found; never leak the internal text.
  async function getAck(socket, mid) {
    try {
      return await ackOp(socket, KUMA_EVENTS.GET, mid);
    } catch (err) {
      if (err instanceof KumaAdminError && err.code === 'kuma_error' && /Cannot read properties of null \(reading 'toJSON'\)/i.test(err.message)) {
        throw new KumaAdminError('not_found', `monitor ${mid} not found`);
      }
      throw err;
    }
  }

  async function currentMonitor(socket, mid) {
    const cur = (await getAck(socket, mid)).monitor;
    if (!cur) throw new KumaAdminError('not_found', `monitor ${mid} not found`);
    return cur;
  }

  function validateBeatsPeriod(periodHours) {
    const hours = Number(periodHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_BEATS_PERIOD_HOURS) {
      throw new KumaAdminError('invalid_input', `period must be an integer 1..${MAX_BEATS_PERIOD_HOURS} hours`);
    }
    return hours;
  }

  async function fetchBeats(socket, mid, hours) {
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new KumaAdminError('timeout', `Uptime Kuma did not answer ${KUMA_BEATS_EVENT} within ${T.opMs}ms`)), T.opMs);
      try { socket.emit(KUMA_BEATS_EVENT, mid, hours, (r) => { clearTimeout(timer); resolve(r); }); } catch (err) { clearTimeout(timer); reject(new KumaAdminError('unreachable', safeMsg(err))); }
    });
    if (!res || res.ok !== true || !Array.isArray(res.data)) {
      throw new KumaAdminError('kuma_error', safeMsg(res && res.msg) || 'Uptime Kuma refused the heartbeat request');
    }
    return res.data.map(normalizeBeat).filter(Boolean).sort((x, y) => x.ts - y.ts);
  }

  const api = {
    async listMonitors() {
      return (await api.listMonitorsWithMeta()).monitors;
    },

    /** Same as listMonitors, plus the detected server version ({monitors, kumaVersion|null}). */
    async listMonitorsWithMeta() {
      return withSession(async ({ waitList, waitNotifs, profile }) => {
        const list = await waitList();
        const notifs = await waitNotifs();
        const monitors = Object.values(list || {}).map((m) => ({ ...normalizeMonitor(m), ...alertsField(m, notifs) }));
        return { monitors, kumaVersion: profile.version };
      });
    },

    /**
     * NQ-KUMA-3: live state of every monitor in ONE session (list + beats each).
     * status = latest beat as a name (up/down/pending/maintenance), 'paused' for paused monitors,
     * 'unknown' when there are no beats. uptime24h = up/(up+down) as a 2dp string, maintenance and
     * pending excluded; null when there are no up/down beats.
     */
    async liveStatus(opts = {}) {
      return (await api.liveStatusWithMeta(opts)).monitors;
    },

    /** Same as liveStatus, plus the detected server version ({monitors, kumaVersion|null}). */
    async liveStatusWithMeta(opts = {}) {
      const hours = validateBeatsPeriod(opts.hours == null ? 24 : opts.hours);
      return withSession(async ({ socket, waitList, profile }) => {
        const list = await waitList();
        const mons = Object.values(list || {}).map(normalizeMonitor).filter(Boolean);
        const out = [];
        for (const m of mons) {
          const beats = m.id == null ? [] : await fetchBeats(socket, validateMonitorId(m.id), hours);
          const last = beats.length ? beats[beats.length - 1] : null;
          let up = 0; let down = 0;
          for (const b of beats) { if (b.status === 1) up += 1; else if (b.status === 0) down += 1; }
          out.push({
            id: m.id, name: m.name, type: m.type, target: m.target || targetOf(m.type, m.url, m.hostname, m.port), active: m.active,
            status: m.active === false ? 'paused' : (last ? BEAT_STATE[last.status] : 'unknown'),
            ping: last && last.ping != null ? last.ping : null,
            message: last && last.msg ? last.msg : null,
            time: last ? last.time : null,
            uptime24h: up + down > 0 ? ((up / (up + down)) * 100).toFixed(2) : null,
          });
        }
        return { monitors: out, kumaVersion: profile.version };
      });
    },

    /**
     * NQ-KUMA-11: everything `quox kuma board` draws, in ONE session: per monitor the live state (as
     * liveStatus), its last `limit` beats ({status, ping, time}, oldest first), avgPing over the beat
     * window (`hours`), uptime24h from the beats, and uptime30d from Kuma's own pushed 720h figure
     * (null when Kuma did not send it within `settleMs`). Read-only.
     */
    async boardWithMeta(opts = {}) {
      const hours = validateBeatsPeriod(opts.hours == null ? 24 : opts.hours);
      const limit = Math.max(1, Math.min(200, Number.isInteger(opts.limit) ? opts.limit : 50));
      const settleMs = Number.isFinite(opts.settleMs) ? opts.settleMs : 2500;
      return withSession(async ({ socket, waitList, profile, waitUptimes }) => {
        const list = await waitList();
        const mons = Object.values(list || {}).map(normalizeMonitor).filter(Boolean);
        const out = [];
        for (const m of mons) {
          const beats = m.id == null ? [] : await fetchBeats(socket, validateMonitorId(m.id), hours);
          const last = beats.length ? beats[beats.length - 1] : null;
          let up = 0; let down = 0; let pingSum = 0; let pingN = 0;
          for (const b of beats) {
            if (b.status === 1) up += 1; else if (b.status === 0) down += 1;
            if (b.ping != null && Number.isFinite(b.ping)) { pingSum += b.ping; pingN += 1; }
          }
          out.push({
            id: m.id, name: m.name, type: m.type, target: m.target || targetOf(m.type, m.url, m.hostname, m.port), active: m.active,
            status: m.active === false ? 'paused' : (last ? BEAT_STATE[last.status] : 'unknown'),
            ping: last && last.ping != null ? last.ping : null,
            avgPing: pingN ? Math.round(pingSum / pingN) : null,
            message: last && last.msg ? last.msg : null,
            time: last ? last.time : null,
            uptime24h: up + down > 0 ? ((up / (up + down)) * 100).toFixed(2) : null,
            uptime30d: null,
            beats: beats.slice(-limit).map((b) => ({ status: b.status, ping: b.ping, time: b.time })),
          });
        }
        const ids = out.map((m) => m.id).filter((id) => id != null);
        const u30 = ids.length ? await waitUptimes(ids, 720, settleMs) : {};
        for (const m of out) if (u30[m.id] != null) m.uptime30d = (u30[m.id] * 100).toFixed(2);
        return { monitors: out, kumaVersion: profile.version, hours, limit };
      });
    },

    async getMonitor(id) {
      const mid = validateMonitorId(id);
      return withSession(async ({ socket, waitNotifs }) => {
        const res = await getAck(socket, mid);
        if (!res.monitor) throw new KumaAdminError('not_found', `monitor ${mid} not found`);
        return { ...normalizeMonitor(res.monitor), ...alertsField(res.monitor, await waitNotifs()) };
      });
    },

    async addMonitor(input) {
      const clean = validateMonitorInput(input, { mode: 'add' });
      return withSession(async ({ socket, profile, waitNotifs }) => {
        const notifs = await waitNotifs();
        const defaults = defaultAlertIds(notifs);
        const res = await ackOp(socket, KUMA_EVENTS.ADD, buildAddPayload(clean, profile, defaults));
        return { id: res.monitorID ?? null, name: clean.name, type: clean.type, ...alertsField({ notificationIDList: defaults }, notifs), ...ackNote(profile, res) };
      });
    },

    /**
     * Attach every active default notification (the Quox webhook) to an existing monitor. Monitors
     * added over the API before 2026-10-27 carry none, so Quox never heard when they went down.
     * Read-modify-write like editMonitor; a monitor already carrying every default is left alone.
     */
    async wireDefaultAlerts(id) {
      const mid = validateMonitorId(id);
      return withSession(async ({ socket, profile, waitNotifs }) => {
        const cur = await currentMonitor(socket, mid);
        const notifs = await waitNotifs();
        if (!notifs) throw new KumaAdminError('kuma_error', 'Uptime Kuma sent no notification list, so the alerts cannot be checked');
        const defaults = defaultAlertIds(notifs);
        if (!Object.keys(defaults).length) throw new KumaAdminError('no_default_alert', 'Uptime Kuma has no active default notification to attach (set the Quox webhook as default enabled)');
        const have = cur.notificationIDList || {};
        const changed = Object.keys(defaults).some((k) => !have[k]);
        const next = { ...have, ...defaults };
        if (changed) {
          // Full object back (Kuma's editMonitor overwrites every column); secrets go to Kuma only.
          const res = await ackOp(socket, KUMA_EVENTS.EDIT, { ...cur, id: mid, notificationIDList: next });
          return { id: mid, name: cur.name ?? null, alerts: alertsOf({ notificationIDList: next }, notifs), changed: true, ...ackNote(profile, res) };
        }
        return { id: mid, name: cur.name ?? null, alerts: alertsOf({ notificationIDList: next }, notifs), changed: false };
      });
    },

    /**
     * NQ-KUMA-4 (quox#2217): register a Quox Kuma alert hook as a DEFAULT webhook notification (applyExisting false:
     * existing monitors are attached one approval at a time with wireDefaultAlerts). Idempotent: a webhook already
     * posting to this hook path is returned as {created:false} and mintSecret is never called. Otherwise mintSecret()
     * supplies the hook secret JUST IN TIME; it goes to Kuma in the X-Quox-Kuma-Secret header the intake verifies and
     * is never returned, logged or put in an error.
     * @param {{name:string, url:string, hookPath:string, mintSecret:()=>Promise<string>|string}} p
     */
    async addQuoxHookNotification(p) {
      const { name, url, hookPath, mintSecret } = p || {};
      if (typeof hookPath !== 'string' || !QUOX_HOOK_PATH_RE.test(hookPath)) throw new KumaAdminError('invalid_input', 'hookPath must be /api/v1/kuma/hooks/<hook id>');
      let u;
      try { u = new URL(String(url || '')); } catch { u = null; }
      if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash || u.pathname !== hookPath) {
        throw new KumaAdminError('invalid_input', 'url must be an http(s) URL whose path is the hook path, with no credentials or query');
      }
      if (typeof name !== 'string' || !name.trim() || name.length > 80) throw new KumaAdminError('invalid_input', 'name must be 1..80 characters');
      if (typeof mintSecret !== 'function') throw new KumaAdminError('invalid_input', 'mintSecret is required');
      return withSession(async ({ socket, profile, waitNotifs, webhookByPath }) => {
        const notifs = await waitNotifs();
        if (!notifs) throw new KumaAdminError('kuma_error', 'Uptime Kuma sent no notification list, so an existing Quox notification cannot be ruled out');
        const have = webhookByPath(hookPath);
        if (have) return { id: have.id, name: have.name, created: false, isDefault: have.isDefault, active: have.active };
        let secret = await mintSecret();
        if (typeof secret !== 'string' || !QUOX_HOOK_SECRET_RE.test(secret)) throw new KumaAdminError('invalid_input', 'the minted hook secret has the wrong shape');
        const payload = {
          name: name.trim(),
          type: 'webhook',
          isDefault: true,
          applyExisting: false,
          webhookURL: u.toString(),
          webhookContentType: 'json',
          webhookAdditionalHeaders: JSON.stringify({ 'X-Quox-Kuma-Secret': secret }),
        };
        secret = null;
        const res = await ackOpN(socket, KUMA_ADD_NOTIFICATION_EVENT, [payload, null]);
        return { id: res.id ?? null, name: payload.name, created: true, isDefault: true, ...ackNote(profile, res) };
      });
    },

    async editMonitor(id, patch) {
      const mid = validateMonitorId(id);
      return withSession(async ({ socket, profile }) => {
        // Kuma's editMonitor overwrites EVERY column from the object it is sent, so a partial
        // patch would null the rest. Read the full monitor, merge, send the whole thing.
        const cur = await currentMonitor(socket, mid);
        const clean = validateMonitorInput(patch, { mode: 'edit', existingType: cur.type });
        const merged = { ...cur, ...clean, id: mid };
        if (clean.interval !== undefined && clean.timeout === undefined && typeof cur.timeout === 'number') {
          merged.timeout = Math.min(cur.timeout, Math.round(clean.interval * 0.8));
        }
        // The merged object carries every column (secrets included on 2.x): sent to Kuma, never logged or returned.
        const res = await ackOp(socket, KUMA_EVENTS.EDIT, merged);
        return { id: mid, name: merged.name, type: merged.type, ...ackNote(profile, res) };
      });
    },

    async pauseMonitor(id) {
      const mid = validateMonitorId(id);
      return withSession(async ({ socket, profile }) => {
        const cur = await currentMonitor(socket, mid);
        const res = await ackOp(socket, KUMA_EVENTS.PAUSE, mid);
        return { id: mid, name: cur.name ?? null, active: false, ...ackNote(profile, res) };
      });
    },

    async resumeMonitor(id) {
      const mid = validateMonitorId(id);
      return withSession(async ({ socket, profile }) => {
        const cur = await currentMonitor(socket, mid);
        const res = await ackOp(socket, KUMA_EVENTS.RESUME, mid);
        return { id: mid, name: cur.name ?? null, active: true, ...ackNote(profile, res) };
      });
    },

    /**
     * Heartbeat history for one monitor over the last `periodHours` hours (Kuma has no arbitrary
     * from/to; callers filter). Returns normalised, time-ascending beats:
     * { status, time (ISO UTC), ts (epoch ms), msg, ping, important }.
     */
    async getMonitorBeats(id, periodHours) {
      const mid = validateMonitorId(id);
      const hours = validateBeatsPeriod(periodHours);
      return withSession(async ({ socket }) => fetchBeats(socket, mid, hours));
    },

    /** Same, for many monitors in ONE session. Returns { [monitorId]: beats[] }; one failing monitor fails the call. */
    async getMonitorsBeats(ids, periodHours) {
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) throw new KumaAdminError('invalid_input', 'ids must be a non-empty array of up to 500 monitor ids');
      const mids = ids.map(validateMonitorId);
      const hours = validateBeatsPeriod(periodHours);
      return withSession(async ({ socket }) => {
        const out = {};
        for (const mid of mids) out[mid] = await fetchBeats(socket, mid, hours);
        return out;
      });
    },

    async deleteMonitor(id) {
      const mid = validateMonitorId(id);
      return withSession(async ({ socket, profile }) => {
        const cur = await currentMonitor(socket, mid);
        const res = await ackOp(socket, KUMA_EVENTS.DELETE, mid);
        return { id: mid, name: cur.name ?? null, deleted: true, ...ackNote(profile, res) };
      });
    },

    // ---- NQ-KUMA P8: maintenance windows + status-page incidents (protocol: maintenanceProtocol.js) ----
    async listMaintenance() {
      return withSession(async ({ socket, nextMaintList }) => {
        const pushed = nextMaintList();
        pushed.catch(() => {}); // the ack below owns the failure path
        await ackOp(socket, maint.MAINT_EVENTS.GET_LIST);
        const list = await pushed;
        return Object.values(list || {}).map(maint.normalizeMaintenance);
      });
    },

    /** listMaintenance plus the server's zone from the `info` event, so a reader can turn Kuma's zoneless times into UTC. */
    async listMaintenanceWithMeta() {
      return withSession(async ({ socket, nextMaintList, serverTime }) => {
        const pushed = nextMaintList();
        pushed.catch(() => {});
        await ackOp(socket, maint.MAINT_EVENTS.GET_LIST);
        const list = await pushed;
        return { windows: Object.values(list || {}).map(maint.normalizeMaintenance), serverTimezone: serverTime.timezone, serverTimezoneOffset: serverTime.offset };
      });
    },

    async openMaintenance(input) {
      const w = asKuma(() => maint.validateWindow(input, { now: now() }));
      return withSession(async ({ socket }) => {
        const res = await ackOp(socket, maint.MAINT_EVENTS.ADD, maint.buildMaintenancePayload(w));
        const mid = res.maintenanceID;
        if (!Number.isInteger(mid)) throw new KumaAdminError('kuma_error', 'Uptime Kuma did not return a maintenance id');
        try {
          await ackOpN(socket, maint.MAINT_EVENTS.ADD_MONITORS, [mid, w.monitor_ids.map((id) => ({ id }))]);
        } catch (err) {
          try { await ackOp(socket, maint.MAINT_EVENTS.DELETE, mid); } catch { /* best effort: an empty window silences nothing */ }
          throw err;
        }
        return { id: mid, title: w.title, start: w.start, end: w.end, monitor_ids: w.monitor_ids };
      });
    },

    async endMaintenance(id) {
      const mid = asKuma(() => maint.validateMaintenanceId(id));
      return withSession(async ({ socket, nextMaintList }) => {
        const pushed = nextMaintList();
        pushed.catch(() => {});
        await ackOp(socket, maint.MAINT_EVENTS.GET_LIST);
        const cur = Object.values((await pushed) || {}).find((m) => m && Number(m.id) === mid);
        if (!cur) throw new KumaAdminError('kuma_error', `maintenance ${mid} not found`);
        // pause, not delete: the window stays in Kuma's history, and a paused window silences nothing.
        await ackOp(socket, maint.MAINT_EVENTS.PAUSE, mid);
        return { id: mid, title: cur.title ?? null, ended: true };
      });
    },

    async postStatusIncident(slug, incident) {
      const s = asKuma(() => maint.validateSlug(slug));
      const inc = asKuma(() => maint.validateIncident(incident));
      return withSession(async ({ socket }) => {
        const res = await ackOpN(socket, maint.MAINT_EVENTS.POST_INCIDENT, [s, inc]);
        return { slug: s, id: (res.incident && res.incident.id) ?? null, title: inc.title, style: inc.style };
      });
    },

    async unpinStatusIncident(slug) {
      const s = asKuma(() => maint.validateSlug(slug));
      return withSession(async ({ socket }) => {
        await ackOp(socket, maint.MAINT_EVENTS.UNPIN_INCIDENT, s);
        return { slug: s, unpinned: true };
      });
    },
  };
  return api;
}

module.exports = {
  createKumaAdminClient,
  KUMA_TOKEN_TTL_MS,
  _resetKumaTokenCache,
  KumaAdminError,
  KUMA_EVENTS,
  KUMA_BEATS_EVENT,
  KUMA_ADD_NOTIFICATION_EVENT,
  normalizeBeat,
  MONITOR_TYPES,
  validateMonitorInput,
  validateMonitorId,
  asKuma,
  buildAddPayload,
  profileFromVersion,
  humanMsg,
  ADD_PAYLOAD_KEYS,
  normalizeMonitor,
  totp,
};
