'use strict';
/**
 * QLLAMA P4: handlers for the push ingest and the hw / token routes (wired in server.js).
 *
 *   POST /api/v1/llama/telemetry        qllama pushes one snapshot. Authenticated ONLY by a host push token
 *                                       (Authorization: Bearer qlt.<id>.<secret>); the token names org + host.
 *                                       Allowlisted in utils/collectorAuthGate.js (no Quox JWT on the host).
 *   GET  /api/v1/llama/hw[?host=<id>]   latest summary, its age and the 24 h history, caller org only
 *   GET  /api/v1/llama/watch[?host=<id>&minutes=60]  QLLAMA P4b: that history over the last N minutes (1..1440)
 *                                       summarised per metric (lib/qllama/watch.js); no data is a 200 empty answer
 *   GET  /api/v1/llama/tokens[?host=]   the org's push tokens (no hash, no token)
 *   POST /api/v1/llama/tokens/claim     {approval_id}: the requester's one-time plaintext for an approved token
 *
 * Ingest order (ingestPre runs BEFORE the blanket 1mb express.json in server.js, so the 256 KB cap is the one
 * that applies): token auth (401, no detail) -> per-token rate limit (429) -> 256 KB JSON parser (413 before
 * parsing) -> handler (schema check 400, store, 202). Nothing from the body names an org or a host.
 */

const INGEST_PATH = '/api/v1/llama/telemetry';
const BODY_LIMIT_BYTES = 256 * 1024;
const MIN_PUSH_INTERVAL_MS = 2000;
const FRESH_MS = 30 * 1000;
const HOST_ID_MAX = 128;
const APPROVAL_ID_MAX = 128;

const { validateSnapshot } = require('./telemetry.js');
const { summarizeWindow, WATCH_DEFAULT_MINUTES, WATCH_MAX_MINUTES } = require('./watch.js');
// The collector's one human/non-human boundary (credential class, fail closed; shared with requireHumanActor).
const { deriveActorType } = require('../../utils/actorType.js');

function bearerOf(req) {
  const h = req.headers && req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

const unauthorized = (res) => res.status(401).json({ error: 'unauthorized' });

/** Per-key minimum interval, in memory. Bounded; old keys are dropped. */
function createRateLimiter({ minIntervalMs = MIN_PUSH_INTERVAL_MS, now = Date.now, maxKeys = 10000 } = {}) {
  const last = new Map();
  return function check(key) {
    const t = now();
    const prev = last.get(key);
    if (prev !== undefined && t - prev < minIntervalMs) return { ok: false, retryAfterS: Math.max(1, Math.ceil((minIntervalMs - (t - prev)) / 1000)) };
    last.set(key, t);
    if (last.size > maxKeys) {
      for (const [k, v] of last) if (t - v >= minIntervalMs) last.delete(k);
    }
    return { ok: true };
  };
}

/** The same "what is this machine doing" read the CLI prints; no client IPs, no base URL. */
function detailsOf(snap) {
  const s = snap && typeof snap === 'object' ? snap : {};
  const host = s.host && typeof s.host === 'object' ? s.host : {};
  const hw = s.hw && typeof s.hw === 'object' ? s.hw : {};
  const models = Array.isArray(s.models) ? s.models : [];
  const spool = s.spool && typeof s.spool === 'object' ? s.spool : {};
  const win = s.window && typeof s.window === 'object' ? s.window : {};
  const str = (v, n = 80) => (typeof v === 'string' && v ? v.slice(0, n) : null);
  const pickWin = (w) => (w && typeof w === 'object'
    ? { n: w.n ?? null, err: w.err ?? null, gen_n: w.gen_n ?? null, emb_n: w.emb_n ?? null, gen_tps: w.gen_tps ?? null, prompt_tps: w.prompt_tps ?? null, gen_p50: w.gen_p50 ?? null, gen_p95: w.gen_p95 ?? null }
    : null);
  return {
    chip: str(host.chip) || str(hw.chip),
    ollama_version: str(host.ollama_version, 40),
    qllama_version: str(s.qllama, 40),
    hw_source: str(host.hw_source, 40),
    client_ts: str(s.ts, 40),
    temps: hw.temps && hw.temps.summary ? hw.temps.summary : null,
    fans: Array.isArray(hw.fans) ? hw.fans.slice(0, 8).map((f) => ({ id: f && f.id, rpm: f && f.rpm, max_rpm: f && f.max_rpm })) : null,
    memory: hw.memory || null,
    thermal: hw.thermal || null,
    battery: hw.battery ? { on_ac: hw.battery.on_ac ?? null, percent: hw.battery.percent ?? null, state: str(hw.battery.state, 20) } : null,
    gpu_memory: hw.gpu_memory || null,
    models: models.slice(0, 50).map((m) => ({
      name: str(m && m.name, 120), params: str(m && m.params, 20), quant: str(m && m.quant, 20), ctx: m && m.ctx, size_vram: m && m.size_vram,
      expires_at: str(m && m.expires_at, 40),
      slots: Array.isArray(m && m.slots) ? m.slots.slice(0, 32).map((sl) => ({ id: sl && sl.id, busy: !!(sl && sl.busy), task: str(sl && sl.task, 20), n_decoded: sl && sl.n_decoded, tok_s: sl && sl.tok_s })) : [],
    })),
    spool: { open_conns: spool.open_conns ?? null, busy_slots: spool.busy_slots ?? null, est_waiting: spool.est_waiting ?? null },
    window: { '5m': pickWin(win['5m']), '1h': pickWin(win['1h']) },
  };
}

/**
 * @param {object} deps
 * @param {ReturnType<import('./pushTokens.js').createPushTokenStore>} deps.tokens
 * @param {ReturnType<import('./telemetry.js').createTelemetryStore>} deps.telemetry
 * @param {() => number} [deps.now]
 */
function createQllamaPushHandlers({ tokens, telemetry, now = Date.now, log = console } = {}) {
  if (!tokens || !telemetry) throw new TypeError('createQllamaPushHandlers needs tokens and telemetry');
  const limit = createRateLimiter({ now });

  function authenticate(req, res, next) {
    let v = null;
    try { v = tokens.verify(bearerOf(req)); } catch { v = null; }
    if (!v) return unauthorized(res);
    const rl = limit(v.tokenId);
    if (!rl.ok) {
      res.set('Retry-After', String(rl.retryAfterS));
      return res.status(429).json({ error: 'rate_limited', retry_after_s: rl.retryAfterS });
    }
    req.qllamaPush = v;
    return next();
  }

  function ingestPre(express) {
    const json = express.json({ limit: BODY_LIMIT_BYTES });
    const body = (req, res, next) => json(req, res, (err) => {
      if (!err) return next();
      const tooBig = err.status === 413 || err.type === 'entity.too.large';
      return res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'payload_too_large' : 'invalid_json', ...(tooBig ? { limit_bytes: BODY_LIMIT_BYTES } : {}) });
    });
    return [authenticate, body];
  }

  function ingest(req, res) {
    const who = req.qllamaPush;
    if (!who) return unauthorized(res);
    const v = validateSnapshot(req.body);
    if (!v.ok) return res.status(400).json({ error: 'invalid_snapshot', message: v.error });
    try {
      const r = telemetry.ingest(who.orgId, who.hostId, req.body);
      try { tokens.touch(who.tokenId); } catch { /* last-used is informational */ }
      return res.status(202).json({ ok: true, host_id: who.hostId, received_at: new Date(r.received_at).toISOString() });
    } catch (e) {
      try { log.error('[QLLAMA] telemetry ingest failed:', e && e.message); } catch { /* */ }
      return res.status(500).json({ error: 'ingest_failed' });
    }
  }

  function caller(req, res) {
    if (req.service || !req.user) {
      res.status(403).json({ error: 'user_session_required', message: 'Signed-in user session required' });
      return null;
    }
    if (!req.user.org_id) {
      res.status(400).json({ error: 'org_id_required', message: 'Could not resolve the caller org' });
      return null;
    }
    return { orgId: req.user.org_id, userId: req.user.id };
  }

  function hostParam(req, res) {
    const h = req.query ? req.query.host : undefined;
    if (h === undefined || h === '') return { ok: true, hostId: null };
    if (typeof h !== 'string' || h.length > HOST_ID_MAX) {
      res.status(400).json({ error: 'invalid_host', message: `host must be one host id (at most ${HOST_ID_MAX} characters)` });
      return { ok: false };
    }
    return { ok: true, hostId: h };
  }

  function hw(req, res) {
    const c = caller(req, res);
    if (!c) return undefined;
    const f = hostParam(req, res);
    if (!f.ok) return undefined;
    try {
      const ids = f.hostId ? [f.hostId] : telemetry.hostsWithData(c.orgId);
      const t = now();
      const hosts = [];
      for (const id of ids) {
        const l = telemetry.latest(c.orgId, id);
        if (!l) continue;
        const age = Math.max(0, Math.round((t - l.received_at) / 1000));
        hosts.push({
          host_id: id, received_at: new Date(l.received_at).toISOString(), age_s: age, fresh: t - l.received_at <= FRESH_MS,
          summary: l.summary, details: detailsOf(l.snapshot), history: telemetry.history(c.orgId, id),
        });
      }
      if (f.hostId && !hosts.length) {
        return res.status(404).json({ error: 'no_telemetry', message: 'No pushed telemetry for that host in this org (has qllama --push been started with a token for it?)' });
      }
      return res.json({ hosts, fresh_within_s: FRESH_MS / 1000, measured_at: new Date(t).toISOString() });
    } catch (e) {
      try { log.error('[QLLAMA] hw read failed:', e && e.message); } catch { /* */ }
      return res.status(500).json({ error: 'qllama_hw_failed' });
    }
  }

  // QLLAMA P4b: the pushed history over the last N minutes, summarised. Caller org only. Nothing pushed in the
  // window (no host, an unknown host id or another org's host id: all answered the same) is a 200 empty answer
  // with pushed:false, the honest "no data" state, not an error. Only host ids and numbers leave this handler.
  function watch(req, res) {
    const c = caller(req, res);
    if (!c) return undefined;
    const f = hostParam(req, res);
    if (!f.ok) return undefined;
    const m = req.query ? req.query.minutes : undefined;
    let minutes = WATCH_DEFAULT_MINUTES;
    if (m !== undefined && m !== '') {
      const n = typeof m === 'string' && /^\d{1,5}$/.test(m) ? Number(m) : NaN;
      if (!(n >= 1 && n <= WATCH_MAX_MINUTES)) {
        return res.status(400).json({ error: 'invalid_minutes', message: `minutes must be a whole number from 1 to ${WATCH_MAX_MINUTES}` });
      }
      minutes = n;
    }
    try {
      const t = now();
      const ids = f.hostId ? [f.hostId] : telemetry.hostsWithData(c.orgId);
      const hosts = [];
      for (const id of ids) {
        const s = summarizeWindow(telemetry.history(c.orgId, id), { minutes, now: t });
        if (s.points > 0) hosts.push({ host_id: id, ...s });
      }
      const out = { hosts, minutes, pushed: hosts.length > 0, measured_at: new Date(t).toISOString() };
      if (!hosts.length) {
        out.message = f.hostId
          ? `That host has not pushed hardware telemetry to this org in the last ${minutes} minutes (has qllama --push been started with a token for it?)`
          : `No host in this org has pushed hardware telemetry in the last ${minutes} minutes (qllama --push with a push token sends it).`;
      }
      return res.json(out);
    } catch (e) {
      try { log.error('[QLLAMA] watch read failed:', e && e.message); } catch { /* */ }
      return res.status(500).json({ error: 'qllama_watch_failed' });
    }
  }

  function tokensList(req, res) {
    const c = caller(req, res);
    if (!c) return undefined;
    const f = hostParam(req, res);
    if (!f.ok) return undefined;
    try {
      const list = tokens.list(c.orgId, f.hostId ? { hostId: f.hostId } : {});
      return res.json({ count: list.length, tokens: list });
    } catch (e) {
      try { log.error('[QLLAMA] token list failed:', e && e.message); } catch { /* */ }
      return res.status(500).json({ error: 'qllama_tokens_failed' });
    }
  }

  const CLAIM_STATUS = { not_found: 404, already_claimed: 409, claim_expired: 410, revoked: 410 };
  const CLAIM_MESSAGE = {
    not_found: 'No approved push token request with that approval id for you in this org (it may still be waiting for approval, or was denied).',
    already_claimed: 'This token was already handed out once; it is never shown again. Revoke it and create a new one if it was lost.',
    claim_expired: 'The approved token was not collected in time. Create a new one.',
    revoked: 'This token request was revoked.',
  };

  function tokenClaim(req, res) {
    // VULCAN review of P4: the plaintext goes to a PERSON only. An agent JWT, an attach lease, an MCP token or a
    // plugin credential carrying the requester's own user id is refused, so no agent can collect the token.
    if (deriveActorType(req) !== 'human') {
      return res.status(403).json({ error: 'human_session_required', message: 'Only the person who asked can collect a push token, from their own signed-in session (not an agent, attach lease, MCP or plugin credential).' });
    }
    const c = caller(req, res);
    if (!c) return undefined;
    const a = req.body && req.body.approval_id;
    if (typeof a !== 'string' || !a || a.length > APPROVAL_ID_MAX) {
      return res.status(400).json({ error: 'approval_id_required', message: 'approval_id is the id printed by quox llama token create' });
    }
    res.set('Cache-Control', 'no-store');
    let r;
    try { r = tokens.claim({ orgId: c.orgId, approvalId: a, userId: c.userId }); } catch (e) {
      try { log.error('[QLLAMA] token claim failed:', e && e.message); } catch { /* */ }
      return res.status(500).json({ error: 'qllama_claim_failed' });
    }
    if (!r.ok) return res.status(CLAIM_STATUS[r.error] || 400).json({ error: r.error, message: CLAIM_MESSAGE[r.error] || r.error });
    return res.json({
      token_id: r.token_id, host_id: r.host_id, label: r.label, token: r.token, shown_once: true, push_path: INGEST_PATH,
      header: 'Authorization: Bearer <token>',
    });
  }

  return { ingestPre, ingest, hw, watch, tokensList, tokenClaim, authenticate };
}

/** When the collector database did not open: every route answers 503, the ingest still before reading a body. */
function unavailableHandlers() {
  const down = (req, res) => res.status(503).json({ error: 'qllama_store_unavailable' });
  return { ingestPre: () => [down], ingest: down, hw: down, watch: down, tokensList: down, tokenClaim: down, authenticate: down };
}

module.exports = { createQllamaPushHandlers, unavailableHandlers, createRateLimiter, detailsOf, INGEST_PATH, BODY_LIMIT_BYTES, MIN_PUSH_INTERVAL_MS, FRESH_MS };
