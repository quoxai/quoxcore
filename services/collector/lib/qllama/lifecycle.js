'use strict';
/**
 * QLLAMA P6: governed writes to one Ollama host of the caller org (warm, unload, pin, unpin, pull, rm) and the
 * deterministic fit check that runs before warm, pin and pull. No model is asked anything; every decision here is
 * arithmetic on what the host and its pushed telemetry say.
 *
 *   warm  <model>  POST /api/generate {model, prompt:"", stream:false[, keep_alive]}  loads it
 *   pin   <model>  POST /api/generate {model, prompt:"", stream:false, keep_alive:-1} stays loaded
 *   unpin <model>  POST /api/generate {model, prompt:"", stream:false}                 back to the host default keep-alive
 *   unload <model> POST /api/generate {model, keep_alive:0}
 *   pull  <model>  POST /api/pull {model, stream:false}   (long time limit; size accounted from /api/tags after)
 *   rm    <model>  DELETE /api/delete {model}
 *   bench <model>  QLLAMA P8: the fixed workload of lib/qllama/bench.js (3 x POST /api/generate or 3 x POST /api/embed),
 *                  one bench per host at a time; each rep goes to the flight recorder (kind bench_generate|bench_embed)
 *
 * Rules:
 *   - the org is the caller's (the tool's ctx.orgId or the route's req.user.org_id); the host id is a vault
 *     credential id resolved org-verified through inferenceHosts.getForOrg, which runs the egress rules BEFORE
 *     anything is sent. Another org's id, a non-host id and an unknown id are all host_not_found. Only Ollama hosts.
 *   - plan() only GETs (/api/ps, /api/tags). execute() re-plans (the host may have changed since the card) and then
 *     sends exactly ONE write call (pull may send a second, a DELETE, only to remove a pulled model whose digest is
 *     not on the org allowlist).
 *   - org policy (configResolver settings, never env-only):
 *       QLLAMA_MODEL_ALLOWLIST     comma or space separated sha256 digests, each optionally name@digest. Empty =
 *                                  no allowlist. When set, warm/pin of a model whose installed digest is not on it is
 *                                  refused, and pull needs a name@digest entry for that name (the digest is checked
 *                                  again after the pull). An unreadable list refuses everything it would govern.
 *       QLLAMA_ALLOW_CLOUD_MODELS  default false: Ollama ":cloud" models (tag cloud or *-cloud, or a tags entry that
 *                                  names a remote host) are refused for warm, pin and pull.
 *   - each answer is read capped at 1 MB; redirects are refused; no credential is sent (as lib/qllama/status.js).
 */

const TIMEOUT_MS = 5000;
const LOAD_TIMEOUT_MS = 120 * 1000; // a warm or pin waits for the model to load
const PULL_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const FRESH_MS = 30 * 1000; // same as lib/qllama/pushRoutes.js FRESH_MS
const MODEL_MAX = 200;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]*(:[A-Za-z0-9._\-]+)?$/;
const KEEP_ALIVE_RE = /^[1-9][0-9]{0,4}[smh]$/;
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/;
const PIN_HORIZON_MS = 10 * 365 * 24 * 60 * 60 * 1000; // expires_at further out than this = pinned (keep_alive -1)
const KV_ALLOWANCE_MIN = 512 * 1024 * 1024;
const KV_ALLOWANCE_FRACTION = 0.1;

const ALLOWLIST_KEY = 'QLLAMA_MODEL_ALLOWLIST';
const ALLOW_CLOUD_KEY = 'QLLAMA_ALLOW_CLOUD_MODELS';

const ACTIONS = ['warm', 'unload', 'pin', 'unpin', 'pull', 'rm', 'bench'];
// A bench loads the model, so it is governed exactly like warm: policy and fit first.
const POLICY_ACTIONS = new Set(['warm', 'pin', 'pull', 'bench']);
const BENCH_AGENT_ID = 'qllama:bench';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function refusal(error, message, extra = {}) { return { success: false, error, message, ...extra }; }

/** -> { ok:true, model } | { ok:false, message } */
function validateModel(v) {
  const m = typeof v === 'string' ? v.trim() : '';
  if (!m) return { ok: false, message: 'Name the model, e.g. qwen3:8b.' };
  if (m.length > MODEL_MAX || !MODEL_RE.test(m) || m.includes('..') || m.includes('//')) {
    return { ok: false, message: 'That is not an Ollama model name (letters, digits, . _ - / and one :tag).' };
  }
  return { ok: true, model: m };
}

/** -> { ok:true, value: string|undefined } | { ok:false, message } */
function validateKeepAlive(v) {
  if (v === undefined || v === null || v === '') return { ok: true, value: undefined };
  const s = String(v).trim();
  if (!KEEP_ALIVE_RE.test(s)) return { ok: false, message: 'keep_alive is a duration like 30m, 2h or 90s (pin keeps a model loaded; unload frees it).' };
  return { ok: true, value: s };
}

/** "qwen3" and "qwen3:latest" are the same model. */
function canonicalName(n) {
  const s = String(n || '').trim().toLowerCase();
  return s.includes(':') ? s : `${s}:latest`;
}

function normDigest(d) {
  const m = DIGEST_RE.exec(String(d || '').trim().toLowerCase());
  return m ? m[1] : null;
}

function isCloudModel(name, entry) {
  const tag = String(name || '').includes(':') ? String(name).split(':').pop().toLowerCase() : '';
  if (tag === 'cloud' || tag.endsWith('-cloud')) return true;
  return !!(entry && (entry.remote_host || entry.remote_model));
}

/** Parse the allowlist setting. -> { ok:true, entries:[{name|null, digest}] } (empty = no allowlist) | { ok:false, bad } */
function parseAllowlist(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return { ok: true, entries: [] };
  const entries = [];
  for (const tok of s.split(/[\s,]+/).filter(Boolean)) {
    const at = tok.lastIndexOf('@');
    const name = at > 0 ? tok.slice(0, at) : null;
    const digest = normDigest(at > 0 ? tok.slice(at + 1) : tok);
    if (!digest || (name !== null && !validateModel(name).ok)) return { ok: false, bad: tok.slice(0, 80) };
    entries.push({ name: name ? canonicalName(name) : null, digest });
  }
  return { ok: true, entries };
}

/**
 * The deterministic fit check. Pure: everything it needs is passed in.
 *
 * needed_bytes = the model's size on disk (/api/tags) + a context allowance of max(512 MiB, 10 %), or 0 when it is
 * already loaded. free_bytes = ram_total - ram_used from hw.memory of a FRESH push (under 30 s old). When that is
 * not enough, loaded models that are not pinned are counted as evictable, soonest keep-alive expiry first (that is
 * what Ollama frees first), until it fits or nothing is left. MAX_LOADED_MODELS, when the host reports it, forces
 * evictions too. A model larger than the whole machine (ram_total of any push, fresh or not) never fits.
 *
 * When it does not fit even after evictions, the swap check says whether it WOULD fit by pushing other apps' memory
 * into swap: swappable = ram_used - wired - bytes of the models counted as unloaded (app and compressed memory the OS
 * can page out; wired cannot be). fits stays false and every refusal is unchanged; this is information only.
 * fits_with_swap: true (swap_bytes = needed - room after evictions) | false (swap_bytes null) | null (no wired field,
 * stale or no telemetry, or it fits anyway).
 *
 * -> { fits: true|false|null, needed_bytes, free_bytes, total_bytes, would_evict:[name], loaded_count,
 *      max_loaded_models, telemetry: 'fresh'|'stale'|'none', fits_with_swap, swap_bytes, reason }
 *      (fits null = cannot tell, never a refusal)
 */
function computeFit({ model, action = 'warm', loaded = [], installed = null, telemetry = null, now = Date.now(), freshMs = FRESH_MS } = {}) {
  const want = canonicalName(model);
  const ps = (Array.isArray(loaded) ? loaded : []).filter(isObj);
  const snap = telemetry && isObj(telemetry.snapshot) ? telemetry.snapshot : null;
  const mem = snap && isObj(snap.hw) && isObj(snap.hw.memory) ? snap.hw.memory : null;
  const total = mem ? num(mem.ram_total) : null;
  const used = mem ? num(mem.ram_used) : null;
  const wired = mem ? num(mem.wired) : null;
  const fresh = !!(telemetry && num(telemetry.received_at) !== null && now - telemetry.received_at <= freshMs);
  const telemetryState = !telemetry ? 'none' : (fresh ? 'fresh' : 'stale');
  const free = fresh && total !== null && used !== null ? Math.max(0, total - used) : null;
  const maxRaw = snap && ((isObj(snap.host) && snap.host.max_loaded_models) ?? (isObj(snap.system) && snap.system.max_loaded_models));
  const maxLoaded = Number.isInteger(maxRaw) && maxRaw > 0 ? maxRaw : null;
  const base = { needed_bytes: null, free_bytes: free, total_bytes: total, would_evict: [], loaded_count: ps.length, max_loaded_models: maxLoaded, telemetry: telemetryState, fits_with_swap: null, swap_bytes: null };

  const already = ps.find((m) => canonicalName(m.name || m.model) === want);
  if (already) return { ...base, fits: true, needed_bytes: 0, reason: 'already loaded; only its keep-alive changes' };

  const size = installed ? num(installed.size) : null;
  if (size === null) {
    return { ...base, fits: null, reason: action === 'pull' ? 'size unknown until it is pulled (a pull does not load it)' : 'size unknown: the model is not installed on this host' };
  }
  const needed = size + Math.max(KV_ALLOWANCE_MIN, Math.ceil(size * KV_ALLOWANCE_FRACTION));
  base.needed_bytes = needed;
  if (total !== null && needed > total) {
    return { ...base, fits: false, fits_with_swap: false, reason: `needs ${needed} bytes, more than this machine has in total (${total} bytes)` };
  }
  if (free === null) {
    return { ...base, fits: null, reason: telemetry ? 'the last hardware push is older than 30 s, so free memory is unknown' : 'no hardware telemetry from this host (qllama --push), so free memory is unknown' };
  }

  const evictable = ps
    .map((m) => ({ name: String(m.name || m.model || ''), size: num(m.size) || 0, exp: Date.parse(m.expires_at) }))
    .filter((m) => m.name && !(Number.isFinite(m.exp) && m.exp - now > PIN_HORIZON_MS))
    .sort((a, b) => ((Number.isFinite(a.exp) ? a.exp : Infinity) - (Number.isFinite(b.exp) ? b.exp : Infinity)) || a.name.localeCompare(b.name));
  const evict = [];
  let room = free;
  let count = ps.length;
  while (room < needed || (maxLoaded !== null && count >= maxLoaded)) {
    const next = evictable.shift();
    if (!next) {
      const why = room < needed
        ? `needs ${needed} bytes; ${free} free${evict.length ? `, ${room} even after unloading ${evict.map((e) => e.name).join(', ')}` : ''}, and everything else loaded is pinned or there is nothing left to unload`
        : `this host keeps at most ${maxLoaded} models loaded and the loaded ones are pinned`;
      if (room < needed && wired !== null && used !== null) {
        const evicted = evict.reduce((n, e) => n + e.size, 0);
        const swappable = Math.max(0, used - wired - evicted);
        const short = needed - room;
        if (short <= swappable) {
          const reason = `does not fit in free memory; it would fit only by pushing about ${(short / 2 ** 30).toFixed(1)} GiB of other apps' memory into swap (slow while it loads, and the machine may stall); ${why}`;
          return { ...base, fits: false, would_evict: evict.map((e) => e.name), fits_with_swap: true, swap_bytes: short, reason };
        }
        return { ...base, fits: false, would_evict: evict.map((e) => e.name), fits_with_swap: false, reason: why };
      }
      return { ...base, fits: false, would_evict: evict.map((e) => e.name), reason: why };
    }
    evict.push(next);
    room += next.size;
    count -= 1;
  }
  return {
    ...base,
    fits: true,
    would_evict: evict.map((e) => e.name),
    reason: evict.length ? `fits after Ollama unloads ${evict.map((e) => e.name).join(', ')}` : `fits next to what is loaded (${needed} needed, ${free} free)`,
  };
}

/** One line in plain words for a card or a CLI. */
function fitWords(fit) {
  if (!fit) return 'Fit check: not run.';
  const gib = (b) => (b === null || b === undefined ? '?' : `${(b / 2 ** 30).toFixed(1)} GiB`);
  if (fit.fits === true && fit.needed_bytes === 0) return 'Fit check: already loaded.';
  if (fit.fits === true) {
    return `Fit check: fits (needs ${gib(fit.needed_bytes)}, ${gib(fit.free_bytes)} free)${fit.would_evict.length ? `; Ollama will unload ${fit.would_evict.join(', ')} to make room` : ''}.`;
  }
  if (fit.fits === false) return `Fit check: does NOT fit: ${fit.reason}.`;
  return `Fit check: unknown, ${fit.reason}.`;
}

/**
 * @param {object} deps
 * @param {{ getForOrg(id, orgId) }} deps.hosts  lib/inferenceHosts.js instance (org-verified, egress-checked)
 * @param {{ latest(orgId, hostId) }|null} [deps.telemetry]  lib/qllama/telemetry.js store
 * @param {(orgId, key) => { value, on, invalidSetting? }} [deps.getSetting]  configResolver.getSetting
 */
function createQllamaLifecycle({ hosts, telemetry = null, getSetting = null, fetchImpl = fetch, now = Date.now,
  timeoutMs = TIMEOUT_MS, loadTimeoutMs = LOAD_TIMEOUT_MS, pullTimeoutMs = PULL_TIMEOUT_MS, recordCall = null } = {}) {
  if (!hosts || typeof hosts.getForOrg !== 'function') throw new TypeError('createQllamaLifecycle needs an inferenceHosts instance');
  const settingOf = getSetting || ((orgId, key) => require('../configResolver.js').getSetting(orgId, key));
  // QLLAMA P8: the flight recorder for bench reps (fire-and-forget, never throws).
  const record = typeof recordCall === 'function' ? recordCall : (c) => require('./inferenceCalls.js').recordInferenceCall(c);
  // QLLAMA P8: hosts with a bench running right now (one bench per host at a time, this collector).
  const benchBusy = new Set();

  async function readCapped(resp) {
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.byteLength;
        if (n > MAX_BODY_BYTES) { try { await reader.cancel(); } catch { /* closed */ } return { tooLarge: true }; }
        chunks.push(value);
      }
      return { data: JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')) };
    }
    return { data: await resp.json() };
  }

  async function call(baseUrl, method, path, body, limitMs) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}${path}`;
    let resp;
    try {
      resp = await fetchImpl(url, {
        method,
        redirect: 'manual',
        headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(limitMs),
      });
    } catch (e) {
      const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? `no answer within ${limitMs} ms` : ((e && e.cause && e.cause.code) || (e && e.message) || 'connection failed');
      return { ok: false, answered: false, status: null, timedOut: !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError')), error: `${method} ${path}: ${why}` };
    }
    if (resp.status >= 300 && resp.status < 400) return { ok: false, answered: true, status: resp.status, error: `${method} ${path}: answered with a redirect (HTTP ${resp.status}); redirects are not followed` };
    let data = null;
    let tooLarge = false;
    try { const r = await readCapped(resp); tooLarge = !!r.tooLarge; data = r.tooLarge ? null : r.data; } catch { data = null; }
    if (!resp.ok) {
      const msg = data && typeof data.error === 'string' ? `: ${data.error.slice(0, 200)}` : '';
      return { ok: false, answered: true, status: resp.status, error: `${method} ${path}: HTTP ${resp.status}${msg}` };
    }
    return { ok: true, answered: true, status: resp.status, data, ...(tooLarge ? { tooLarge: true } : {}) };
  }

  async function resolveHost(orgId, hostId) {
    if (!orgId) return refusal('org_context_required', 'Could not resolve the caller org.');
    const id = typeof hostId === 'string' ? hostId.trim() : '';
    if (!id) return refusal('host_id_required', 'Name the host (its id from llama_hosts).');
    let src = null;
    // A lookup that errors is not "no such host": say so, so the caller retries instead of doubting the id.
    try { src = await hosts.getForOrg(id, orgId); } catch (err) {
      console.warn('[qllama] host lookup failed:', err && err.message);
      return refusal('host_lookup_failed', 'The host could not be looked up just now (a vault read failed); nothing was sent. Try again.');
    }
    if (!src) return refusal('host_not_found', 'No local inference host with that id in this org.');
    if (src.backendType !== 'ollama') return refusal('engine_not_supported', `${src.name || id} is a ${src.backendType} host; only Ollama hosts can be managed.`);
    if (src.blocked) return refusal('blocked_egress', src.blocked.message);
    return { success: true, src };
  }

  /** -> { ok:true, allowlist:[...]|null, allowCloud } | refusal */
  function policyFor(orgId) {
    let list;
    let cloud;
    try { list = settingOf(orgId, ALLOWLIST_KEY); cloud = settingOf(orgId, ALLOW_CLOUD_KEY); } catch { list = null; cloud = null; }
    if (!list || list.invalidSetting || !cloud || cloud.invalidSetting) {
      return refusal('policy_unavailable', `The org model policy (${ALLOWLIST_KEY}, ${ALLOW_CLOUD_KEY}) could not be read, so nothing it governs is allowed.`);
    }
    const parsed = parseAllowlist(list.value);
    if (!parsed.ok) return refusal('policy_unavailable', `${ALLOWLIST_KEY} has an entry that is not a sha256 digest or name@digest (${parsed.bad}); fix it before loading or pulling models.`);
    const allowCloud = cloud.on === true || String(cloud.value).toLowerCase() === 'true';
    return { ok: true, allowlist: parsed.entries.length ? parsed.entries : null, allowCloud };
  }

  function checkPolicy(action, model, entry, policy) {
    if (!POLICY_ACTIONS.has(action)) return null;
    if (isCloudModel(model, entry) && !policy.allowCloud) {
      return refusal('cloud_model_refused', `${model} is an Ollama cloud model (it runs on a remote service, not this machine). This org does not allow cloud models (${ALLOW_CLOUD_KEY} is off).`);
    }
    if (!policy.allowlist) return null;
    if (action === 'pull') {
      const want = canonicalName(model);
      if (!policy.allowlist.some((e) => e.name === want)) {
        return refusal('model_not_allowlisted', `${model} is not on this org's model allowlist (${ALLOWLIST_KEY} needs a ${want}@sha256:<digest> entry to pull it).`);
      }
      return null;
    }
    const digest = entry ? normDigest(entry.digest) : null;
    if (!digest || !policy.allowlist.some((e) => e.digest === digest)) {
      return refusal('model_not_allowlisted', `${model}${digest ? ` (digest ${digest.slice(0, 12)})` : ''} is not on this org's model allowlist (${ALLOWLIST_KEY}).`);
    }
    return null;
  }

  async function inspect(src) {
    const [ps, tags] = await Promise.all([call(src.baseUrl, 'GET', '/api/ps', undefined, timeoutMs), call(src.baseUrl, 'GET', '/api/tags', undefined, timeoutMs)]);
    if (!ps.ok || !tags.ok) return refusal('host_unreachable', `${src.name || src.id} did not answer: ${(!ps.ok ? ps.error : tags.error)}`);
    const loaded = isObj(ps.data) && Array.isArray(ps.data.models) ? ps.data.models.filter(isObj) : null;
    const installed = isObj(tags.data) && Array.isArray(tags.data.models) ? tags.data.models.filter(isObj) : null;
    if (!loaded || !installed) return refusal('host_unreachable', `${src.name || src.id} did not return Ollama model lists (is this an Ollama server?)`);
    return { success: true, loaded, installed };
  }

  const find = (list, model) => list.find((m) => canonicalName(m.name || m.model) === canonicalName(model)) || null;

  function latestTelemetry(orgId, hostId) {
    if (!telemetry || typeof telemetry.latest !== 'function') return null;
    try { return telemetry.latest(orgId, hostId) || null; } catch { return null; }
  }

  /**
   * GETs only. -> { success:true, host:{id,name}, action, model, digest, installed, loaded, cloud, fit } or a refusal
   * (refused before any card: unknown host, egress, policy, a model that will not fit, nothing to do).
   */
  async function plan(orgId, hostId, action, model, { keepAlive, workload } = {}) {
    if (!ACTIONS.includes(action)) return refusal('invalid_action', `action must be one of ${ACTIONS.join(', ')}`);
    const vm = validateModel(model);
    if (!vm.ok) return refusal('invalid_model', vm.message);
    const ka = validateKeepAlive(keepAlive);
    if (!ka.ok) return refusal('invalid_keep_alive', ka.message);
    const wl = action === 'bench' ? require('./bench.js').validateWorkload(workload) : { ok: true };
    if (!wl.ok) return refusal('invalid_workload', wl.message);
    const h = await resolveHost(orgId, hostId);
    if (!h.success) return h;
    const { src } = h;
    const seen = await inspect(src);
    if (!seen.success) return seen;
    const entry = find(seen.installed, vm.model);
    const loadedEntry = find(seen.loaded, vm.model);
    const out = {
      success: true,
      host: { id: src.id, name: src.name || null },
      action,
      model: vm.model,
      ...(ka.value ? { keep_alive: ka.value } : {}),
      ...(action === 'bench' ? { workload: wl.workload } : {}),
      digest: entry ? normDigest(entry.digest) : null,
      installed: !!entry,
      loaded: !!loadedEntry,
      cloud: isCloudModel(vm.model, entry),
      fit: null,
    };
    const ctx = { host: out.host, model: vm.model, action };
    if (action === 'bench' && benchBusy.has(src.id)) {
      return refusal('bench_in_progress', `A bench is already running on ${src.name || src.id}; one bench per host at a time, try again when it finishes.`, ctx);
    }
    if ((action === 'warm' || action === 'pin' || action === 'rm' || action === 'bench') && !entry) {
      return refusal('model_not_installed', `${vm.model} is not installed on ${src.name || src.id}${action === 'rm' ? '' : '; pull it first'}.`, ctx);
    }
    if ((action === 'unload' || action === 'unpin') && !loadedEntry) {
      return refusal('model_not_loaded', `${vm.model} is not loaded on ${src.name || src.id}; nothing to ${action}.`, ctx);
    }
    if (POLICY_ACTIONS.has(action)) {
      const policy = policyFor(orgId);
      if (!policy.ok) return { ...policy, ...ctx };
      const refused = checkPolicy(action, vm.model, entry, policy);
      if (refused) return { ...refused, ...ctx };
      out.fit = computeFit({ model: vm.model, action, loaded: seen.loaded, installed: entry, telemetry: latestTelemetry(orgId, src.id), now: now() });
      if (out.fit.fits === false) return refusal('model_does_not_fit', `${vm.model} will not fit on ${src.name || src.id}: ${out.fit.reason}.`, { ...ctx, fit: out.fit });
    }
    out._src = src;
    out._entry = entry;
    return out;
  }

  function strip(p) { const { _src, _entry, ...rest } = p; return rest; }

  /** The read behind `quox llama fit` / llama_fit: policy and fit for loading a model, nothing sent. */
  async function fitReport(orgId, hostId, model) {
    const p = await plan(orgId, hostId, 'warm', model);
    if (p.success) return { ...strip(p), allowed: true };
    if (['model_does_not_fit', 'model_not_allowlisted', 'cloud_model_refused', 'model_not_installed', 'policy_unavailable'].includes(p.error)) {
      return { success: true, host: p.host, model: p.model, allowed: false, refused: { error: p.error, message: p.message }, fit: p.fit || null };
    }
    return p;
  }

  /**
   * After approval: re-plan, then ONE write. -> { success, sent, action, host, model, http_status, ... } | refusal
   * (sent:false). The caller emits the evidence envelope when sent is true.
   */
  async function execute(orgId, hostId, action, model, { keepAlive, workload } = {}) {
    const p = await plan(orgId, hostId, action, model, { keepAlive, workload });
    if (!p.success) return { ...p, sent: false };
    const src = p._src;
    const base = { action, host: p.host, model: p.model, digest: p.digest, fit: p.fit };
    if (action === 'bench') return runBench(orgId, src, p, base);
    let r;
    let extra = {};
    if (action === 'warm' || action === 'pin' || action === 'unpin') {
      const body = { model: p.model, prompt: '', stream: false };
      if (action === 'pin') body.keep_alive = -1;
      else if (action === 'warm' && p.keep_alive) body.keep_alive = p.keep_alive;
      r = await call(src.baseUrl, 'POST', '/api/generate', body, loadTimeoutMs);
      extra = { keep_alive: action === 'pin' ? -1 : (body.keep_alive || 'host default') };
    } else if (action === 'unload') {
      r = await call(src.baseUrl, 'POST', '/api/generate', { model: p.model, keep_alive: 0 }, timeoutMs);
    } else if (action === 'rm') {
      r = await call(src.baseUrl, 'DELETE', '/api/delete', { model: p.model }, timeoutMs);
      extra = { bytes_freed: p._entry ? num(p._entry.size) : null };
    } else if (action === 'pull') {
      const before = p._entry ? num(p._entry.size) : 0;
      r = await call(src.baseUrl, 'POST', '/api/pull', { model: p.model, stream: false }, pullTimeoutMs);
      if (r.ok) {
        const after = await call(src.baseUrl, 'GET', '/api/tags', undefined, timeoutMs);
        const entry = after.ok && isObj(after.data) && Array.isArray(after.data.models) ? find(after.data.models.filter(isObj), p.model) : null;
        const size = entry ? num(entry.size) : null;
        const digest = entry ? normDigest(entry.digest) : null;
        extra = { bytes_before: before, bytes_after: size, bytes_added: size === null ? null : size - (before || 0), digest };
        const policy = policyFor(orgId);
        const allowed = policy.ok && (!policy.allowlist || (digest && policy.allowlist.some((e) => e.digest === digest && e.name === canonicalName(p.model))));
        if (!allowed) {
          const del = await call(src.baseUrl, 'DELETE', '/api/delete', { model: p.model }, timeoutMs);
          return {
            success: false, sent: true, error: 'digest_not_allowlisted', ...base, ...extra, removed: del.ok, http_status: r.status,
            message: `${p.model} was pulled but its digest ${digest ? digest.slice(0, 12) : '(unknown)'} is not the allowlisted one, so it was ${del.ok ? 'removed again' : `NOT removed (${del.error}); remove it by hand`}.`,
          };
        }
        if (entry) extra.fit_after = computeFit({ model: p.model, action: 'warm', loaded: [], installed: entry, telemetry: latestTelemetry(orgId, src.id), now: now() });
      }
    }
    if (!r.ok) return { success: false, sent: r.answered, error: 'ollama_error', message: r.error, http_status: r.status, ...base };
    return { success: true, sent: true, http_status: r.status, ...base, ...extra };
  }

  /**
   * QLLAMA P8: the fixed workload on this host (lib/qllama/bench.js), after the re-plan. Claims the host first (no await
   * between the check and the claim), so a second bench on the same host is refused while this one runs. Each rep is
   * recorded (kind bench_generate|bench_embed, agent qllama:bench). The host address goes to the recorder only (which
   * keeps scheme://host:port and never serves it); it is not in the result.
   * -> { success (at least one rep worked), sent:true, workload, reps, summary, started_at, finished_at,
   *      telemetry_start, telemetry_end, ...base } | refusal (sent:false)
   */
  async function runBench(orgId, src, p, base) {
    if (benchBusy.has(src.id)) return { ...refusal('bench_in_progress', `A bench is already running on ${src.name || src.id}; one bench per host at a time.`), sent: false, ...base };
    benchBusy.add(src.id);
    try {
      const bench = require('./bench.js');
      const telemetryStart = bench.telemetryBrief(latestTelemetry(orgId, src.id));
      const kind = p.workload === 'embed' ? 'bench_embed' : 'bench_generate';
      const out = await bench.runWorkload({
        model: p.model,
        workload: p.workload,
        now,
        request: (method, path, body) => call(src.baseUrl, method, path, body, loadTimeoutMs),
        onRep: (rep) => record({
          orgId, agentId: BENCH_AGENT_ID, kind, provider: 'ollama', hostId: src.id, hostOrigin: src.baseUrl, model: p.model,
          promptTokens: rep.prompt_tokens, outputTokens: kind === 'bench_generate' ? rep.output_tokens : null, ttftMs: rep.ttft_ms,
          prefillTps: rep.prefill_tps, decodeTps: rep.decode_tps, latencyMs: rep.wall_ms,
          outcome: rep.ok ? 'ok' : (rep.timed_out ? 'timeout' : 'error'), errorCode: rep.ok ? null : String(rep.error || 'bench_rep_failed').slice(0, 64),
        }),
      });
      const telemetryEnd = bench.telemetryBrief(latestTelemetry(orgId, src.id));
      const ok = out.summary.reps_ok > 0;
      return {
        success: ok, sent: true, ...base, workload: p.workload, ...out, telemetry_start: telemetryStart, telemetry_end: telemetryEnd,
        ...(ok ? {} : { error: 'bench_failed', message: `No rep of the ${p.workload} bench worked on ${src.name || src.id}: ${(out.reps[0] && out.reps[0].error) || 'no answer'}` }),
      };
    } finally {
      benchBusy.delete(src.id);
    }
  }

  return { plan: async (...a) => { const p = await plan(...a); return p.success ? strip(p) : p; }, execute, fitReport };
}

module.exports = {
  createQllamaLifecycle, computeFit, fitWords, parseAllowlist, isCloudModel, validateModel, validateKeepAlive, canonicalName,
  ACTIONS, ALLOWLIST_KEY, ALLOW_CLOUD_KEY, FRESH_MS, PULL_TIMEOUT_MS,
};
