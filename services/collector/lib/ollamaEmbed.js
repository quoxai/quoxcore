'use strict';
/**
 * BRAIN2-FABLE11: local embedding provider via the org's Ollama connection.
 *
 * Lets an org embed Brain2 / QuoxChat text with ZERO third-party egress. Everything
 * Ollama-specific (URL parsing, egress decision incl. loopback refusal and
 * allow_private_origin, credential resolution) is REUSED from lib/ollamaProvider.js;
 * this module only owns the embed request, the dimension guard and the space stamp.
 *
 * Embedding space: vectors from different models are different spaces. The stamp is
 * `ollama:<model>@768` (see lib/brainEmbedModel.js for the OpenAI stamps). Dimensions
 * are fixed at 768 (QDRANT_VECTOR_SIZE); a model returning any other length FAILS the
 * embed loudly (null + diag), a wrong-dim vector is never returned or stored.
 *
 * NO fallthrough: when an org chose ollama, a failure here is a failure. Sending the
 * text to OpenAI/Gemini instead would be exactly the egress the org opted out of.
 */

const configResolver = require('./configResolver.js');
const O = require('./ollamaProvider.js');
const { recordInferenceCall } = require('./qllama/inferenceCalls.js');
const admission = require('./qllama/admission.js');

const EMBED_DIM = 768;
const STAMP_PREFIX = 'ollama:';
const DEFAULT_OLLAMA_EMBED_MODEL = 'nomic-embed-text';

// Process-wide cap on embeds in flight to Ollama. /internal/embed fans a batch of up
// to 64 texts out with Promise.all; uncapped, one batch queued 64 requests on a
// CPU-bound Ollama and 55 of them hit their 10 s timeout while still waiting
// (dev-host-01, 2026-10-16). Waiters queue FIFO here instead, the request timeout
// starts when the request is sent, and a queue wait past maxQueueMs fails cleanly.
const OLLAMA_EMBED_CONCURRENCY = admission.EMBED_SLOTS;
const DEFAULT_MAX_QUEUE_MS = 60000;

// QLLAMA P7: priority lanes. Brain2 backfill bursts filled this queue (632 timeouts + 392 queue
// timeouts in a week, 2026-11-20) and an interactive search waited behind them FIFO. Bulk callers
// run in the 'background' lane; everything else, unlabelled included, is 'interactive' so nothing
// gets slower by accident.
const LANES = ['interactive', 'background'];
const BACKGROUND_CALLERS = new Set(['quoxchat_knowledge_upload', 'quoxchat_knowledge_crawl', 'tool_index']);
function laneFor(caller) {
  if (typeof caller !== 'string' || !caller) return 'interactive';
  if (caller.endsWith(':backfill') || BACKGROUND_CALLERS.has(caller)) return 'background';
  return 'interactive';
}

/**
 * Same max in flight as before. A waiting interactive request is granted before any waiting
 * background one (FIFO within a lane). Starvation guard: a background waiter that has waited more
 * than half its maxQueueMs is granted ahead of interactive waiters, so backfill still progresses.
 * QLLAMA P7 slice 1: the lane semaphore itself lives in lib/qllama/admission.js (shared with chat turns);
 * this keeps the embed limiter's two-lane shape, acquire(maxQueueMs, lane) -> release | null.
 */
function createEmbedLimiter(max, { now = Date.now } = {}) {
  const sem = admission.createLaneSemaphore(max, { now, lanes: LANES, maxQueue: Infinity });
  return { acquire: (maxQueueMs, lane = 'interactive') => sem.acquire(maxQueueMs, lane), stats: sem.stats, laneStats: sem.laneStats };
}

// One embed pool per (org, Ollama host) in the shared admission registry (VULCAN review, QLLAMA-P1b: a process-wide
// limiter let one org's slow or hung host hold every slot and starve other orgs' embeds to their own healthy hosts).
// The pool is keyed by the host id AND its base URL, created on first use, OLLAMA_EMBED_CONCURRENCY slots.
function embedLimiterFor(baseUrl, { orgId = null, hostId = null } = {}) {
  return admission.admission.embedLimiter({ orgId, hostId, origin: baseUrl });
}

// QLLAMA P7 max deferral: first time each org|host was deferred in the current pressure run.
const MAX_DEFER_MS = 60 * 60000;
const _deferSince = new Map();

let _vaultDeps = {};
/** Wired once at boot (server.js via quoxchat init): { resolveCredentials, resolveCredentialById };
 * server.js also adds { hostHealth(orgId, hostId) -> { defer, reason } } from the qllama telemetry store. */
function configureOllamaEmbed(deps) { _vaultDeps = { ..._vaultDeps, ...(deps || {}) }; }

function ollamaEmbedStamp(model, dims = EMBED_DIM) { return `${STAMP_PREFIX}${model}@${dims}`; }
function isOllamaStamp(s) { return typeof s === 'string' && s.startsWith(STAMP_PREFIX); }
/** 'ollama:nomic-embed-text:v1.5@768' -> 'nomic-embed-text:v1.5'; null when not an ollama stamp. */
function parseOllamaStamp(s) {
  if (!isOllamaStamp(s)) return null;
  const body = s.slice(STAMP_PREFIX.length).replace(/@\d+$/, '');
  return body || null;
}

/** requested (stamp or bare ollama model) > BRAIN_OLLAMA_EMBED_MODEL setting > default. */
function resolveOllamaEmbedModel(orgId, requested) {
  const fromStamp = parseOllamaStamp(requested);
  if (fromStamp) return fromStamp;
  let v = null;
  try {
    v = (orgId ? configResolver.getSetting(orgId, 'BRAIN_OLLAMA_EMBED_MODEL') : configResolver.getInstanceSetting('BRAIN_OLLAMA_EMBED_MODEL')).value;
  } catch { v = null; }
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : DEFAULT_OLLAMA_EMBED_MODEL;
}

// Refusals that reached the egress / watch-only decision; each is one inference_calls row (outcome refused).
const REFUSED_BEFORE_SEND = new Set(['blocked_egress', 'host_no_auto_route', 'host_protected', 'protected_list_unavailable']);

async function resolveAndCheck(orgId, deps) {
  const vault = { resolveCredentials: deps.resolveCredentials || _vaultDeps.resolveCredentials, resolveCredentialById: deps.resolveCredentialById || _vaultDeps.resolveCredentialById };
  let cfg;
  try { cfg = await O.resolveOllamaConfig(orgId, vault); } catch { cfg = { ok: false, error: 'vault_unavailable' }; }
  if (!cfg.ok) return { ok: false, error: cfg.error };
  // QLLAMA watch-only hosts: an embed is an automatic use of the org's host, so a no_auto_route host is refused, and
  // so is a host on the protected-host list (lib/protectedHosts.js, action 'route'; an unreadable list or a name that
  // cannot be resolved for the check refuses too). Nothing is sent in any of these cases.
  const where = { host: cfg.host, origin: cfg.origin, credentialId: cfg.credentialId };
  if (cfg.noAutoRoute === true) {
    return { ok: false, error: 'host_no_auto_route', message: `Ollama at ${cfg.host} is marked no auto route, so it is not used automatically for embeddings; nothing was sent.`, ...where };
  }
  const prot = await require('./qllama/protectedCheck.js').checkProtected({ url: cfg.baseUrl, action: 'route', protectedHosts: deps.protectedHosts || _vaultDeps.protectedHosts || null });
  if (!prot.ok && prot.error === 'host_protected') {
    return { ok: false, error: 'host_protected', message: `Ollama at ${cfg.host} is a protected host (watch only by the owner's policy); nothing was sent.`, ...where };
  }
  if (!prot.ok) {
    return { ok: false, error: 'protected_list_unavailable', message: 'The protected-host list could not be read (or the host name could not be resolved to check it), so nothing was sent.', ...where };
  }
  try {
    await O.assertOllamaEgress(cfg.baseUrl, { allowPrivateOrigin: cfg.allowPrivateOrigin, ...(deps.egress || {}) });
  } catch (e) {
    return { ok: false, error: 'blocked_egress', message: e.message, host: cfg.host, origin: cfg.origin, credentialId: cfg.credentialId };
  }
  return { ok: true, cfg };
}

/**
 * Which ollama embed WOULD serve right now, from connection + egress alone (no embed call).
 * -> { ok:true, model: stamp, host } | { ok:false, error }
 */
async function ollamaEmbedAvailability(orgId, { requestedModel, deps = {} } = {}) {
  const r = await resolveAndCheck(orgId, deps);
  if (!r.ok) return r;
  return { ok: true, model: ollamaEmbedStamp(resolveOllamaEmbedModel(orgId, requestedModel)), host: r.cfg.host };
}

/**
 * Embed one text via the org's Ollama. -> { vector, provider:'ollama', model: stamp } | null.
 * Never throws; failures set diag { provider, status, error } and log (no bodies of user text).
 */
async function embedWithOllama(text, { orgId = null, model = null, timeoutMs = 10000, maxQueueMs = DEFAULT_MAX_QUEUE_MS, diag = null, caller = null, deps = {} } = {}) {
  const fail = (error, status = null, extra = '') => {
    if (diag) { diag.provider = 'ollama'; diag.status = status; diag.error = error; }
    console.warn(`[QuoxChat] embedText: Ollama embed failed (${error}${status ? ` HTTP ${status}` : ''})${extra ? `: ${extra}` : ''}. No fallback: this org chose local embeddings.`);
    return null;
  };
  const r = await resolveAndCheck(orgId, deps);
  // QLLAMA P3: every embed that reached the egress decision is one inference_calls row
  // (fire-and-forget, never awaited, never throws). not_connected / vault_unavailable never
  // attempted a call, so they record nothing. `caller` (optional label, e.g. 'quoxbrain:backfill')
  // lands in agent_id so `quox llama top --by agent` can say who embedded; it never affects the embed.
  const call = { orgId, agentId: caller || null, kind: 'embed', provider: 'ollama', hostId: null, hostOrigin: null, model: null, queueWaitMs: null, latencyMs: null };
  const record = (outcome, extra = {}) => { try { recordInferenceCall({ ...call, outcome, ...extra }); } catch { /* never reaches the embed path */ } };
  if (!r.ok) {
    if (REFUSED_BEFORE_SEND.has(r.error)) record('refused', { errorCode: r.error, hostId: r.credentialId || null, hostOrigin: r.origin || null, model: resolveOllamaEmbedModel(orgId, model) });
    return fail(r.error, null, r.message || '');
  }
  const ollamaModel = resolveOllamaEmbedModel(orgId, model);
  call.hostId = r.cfg.credentialId || null;
  call.hostOrigin = r.cfg.origin || r.cfg.baseUrl || null;
  call.model = ollamaModel;
  const fetchImpl = deps.fetchImpl || fetch;
  const limiter = deps.limiter || embedLimiterFor(r.cfg.baseUrl, { orgId, hostId: call.hostId });
  const lane = laneFor(caller);
  // QLLAMA P7: background work yields to a host under memory, swap or battery pressure. A deferred
  // call takes no slot and fails fast so the caller's backoff retries later. The recorder's outcome
  // allowlist has no 'deferred', so it lands as outcome 'error' with error_code 'host_busy'.
  // Interactive calls are never deferred; a missing or throwing hostHealth never defers.
  const hostHealth = deps.hostHealth || _vaultDeps.hostHealth;
  if (lane === 'background' && typeof hostHealth === 'function') {
    let h = null;
    try { h = hostHealth(orgId, call.hostId); } catch { h = null; }
    // Max deferral (VULCAN): telemetry is pushed by the host, so a stuck or lying gauge must not starve the index.
    // After MAX_DEFER_MS of continuous pressure for one org's host, background work runs anyway (deferral_expired);
    // the clock resets the first time the host reads healthy again.
    const deferKey = `${orgId || ''}|${call.hostId || ''}`;
    const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
    if (!(h && h.defer === true)) _deferSince.delete(deferKey);
    else if (!_deferSince.has(deferKey)) _deferSince.set(deferKey, nowMs);
    if (h && h.defer === true && nowMs - _deferSince.get(deferKey) > MAX_DEFER_MS) {
      if (diag) diag.deferral = 'deferral_expired';
      console.warn(`[ollamaEmbed] deferral_expired: ${r.cfg.host} has reported pressure for over ${MAX_DEFER_MS / 60000} min; background embed runs anyway`);
      h = null;
    }
    if (h && h.defer === true) {
      const reason = typeof h.reason === 'string' ? h.reason.slice(0, 64) : 'host_busy';
      record('error', { errorCode: 'host_busy', queueWaitMs: 0 });
      if (diag) diag.reason = reason;
      return fail('deferred', null, `background embed deferred, ${r.cfg.host} reports ${reason}`);
    }
  }
  const queuedAt = Date.now();
  const release = await limiter.acquire(maxQueueMs, lane);
  call.queueWaitMs = Date.now() - queuedAt;
  if (!release) {
    record('queue_timeout', { errorCode: 'queue_timeout' });
    return fail('queue_timeout', null, `waited ${maxQueueMs}ms for one of ${limiter.stats().max} Ollama embed slots on ${r.cfg.host}`);
  }
  const sentAt = Date.now();
  let resp;
  try {
    resp = await fetchImpl(`${r.cfg.baseUrl}/api/embed`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ model: ollamaModel, input: text }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    release();
    const timedOut = err && (err.name === 'TimeoutError' || /timed?\s?out|timeout/i.test(String(err.message || '')));
    record(timedOut ? 'timeout' : 'error', { errorCode: 'request_failed', latencyMs: Date.now() - sentAt });
    return fail('request_failed', null, `${err && err.name}: ${err && err.message}`);
  }
  // Hold the slot until the body is read: Ollama is done once the response is complete.
  const meta = {};
  try {
    const out = await readEmbedResponse(resp, ollamaModel, fail, meta);
    const latencyMs = Date.now() - sentAt;
    if (out) record('ok', { latencyMs, promptTokens: meta.promptTokens });
    else record('error', { latencyMs, errorCode: meta.errorCode || 'embed_failed' });
    return out;
  } finally {
    release();
  }
}

async function readEmbedResponse(resp, ollamaModel, fail, meta = {}) {
  if (!resp.ok) {
    meta.errorCode = `http_${resp.status}`;
    const excerpt = await resp.text().catch(() => '');
    const hint = resp.status === 404 ? ` (is the model pulled? run: ollama pull ${ollamaModel})` : '';
    return fail('http_error', resp.status, `${String(excerpt).slice(0, 160)}${hint}`);
  }
  let data;
  try { data = await resp.json(); } catch { meta.errorCode = 'bad_json'; return fail('bad_json'); }
  if (data && Number.isFinite(Number(data.prompt_eval_count))) meta.promptTokens = Number(data.prompt_eval_count);
  const vector = data && Array.isArray(data.embeddings) ? data.embeddings[0] : null;
  if (!Array.isArray(vector) || vector.length === 0) { meta.errorCode = 'no_embedding'; return fail('no_embedding'); }
  if (vector.length !== EMBED_DIM) { meta.errorCode = 'dim_mismatch'; return fail('dim_mismatch', null, `${ollamaModel} returned ${vector.length} dims, need ${EMBED_DIM}`); }
  return { vector, provider: 'ollama', model: ollamaEmbedStamp(ollamaModel) };
}

module.exports = {
  EMBED_DIM, STAMP_PREFIX, DEFAULT_OLLAMA_EMBED_MODEL, OLLAMA_EMBED_CONCURRENCY,
  createEmbedLimiter, embedLimiterFor, laneFor,
  ollamaEmbedLimiterStats: () => admission.admission.embedStats(),
  configureOllamaEmbed, ollamaEmbedStamp, isOllamaStamp, parseOllamaStamp,
  resolveOllamaEmbedModel, ollamaEmbedAvailability, embedWithOllama,
  MAX_DEFER_MS, _resetDeferralsForTest: () => _deferSince.clear(),
};
