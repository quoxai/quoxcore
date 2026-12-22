'use strict';
/**
 * QLLAMA P2: read-only monitoring of an org's local inference hosts.
 *
 * Hosts come from lib/inferenceHosts.js (vault credentials of type ollama | lmstudio |
 * vllm, QLLAMA-P1c). For each Ollama host this asks the server itself:
 *   GET /api/version  the Ollama version (and "is it there at all")
 *   GET /api/ps       models loaded right now (VRAM, context, keep-alive left)
 *   GET /api/tags     models installed on disk
 *
 * Rules:
 *   - the org is the caller's, passed in by the route from the authenticated context;
 *     nothing in the input can name an org. A missing org fails closed before the vault;
 *   - a host id must be one of THIS org's hosts (listed through the vault with the
 *     caller's session), else host_not_found 404: same answer for another org's id, a
 *     non-host credential and an id that does not exist;
 *   - inferenceHosts.getForOrg runs assertOllamaEgress (the chat path's own rules:
 *     loopback and link-local blocked, a private address only for its allow-listed
 *     origin) BEFORE anything is fetched; a refused host is reported, never called;
 *   - each probe: GET, no credential sent, redirects refused, a time limit per call;
 *   - a failure is counted as a failure, never as "no models": unreachable, blocked and
 *     not probed are each their own count, apart from a reachable host with no models;
 *   - the output carries id, name, engine, origin and measured values only. No token,
 *     credential field or URL path. Deterministic: no model is asked anything.
 *
 * LM Studio and vLLM hosts are listed but not probed yet (engine_not_probed): they do not
 * serve the Ollama /api/* routes, and saying "unreachable" for them would be false.
 */

const { InferenceHostError } = require('../inferenceHosts.js');

const PROBE_TIMEOUT_MS = 3000;
const MAX_MODELS = 200;
const PROBED_ENGINES = new Set(['ollama']);

const str = (v, max = 120) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const num = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

function requireOrg(orgId) {
  if (!orgId) throw new InferenceHostError('org_id_required', 'Could not resolve the caller org', 400);
}

function hostNotFound() {
  return new InferenceHostError('host_not_found', 'No local inference host with that id in this org', 404);
}

/**
 * @param {object} deps
 * @param {{ listForOrg(orgId, token), getForOrg(id, orgId) }} deps.hosts  lib/inferenceHosts.js instance
 * @param {Function} [deps.fetchImpl]
 * @param {number} [deps.timeoutMs]
 * @param {() => number} [deps.now]
 */
const MAX_BODY_BYTES = 1024 * 1024;

function createQllamaStatus({ hosts, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS, now = Date.now } = {}) {
  if (!hosts || typeof hosts.listForOrg !== 'function' || typeof hosts.getForOrg !== 'function') {
    throw new TypeError('createQllamaStatus needs an inferenceHosts instance');
  }

  // VULCAN review of P2: read at most MAX_BODY_BYTES of an answer, so a hostile or broken
  // "Ollama" cannot exhaust collector memory. Streams when the response has a body; test fakes
  // without one fall back to json().
  async function readCapped(resp) {
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > MAX_BODY_BYTES) { try { await reader.cancel(); } catch { /* already closed */ } return { tooLarge: true }; }
        chunks.push(value);
      }
      return { data: JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')) };
    }
    return { data: await resp.json() };
  }

  async function getJson(baseUrl, path) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}${path}`;
    const isTimeout = (e) => !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
    const attempt = () => fetchImpl(url, { method: 'GET', redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    let resp;
    try {
      // QLLAMA-P7: a chat turn can stall the collector event loop for seconds, so a probe to a
      // healthy host can time out. A TIMEOUT (only) is retried once, each attempt with its own
      // per-call limit; refused connections, non-2xx answers and egress refusals are not retried.
      try {
        resp = await attempt();
      } catch (e) {
        if (!isTimeout(e)) throw e;
        resp = await attempt();
      }
    } catch (e) {
      const why = isTimeout(e)
        ? `no answer within ${timeoutMs} ms`
        : ((e && e.cause && e.cause.code) || (e && e.message) || 'connection failed');
      return { ok: false, answered: false, error: `${path}: ${why}` };
    }
    if (resp.status >= 300 && resp.status < 400) return { ok: false, answered: true, error: `${path}: answered with a redirect (HTTP ${resp.status}); redirects are not followed` };
    if (!resp.ok) return { ok: false, answered: true, error: `${path}: HTTP ${resp.status}` };
    let data;
    try {
      const r = await readCapped(resp);
      if (r.tooLarge) return { ok: false, answered: true, error: `${path}: answer too large (over ${MAX_BODY_BYTES} bytes), not read` };
      data = r.data;
    } catch { return { ok: false, answered: true, error: `${path}: did not return JSON` }; }
    return { ok: true, answered: true, data };
  }

  function loadedView(m) {
    const d = (m && m.details) || {};
    const expires = str(m && m.expires_at, 40);
    let left = null;
    if (expires) {
      const t = Date.parse(expires);
      if (Number.isFinite(t)) left = Math.max(0, Math.round((t - now()) / 1000));
    }
    return {
      name: str(m && (m.name || m.model)),
      digest: str(m && m.digest, 100),
      params: str(d.parameter_size, 20),
      quant: str(d.quantization_level, 20),
      ctx: num(m && m.context_length),
      size: num(m && m.size),
      size_vram: num(m && m.size_vram),
      expires_at: expires,
      keep_alive_left_s: left,
    };
  }

  function installedView(m) {
    const d = (m && m.details) || {};
    return {
      name: str(m && (m.name || m.model)),
      size: num(m && m.size),
      params: str(d.parameter_size, 20),
      quant: str(d.quantization_level, 20),
      family: str(d.family, 40),
      modified: str(m && m.modified_at, 40),
    };
  }

  function modelList(r, view) {
    if (!r.ok) return null;
    if (!r.data || !Array.isArray(r.data.models)) return undefined; // answered, but not an Ollama list
    return r.data.models.slice(0, MAX_MODELS).map(view).filter((m) => m.name);
  }

  /** parts: subset of ['version', 'ps', 'tags'] */
  async function probeHost(view, orgId, parts) {
    const base = { id: view.id, name: view.name, engine: view.engine, origin: view.base_url };
    const want = (p) => parts.includes(p);
    const empty = {
      ...(want('version') ? { ollama_version: null } : {}),
      ...(want('ps') ? { loaded: null } : {}),
      ...(want('tags') ? { installed: null } : {}),
    };
    // Watch-only flags (additive): only when the host source (or its list view) carries them; an old credential has neither.
    const flag = (o, camel, snake) => (!o ? undefined : (typeof o[camel] === 'boolean' ? o[camel] : (typeof o[snake] === 'boolean' ? o[snake] : undefined)));
    const flags = (src) => {
      const readOnly = flag(src, 'readOnly', 'read_only') ?? flag(view, 'readOnly', 'read_only');
      const noAutoRoute = flag(src, 'noAutoRoute', 'no_auto_route') ?? flag(view, 'noAutoRoute', 'no_auto_route');
      if (readOnly !== undefined) base.read_only = readOnly;
      if (noAutoRoute !== undefined) base.no_auto_route = noAutoRoute;
    };
    if (!PROBED_ENGINES.has(view.engine)) {
      flags(null);
      return { ...base, probed: false, reachable: null, ...empty, error: { code: 'engine_not_probed', message: `${view.engine} hosts are listed but not probed yet; only Ollama is measured` }, errors: {} };
    }
    const src = await hosts.getForOrg(view.id, orgId);
    flags(src);
    if (!src) return { ...base, probed: false, reachable: false, ...empty, error: { code: 'host_unresolved', message: 'The vault did not return this host' }, errors: {} };
    if (src.blocked) return { ...base, probed: false, reachable: false, ...empty, error: { code: 'blocked_egress', message: src.blocked.message }, errors: {} };

    const paths = { version: '/api/version', ps: '/api/ps', tags: '/api/tags' };
    const results = {};
    await Promise.all(parts.map(async (p) => { results[p] = await getJson(src.baseUrl, paths[p]); }));

    const errors = {};
    const out = { ...base, probed: true, reachable: parts.some((p) => results[p].answered), ...empty };
    if (want('version')) {
      const r = results.version;
      if (r.ok && r.data && typeof r.data.version === 'string') out.ollama_version = r.data.version.slice(0, 40);
      else errors.version = r.ok ? '/api/version: no version field (is this an Ollama server?)' : r.error;
    }
    if (want('ps')) {
      const l = modelList(results.ps, loadedView);
      if (Array.isArray(l)) out.loaded = l;
      else errors.ps = l === undefined ? '/api/ps: no model list (is this an Ollama server?)' : results.ps.error;
    }
    if (want('tags')) {
      const l = modelList(results.tags, installedView);
      if (Array.isArray(l)) out.installed = l;
      else errors.tags = l === undefined ? '/api/tags: no model list (is this an Ollama server?)' : results.tags.error;
    }
    out.errors = errors;
    const n = Object.keys(errors).length;
    if (!out.reachable) out.error = { code: 'unreachable', message: `${view.name || view.id} did not answer: ${Object.values(errors)[0] || 'no answer'}` };
    else if (n) out.error = { code: 'partial', message: Object.values(errors).join('; ') };
    else out.error = null;
    return out;
  }

  function summarise(rows) {
    const s = { hosts: rows.length, reachable: 0, unreachable: 0, blocked: 0, not_probed: 0, reachable_without_models: 0, loaded_models: 0, installed_models: 0 };
    for (const h of rows) {
      if (h.error && h.error.code === 'blocked_egress') s.blocked += 1;
      else if (h.error && h.error.code === 'engine_not_probed') s.not_probed += 1;
      else if (h.reachable) s.reachable += 1;
      else s.unreachable += 1;
      if (Array.isArray(h.loaded)) s.loaded_models += h.loaded.length;
      if (Array.isArray(h.installed)) s.installed_models += h.installed.length;
      if (h.reachable && Array.isArray(h.installed) && h.installed.length === 0
        && (!('loaded' in h) || (Array.isArray(h.loaded) && h.loaded.length === 0))) s.reachable_without_models += 1;
    }
    if (rows.length && !rows.some((h) => 'installed' in h)) { delete s.installed_models; delete s.reachable_without_models; }
    if (rows.length && !rows.some((h) => 'loaded' in h)) delete s.loaded_models;
    return s;
  }

  async function selected(orgId, token, hostId) {
    requireOrg(orgId);
    const all = await hosts.listForOrg(orgId, token);
    if (hostId === undefined || hostId === null || hostId === '') return all;
    const one = all.find((h) => h.id === String(hostId));
    if (!one) throw hostNotFound();
    return [one];
  }

  async function report(orgId, token, { hostId } = {}, parts) {
    const views = await selected(orgId, token, hostId);
    const rows = await Promise.all(views.map((v) => probeHost(v, orgId, parts)));
    return { hosts: rows, summary: summarise(rows), measured_at: new Date(now()).toISOString() };
  }

  async function listHosts(orgId, token) {
    requireOrg(orgId);
    const all = await hosts.listForOrg(orgId, token);
    return {
      count: all.length,
      hosts: all.map((h) => ({ id: h.id, name: h.name, engine: h.engine, origin: h.base_url, default_model: h.default_model, probed_engine: PROBED_ENGINES.has(h.engine) })),
    };
  }

  return {
    listHosts,
    status: (orgId, token, opts) => report(orgId, token, opts, ['version', 'ps', 'tags']),
    models: (orgId, token, opts) => report(orgId, token, opts, ['tags']),
    ps: (orgId, token, opts) => report(orgId, token, opts, ['ps']),
    // QLLAMA-AWARE (lib/qllama/hostWatch.js): version + loaded only, no /api/tags, for the background watch.
    watch: (orgId, token, opts) => report(orgId, token, opts, ['version', 'ps']),
  };
}

module.exports = { createQllamaStatus, PROBE_TIMEOUT_MS };
