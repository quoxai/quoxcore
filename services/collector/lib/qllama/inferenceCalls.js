'use strict';
/**
 * QLLAMA P3: the durable, org-scoped record of every Quox-originated LOCAL inference call
 * (Ollama, LM Studio, vLLM, registered local sources). Cloud calls are never recorded here.
 *
 * Table inference_calls on aee.db, schema owned by migrations/aee/078-qllama-inference-calls.sql
 * (runMigrations at boot). server.js wires the db once with configureInferenceCalls({ db }).
 *
 * WRITE PATH (the hot path): recordInferenceCall(call) normalises the call synchronously (cheap,
 * no I/O) and DEFERS the insert to a later tick (setImmediate). It returns undefined, never a
 * promise, so no caller can await it, and it never throws. A failed write is counted in
 * writeFailed and warned at most once a minute; it is never silently dropped. A call with no org
 * or from a non-local provider is not written and is counted distinctly (skippedNoOrg,
 * skippedNotLocal).
 *
 * RETENTION: rows older than the org's QLLAMA_INFERENCE_RETENTION_DAYS (platformCapabilities,
 * resolved per org through configResolver.getSetting; default 30) are pruned at most once an
 * hour, lazily from the write path. No timer, no scheduler: an idle collector prunes nothing
 * and costs nothing; the next write catches up.
 *
 * READ API (no route here): listCalls(orgId, filters), summary(orgId, { since, groupBy }) and
 * windowSummary(orgId, { hostId, since }) (the QLLAMA P5 why explainer's per call input).
 * Every query filters by org_id first; a missing org throws rather than reading unscoped.
 */

const crypto = require('node:crypto');

const RETENTION_SETTING = 'QLLAMA_INFERENCE_RETENTION_DAYS';
const DEFAULT_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const WARN_INTERVAL_MS = 60 * 1000;
const DAY_MS = 86400000;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1000;

// QLLAMA P8: bench reps (lib/qllama/bench.js via lifecycle.js) are recorded as their own kinds (migration 083).
const KINDS = new Set(['chat', 'embed', 'bench_generate', 'bench_embed']);
const OUTCOMES = new Set(['ok', 'error', 'refused', 'timeout', 'queue_timeout']);
/** Local providers only. Anything else (openai, anthropic, openrouter, groq, ...) is not recorded. */
const LOCAL_PROVIDERS = new Set(['ollama', 'lmstudio', 'vllm', 'llamacpp', 'local']);
const GROUP_COLUMNS = { model: 'model', agent: 'agent_id', host: 'COALESCE(host_id, host_origin)' };

let _db = null;
let _now = () => Date.now();
let _defer = (fn) => { setImmediate(fn); };
let _getSetting = null;
let _warn = (m) => console.warn(m);
let _lastWarnAt = -Infinity;
let _lastPruneAt = -Infinity;
let _counters = null;

function _freshCounters() {
  return { recorded: 0, writeFailed: 0, skippedNoOrg: 0, skippedNotLocal: 0, unconfigured: 0, pruned: 0, pruneFailed: 0 };
}
_counters = _freshCounters();

function _defaultGetSetting(orgId, key) {
  return require('../configResolver.js').getSetting(orgId, key);
}

/** Wired once at boot: { db } (aee.db). now/defer/getSetting/warn are injectable for tests. */
function configureInferenceCalls({ db, now, defer, getSetting, warn } = {}) {
  _db = db || null;
  _now = typeof now === 'function' ? now : () => Date.now();
  _defer = typeof defer === 'function' ? defer : (fn) => { setImmediate(fn); };
  _getSetting = typeof getSetting === 'function' ? getSetting : null;
  _warn = typeof warn === 'function' ? warn : (m) => console.warn(m);
  _lastWarnAt = -Infinity;
  _lastPruneAt = -Infinity;
}

// Crockford base32 ULID (48-bit ms time + 80 random bits), same shape as lib/wazuhVulnExceptions.js.
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function ulid(ms) {
  let t = ''; let n = Math.max(0, Math.floor(ms));
  for (let i = 0; i < 10; i++) { t = B32[n % 32] + t; n = Math.floor(n / 32); }
  const rnd = crypto.randomBytes(16);
  let r = '';
  for (let i = 0; i < 16; i++) r += B32[rnd[i] % 32];
  return t + r;
}

const str = (v, max = 200) => (v == null || v === '' ? null : String(v).slice(0, max));
const int = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const real = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** scheme://host:port only: drops userinfo, path and query, so no token or path secret is stored. */
function originOnly(v) {
  if (!v) return null;
  try {
    const u = new URL(String(v));
    return u.origin && u.origin !== 'null' ? u.origin : null;
  } catch { return null; }
}

function _warnLimited(msg) {
  const t = _now();
  if (t - _lastWarnAt < WARN_INTERVAL_MS) return;
  _lastWarnAt = t;
  try { _warn(msg); } catch { /* a logger must never break the caller */ }
}

function _normalise(call) {
  const outcome = OUTCOMES.has(call.outcome) ? call.outcome : 'error';
  return {
    id: ulid(_now()),
    org_id: String(call.orgId),
    user_id: str(call.userId),
    agent_id: str(call.agentId),
    session_id: str(call.sessionId),
    workflow_id: str(call.workflowId),
    envelope_id: str(call.envelopeId),
    kind: KINDS.has(call.kind) ? call.kind : 'chat',
    provider: String(call.provider).toLowerCase(),
    host_id: str(call.hostId),
    host_origin: originOnly(call.hostOrigin),
    model: str(call.model),
    prompt_tokens: int(call.promptTokens),
    cached_tokens: int(call.cachedTokens),
    output_tokens: int(call.outputTokens),
    ttft_ms: int(call.ttftMs),
    prefill_tps: real(call.prefillTps),
    decode_tps: real(call.decodeTps),
    latency_ms: int(call.latencyMs),
    queue_wait_ms: int(call.queueWaitMs),
    outcome,
    error_code: outcome === 'ok' ? null : str(call.errorCode, 64),
    ts: _now(),
  };
}

const INSERT_SQL = `INSERT INTO inference_calls (id, org_id, user_id, agent_id, session_id, workflow_id, envelope_id, kind, provider,
  host_id, host_origin, model, prompt_tokens, cached_tokens, output_tokens, ttft_ms, prefill_tps, decode_tps, latency_ms,
  queue_wait_ms, outcome, error_code, ts)
  VALUES (@id, @org_id, @user_id, @agent_id, @session_id, @workflow_id, @envelope_id, @kind, @provider, @host_id, @host_origin,
  @model, @prompt_tokens, @cached_tokens, @output_tokens, @ttft_ms, @prefill_tps, @decode_tps, @latency_ms, @queue_wait_ms,
  @outcome, @error_code, @ts)`;

function _write(db, row) {
  try {
    db.prepare(INSERT_SQL).run(row);
    _counters.recorded++;
  } catch (err) {
    _counters.writeFailed++;
    _warnLimited(`[QLLAMA] inference_calls write failed (${_counters.writeFailed} failed so far): ${err && err.message}`);
    return;
  }
  _maybePrune(db);
}

/**
 * Record one local inference call. Fire-and-forget: returns undefined, never throws, never
 * blocks on I/O (the insert runs on a later tick).
 * call: { orgId, userId, agentId, sessionId, workflowId, envelopeId, kind, provider, hostId,
 *   hostOrigin, model, promptTokens, cachedTokens, outputTokens, ttftMs, prefillTps, decodeTps,
 *   latencyMs, queueWaitMs, outcome, errorCode }
 */
function recordInferenceCall(call) {
  try {
    if (!call || typeof call !== 'object') return undefined;
    if (!call.orgId) { _counters.skippedNoOrg++; return undefined; }
    if (!LOCAL_PROVIDERS.has(String(call.provider || '').toLowerCase())) { _counters.skippedNotLocal++; return undefined; }
    const db = _db;
    if (!db) { _counters.unconfigured++; return undefined; }
    const row = _normalise(call);
    _defer(() => _write(db, row));
  } catch (err) {
    _counters.writeFailed++;
    _warnLimited(`[QLLAMA] inference_calls record failed: ${err && err.message}`);
  }
  return undefined;
}

function retentionDaysFor(orgId) {
  let v = null;
  try { v = (_getSetting || _defaultGetSetting)(orgId, RETENTION_SETTING); } catch { v = null; }
  const n = Number(v && v.value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_RETENTION_DAYS;
  return Math.min(Math.floor(n), MAX_RETENTION_DAYS);
}

/** Delete rows older than each org's retention. -> rows deleted. Never throws (failures counted). */
function pruneInferenceCalls({ force = false } = {}) {
  return _prune(_db, force);
}

function _maybePrune(db) { _prune(db, false); }

function _prune(db, force) {
  if (!db) return 0;
  const t = _now();
  if (!force && t - _lastPruneAt < PRUNE_INTERVAL_MS) return 0;
  _lastPruneAt = t;
  try {
    const orgs = db.prepare('SELECT DISTINCT org_id FROM inference_calls').all();
    const del = db.prepare('DELETE FROM inference_calls WHERE org_id = ? AND ts < ?');
    let n = 0;
    for (const { org_id: orgId } of orgs) {
      n += del.run(orgId, t - retentionDaysFor(orgId) * DAY_MS).changes || 0;
    }
    _counters.pruned += n;
    return n;
  } catch (err) {
    _counters.pruneFailed++;
    _warnLimited(`[QLLAMA] inference_calls prune failed (${_counters.pruneFailed} failed so far): ${err && err.message}`);
    return 0;
  }
}

function _requireOrg(orgId) {
  if (!orgId || typeof orgId !== 'string') throw new Error('inference_calls: an org id is required');
  if (!_db) throw new Error('inference_calls: store not configured');
}

/** -> rows newest first. filters: { agentId, model, hostId, kind, since, limit } */
function listCalls(orgId, { agentId, model, hostId, kind, since, limit } = {}) {
  _requireOrg(orgId);
  const where = [];
  const params = { org_id: orgId };
  if (agentId) { where.push('agent_id = @agent_id'); params.agent_id = String(agentId); }
  if (model) { where.push('model = @model'); params.model = String(model); }
  if (hostId) { where.push('host_id = @host_id'); params.host_id = String(hostId); }
  if (kind) { where.push('kind = @kind'); params.kind = String(kind); }
  if (since != null && Number.isFinite(Number(since))) { where.push('ts >= @since'); params.since = Number(since); }
  const lim = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), MAX_LIST_LIMIT) : DEFAULT_LIST_LIMIT;
  const extra = where.length ? ` AND ${where.join(' AND ')}` : '';
  return _db.prepare(`SELECT * FROM inference_calls WHERE org_id = @org_id${extra} ORDER BY ts DESC, id DESC LIMIT ${lim}`).all(params);
}

/**
 * QLLAMA P4 energy estimate: the narrow timing columns of this org's calls that name a host, since `since`, optionally
 * only for `hostIds`. -> [{ id, ts, host_id, model, agent_id, latency_ms }]. host_origin is never selected.
 */
function callTimings(orgId, { since, hostIds } = {}) {
  _requireOrg(orgId);
  const params = [orgId];
  let extra = '';
  if (since != null && Number.isFinite(Number(since))) { extra += ' AND ts >= ?'; params.push(Number(since)); }
  if (Array.isArray(hostIds)) {
    if (!hostIds.length) return [];
    extra += ` AND host_id IN (${hostIds.map(() => '?').join(', ')})`;
    params.push(...hostIds.map(String));
  }
  return _db.prepare(`SELECT id, ts, host_id, model, agent_id, latency_ms FROM inference_calls
    WHERE org_id = ? AND host_id IS NOT NULL${extra}`).all(...params);
}

/** Nearest-rank percentile over an ascending array. */
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.max(0, Math.ceil(p * sorted.length) - 1);
  return sorted[Math.min(idx, sorted.length - 1)];
}

function _aggregate(key, rows) {
  const lat = [];
  const tps = [];
  const g = { key, calls: 0, ok: 0, errors: 0, errors_by_outcome: {}, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0,
    p50_latency_ms: null, p95_latency_ms: null, mean_decode_tps: null };
  for (const r of rows) {
    g.calls++;
    if (r.outcome === 'ok') g.ok++;
    else { g.errors++; g.errors_by_outcome[r.outcome] = (g.errors_by_outcome[r.outcome] || 0) + 1; }
    g.prompt_tokens += r.prompt_tokens || 0;
    g.cached_tokens += r.cached_tokens || 0;
    g.output_tokens += r.output_tokens || 0;
    if (r.latency_ms != null) lat.push(r.latency_ms);
    if (r.decode_tps != null) tps.push(r.decode_tps);
  }
  lat.sort((a, b) => a - b);
  g.p50_latency_ms = percentile(lat, 0.5);
  g.p95_latency_ms = percentile(lat, 0.95);
  g.mean_decode_tps = tps.length ? Math.round((tps.reduce((a, b) => a + b, 0) / tps.length) * 100) / 100 : null;
  return g;
}

/**
 * -> { org_id, since, group_by, groups: [{ key, calls, ok, errors, errors_by_outcome, prompt_tokens,
 *   cached_tokens, output_tokens, p50_latency_ms, p95_latency_ms, mean_decode_tps }], total }
 */
function summary(orgId, { since, groupBy = 'model' } = {}) {
  _requireOrg(orgId);
  const col = GROUP_COLUMNS[groupBy];
  if (!col) throw new Error(`inference_calls: groupBy must be one of ${Object.keys(GROUP_COLUMNS).join(', ')}`);
  const params = { org_id: orgId };
  let extra = '';
  if (since != null && Number.isFinite(Number(since))) { extra = ' AND ts >= @since'; params.since = Number(since); }
  const rows = _db.prepare(`SELECT ${col} AS grp, outcome, prompt_tokens, cached_tokens, output_tokens, latency_ms, decode_tps
    FROM inference_calls WHERE org_id = @org_id${extra}`).all(params);
  const by = new Map();
  for (const r of rows) {
    const k = r.grp == null ? null : r.grp;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  const groups = [...by.entries()].map(([k, rs]) => _aggregate(k, rs)).sort((a, b) => b.calls - a.calls);
  const total = _aggregate(null, rows);
  delete total.key;
  return { org_id: orgId, since: params.since ?? null, group_by: groupBy, groups, total };
}

/** Ascending, measured values only (null/undefined dropped). */
function _sortedMeasured(rows, col) {
  return rows.map((r) => r[col]).filter((v) => v != null && Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
}

/** Error code of a failed call; when the code is null the outcome stands in for it. Ok calls count nothing. */
function _countError(codes, r) {
  if (r.outcome === 'ok') return;
  const code = r.error_code != null ? r.error_code : r.outcome;
  codes[code] = (codes[code] || 0) + 1;
}

/**
 * QLLAMA P5: one host's calls since `since`, in the CALL_SUMMARY_SHAPE lib/qllama/why.js reads. -> null when the window has
 * no rows, so the explainer keeps its honest "not checked" line. ctx is not recorded, so no model entry carries it.
 * host_origin is never selected.
 * -> { window_minutes, calls, output_tokens_p50, decode_tps_p50, queue_wait_ms_p50, queue_wait_ms_p95, latency_ms_p50,
 *   latency_ms_p95, error_codes: { code: count }, models: [{ model, calls, ttft_ms_p50, ttft_ms_max, prompt_tokens_max, error_codes }] }
 */
function windowSummary(orgId, { hostId, since } = {}) {
  _requireOrg(orgId);
  if (!hostId) throw new Error('inference_calls: a host id is required');
  if (since == null || !Number.isFinite(Number(since))) throw new Error('inference_calls: since is required');
  const rows = _db.prepare(`SELECT model, outcome, error_code, prompt_tokens, output_tokens, ttft_ms, decode_tps, latency_ms, queue_wait_ms
    FROM inference_calls WHERE org_id = @org_id AND host_id = @host_id AND ts >= @since`)
    .all({ org_id: orgId, host_id: String(hostId), since: Number(since) });
  if (!rows.length) return null;
  const errorCodes = {};
  const byModel = new Map();
  for (const r of rows) {
    _countError(errorCodes, r);
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  const models = [...byModel.entries()].map(([model, rs]) => {
    const ttft = _sortedMeasured(rs, 'ttft_ms');
    const prompt = _sortedMeasured(rs, 'prompt_tokens');
    const codes = {};
    for (const r of rs) _countError(codes, r);
    return {
      model, calls: rs.length,
      ttft_ms_p50: percentile(ttft, 0.5), ttft_ms_max: ttft.length ? ttft[ttft.length - 1] : null,
      prompt_tokens_max: prompt.length ? prompt[prompt.length - 1] : null,
      error_codes: codes,
    };
  }).sort((a, b) => b.calls - a.calls);
  const queue = _sortedMeasured(rows, 'queue_wait_ms');
  const latency = _sortedMeasured(rows, 'latency_ms');
  return {
    window_minutes: Math.max(0, Math.round((_now() - Number(since)) / 60000)),
    calls: rows.length,
    output_tokens_p50: percentile(_sortedMeasured(rows, 'output_tokens'), 0.5),
    decode_tps_p50: percentile(_sortedMeasured(rows, 'decode_tps'), 0.5),
    queue_wait_ms_p50: percentile(queue, 0.5),
    queue_wait_ms_p95: percentile(queue, 0.95),
    latency_ms_p50: percentile(latency, 0.5),
    latency_ms_p95: percentile(latency, 0.95),
    error_codes: errorCodes,
    models,
  };
}

function inferenceCallStats() { return { ..._counters }; }

function isLocalProvider(p) { return LOCAL_PROVIDERS.has(String(p || '').toLowerCase()); }

/** Test-only. */
function _resetCountersForTest() { _counters = _freshCounters(); }
function _resetForTest() { configureInferenceCalls({}); _db = null; _counters = _freshCounters(); }
function _flushForTest() { return new Promise((r) => setImmediate(() => setImmediate(r))); }

module.exports = {
  RETENTION_SETTING, DEFAULT_RETENTION_DAYS, PRUNE_INTERVAL_MS, LOCAL_PROVIDERS,
  configureInferenceCalls, recordInferenceCall, pruneInferenceCalls, retentionDaysFor,
  listCalls, summary, windowSummary, callTimings, inferenceCallStats, isLocalProvider, originOnly, percentile,
  _resetCountersForTest, _resetForTest, _flushForTest,
};
