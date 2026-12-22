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
 *   pull  <model>  POST /api/pull {model, stream:true}    (long time limit; progress lines read as they come, so the
 *                  answer starts at once: with stream:false no header came until the download ended and fetch gave up
 *                  after 300 s, UND_ERR_HEADERS_TIMEOUT, 2026-12-07; size accounted from /api/tags after)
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
// A pull fails when its progress stream goes quiet for PULL_IDLE_MS; PULL_TIMEOUT_MS is only the outer cap. The old
// 30 min total cap failed a 20 GB pull that was still downloading on a slower link (2026-12-08).
const PULL_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const PULL_IDLE_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const FRESH_MS = 30 * 1000; // same as lib/qllama/pushRoutes.js FRESH_MS
const MODEL_MAX = 200;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/]*(:[A-Za-z0-9._\-]+)?$/;
const KEEP_ALIVE_RE = /^[1-9][0-9]{0,4}[smh]$/;
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/;
const PIN_HORIZON_MS = 10 * 365 * 24 * 60 * 60 * 1000; // expires_at further out than this = pinned (keep_alive -1)
const KV_ALLOWANCE_MIN = 512 * 1024 * 1024;
const KV_ALLOWANCE_FRACTION = 0.1;

// quox#2161: the fit read for a model that is not installed takes its size from the Ollama registry manifest.
const REGISTRY_ORIGIN = 'https://registry.ollama.ai';
const REGISTRY_HOST = 'registry.ollama.ai';
const REGISTRY_TIMEOUT_MS = 10 * 1000;
const REGISTRY_MAX_HOPS = 3;
const MANIFEST_ACCEPT = 'application/vnd.docker.distribution.manifest.v2+json';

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
    const why = !telemetry ? 'no hardware telemetry from this host (qllama --push), so free memory is unknown'
      : (fresh ? 'the latest hardware push carries no memory figures, so free memory is unknown' : 'the last hardware push is older than 30 s, so free memory is unknown');
    return { ...base, fits: null, reason: why };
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
  const reg = fit.source === 'registry_manifest';
  if (reg && fit.checked === false) return `Fit check: not checked, ${fit.reason}.`;
  const from = reg ? ' (size from the Ollama registry; the model is not installed yet)' : '';
  if (fit.fits === true && fit.needed_bytes === 0) return 'Fit check: already loaded.';
  if (fit.fits === true) {
    return `Fit check: fits (needs ${gib(fit.needed_bytes)}, ${gib(fit.free_bytes)} free)${fit.would_evict.length ? `; Ollama will unload ${fit.would_evict.join(', ')} to make room` : ''}${from}.`;
  }
  if (fit.fits === false) return `Fit check: does NOT fit: ${fit.reason}${from}.`;
  return `Fit check: unknown, ${fit.reason}${from}.`;
}

// quox#2161: the registry fetch goes through the collector egress guard (lib/securityDomainVerification.js
// assertSafeEgressHost, the same guard geminiImageExecutor uses for external URLs). Tests swap the guard here; the
// createQllamaLifecycle parameters are left alone.
let registryEgress = {};
function _setRegistryEgressForTest(deps) { registryEgress = deps || {}; }
function registryGuard(host) {
  return (registryEgress.assertSafeEgressHost || require('../securityDomainVerification.js').assertSafeEgressHost)(host);
}

/**
 * The registry manifest path for an Ollama model name. -> { ok:true, path } | { ok:false, why }
 * "gemma3:4b" -> /v2/library/gemma3/manifests/4b; "user/model" -> /v2/user/model/manifests/latest. A name that names
 * another registry (a dot in its first part, e.g. hf.co/...) or has more than two parts is not on registry.ollama.ai.
 */
function registryManifestPath(model) {
  const s = String(model || '').trim();
  const colon = s.indexOf(':');
  const name = colon >= 0 ? s.slice(0, colon) : s;
  const tag = colon >= 0 ? s.slice(colon + 1) : 'latest';
  const parts = name.split('/').filter(Boolean);
  if (!parts.length || !tag || parts.length > 2 || (parts.length === 2 && parts[0].includes('.'))) {
    return { ok: false, why: 'the name is not an ollama.com registry model' };
  }
  const repo = parts.length === 1 ? ['library', parts[0]] : parts;
  return { ok: true, path: `/v2/${repo.map(encodeURIComponent).join('/')}/manifests/${encodeURIComponent(tag)}` };
}

/** Sum layers[].size + config.size of an image manifest. -> bytes | null (never a guess). */
function manifestBytes(m) {
  if (!isObj(m) || !Array.isArray(m.layers) || !m.layers.length) return null;
  let total = 0;
  for (const l of m.layers) {
    const n = isObj(l) ? num(l.size) : null;
    if (n === null || n < 0 || !Number.isInteger(n)) return null;
    total += n;
  }
  if (m.config !== undefined) {
    const c = isObj(m.config) ? num(m.config.size) : null;
    if (c === null || c < 0 || !Number.isInteger(c)) return null;
    total += c;
  }
  return total;
}

/**
 * @param {object} deps
 * @param {{ getForOrg(id, orgId) }} deps.hosts  lib/inferenceHosts.js instance (org-verified, egress-checked)
 * @param {{ latest(orgId, hostId) }|null} [deps.telemetry]  lib/qllama/telemetry.js store
 * @param {(orgId, key) => { value, on, invalidSetting? }} [deps.getSetting]  configResolver.getSetting
 * @param {{ assertNotProtectedResolved(ctx, action) }|null} [deps.protectedHosts]  lib/protectedHosts.js (lazy default)
 */
function createQllamaLifecycle({ hosts, telemetry = null, getSetting = null, fetchImpl = fetch, now = Date.now,
  timeoutMs = TIMEOUT_MS, loadTimeoutMs = LOAD_TIMEOUT_MS, pullTimeoutMs = PULL_TIMEOUT_MS, pullIdleMs = PULL_IDLE_MS, recordCall = null, protectedHosts = null } = {}) {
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

  /**
   * POST /api/pull with stream:true. Ollama answers at once and sends one JSON line per progress step, ending in
   * {"status":"success"} or {"error":"..."}. Only the last line is kept (a 20 GB pull sends thousands). A stream that
   * ends without success is a failure. -> same shape as call(): { ok, answered, status, error? }
   */
  async function pullStream(baseUrl, model, limitMs, idleMs = pullIdleMs) {
    const path = '/api/pull';
    // Two limits on one controller: idleMs with no progress line (reset on every chunk), limitMs overall.
    const ctl = new AbortController();
    let why = null;
    const stop = (kind) => { if (!why) { why = kind; ctl.abort(Object.assign(new Error(kind), { name: 'AbortError' })); } };
    const total = setTimeout(() => stop('total'), limitMs);
    let idle = setTimeout(() => stop('idle'), idleMs);
    const poke = () => { clearTimeout(idle); idle = setTimeout(() => stop('idle'), idleMs); };
    try {
      return await pullStreamRun(url0(baseUrl, path), path, model, limitMs, idleMs, ctl.signal, poke, () => why);
    } finally {
      clearTimeout(total);
      clearTimeout(idle);
    }
  }

  function url0(baseUrl, path) { return `${String(baseUrl).replace(/\/+$/, '')}${path}`; }

  /** How far a pull got, from its last progress line: ' (last step: pulling ab, 25% of 20.0 GB)'. */
  function pullProgress(last) {
    if (!last || !last.status) return ' (last step: none)';
    const t = Number(last.total);
    const c = Number(last.completed);
    const pct = t > 0 && Number.isFinite(c) ? `, ${Math.floor((c / t) * 100)}% of ${(t / 1e9).toFixed(1)} GB` : '';
    return ` (last step: ${String(last.status).slice(0, 80)}${pct})`;
  }

  async function pullStreamRun(url, path, model, limitMs, idleMs, signal, poke, stoppedBy) {
    let resp;
    const limitText = () => (stoppedBy() === 'idle' ? `no progress for ${idleMs} ms` : `not finished within ${limitMs} ms`);
    try {
      resp = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: { Accept: 'application/x-ndjson, application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, stream: true }),
        signal,
      });
    } catch (e) {
      const timedOut = !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      const why = timedOut ? (stoppedBy() === 'idle' ? `no answer within ${idleMs} ms` : `no answer within ${limitMs} ms`) : ((e && e.cause && e.cause.code) || (e && e.message) || 'connection failed');
      return { ok: false, answered: false, status: null, timedOut, error: `POST ${path}: ${why}` };
    }
    if (resp.status >= 300 && resp.status < 400) return { ok: false, answered: true, status: resp.status, error: `POST ${path}: answered with a redirect (HTTP ${resp.status}); redirects are not followed` };
    const fail = (why) => ({ ok: false, answered: true, status: resp.status, error: `POST ${path}: ${resp.ok ? '' : `HTTP ${resp.status}: `}${String(why).slice(0, 200)}` });
    let last = null;
    const take = (line) => {
      const t = line.trim();
      if (!t) return;
      try { last = JSON.parse(t); } catch { /* a torn or non-JSON line is skipped; only the last whole line counts */ }
    };
    try {
      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          poke();
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            take(buf.slice(0, i));
            buf = buf.slice(i + 1);
            if (last && typeof last.error === 'string') { try { await reader.cancel(); } catch { /* closed */ } return fail(last.error); }
          }
          if (buf.length > MAX_BODY_BYTES) return fail('a progress line was too long');
        }
        take(buf + dec.decode());
      } else {
        last = await resp.json();
      }
    } catch (e) {
      const timedOut = !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      const how = timedOut ? limitText() : `the progress stream broke (${(e && e.cause && e.cause.code) || (e && e.message) || 'read failed'})`;
      return { ok: false, answered: true, status: resp.status, timedOut, error: `POST ${path}: ${how}${pullProgress(last)}` };
    }
    if (last && typeof last.error === 'string') return fail(last.error);
    if (!resp.ok) return fail('no reason given');
    if (!last || last.status !== 'success') return fail(`the progress stream ended before success${pullProgress(last)}`);
    return { ok: true, answered: true, status: resp.status, data: last };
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
   * Watch-only hosts. A write (every action, bench included) is refused right after the host resolves, before any call
   * to it: a host marked readOnly, then a host on the protected list (lib/protectedHosts.js, matched on the URL host and
   * its resolved addresses). An unreadable list or a name that cannot be resolved refuses too. -> refusal | null
   */
  async function writeGuard(src, ctx) {
    const label = src.name || src.id;
    if (src.readOnly === true) {
      return refusal('host_watch_only', `${label} is watch only: Quox will not pull, remove, load, unload, pin or bench models there. An org admin can lift it with quox llama hosts set ${src.id} --writable.`, ctx);
    }
    const r = await require('./protectedCheck.js').checkProtected({ url: src.baseUrl, action: 'write', protectedHosts });
    if (r.ok) return null;
    if (r.error === 'host_protected') return refusal('host_protected', `${label} is a protected host (watch only by the owner's policy); nothing was sent.`, ctx);
    if (r.error === 'protected_host_unresolvable') {
      return refusal('protected_host_unresolvable', `The name of ${label} could not be resolved, so it could not be checked against the protected-host list; nothing was sent. Try again.`, ctx);
    }
    return refusal('protected_list_unavailable', 'The protected-host list could not be read, so no change was made. Try again.', ctx);
  }

  /**
   * GETs only. -> { success:true, host:{id,name}, action, model, digest, installed, loaded, cloud, fit } or a refusal
   * (refused before any card: unknown host, egress, watch only or protected, policy, a model that will not fit,
   * nothing to do). purpose 'write' (default) applies the watch-only guard; 'read' (the fit read) does not.
   */
  async function plan(orgId, hostId, action, model, { keepAlive, workload, purpose = 'write', registryFit = false } = {}) {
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
    if (purpose !== 'read') {
      const guarded = await writeGuard(src, { host: { id: src.id, name: src.name || null }, model: vm.model, action });
      if (guarded) return guarded;
    }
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
      // quox#2161: only the fit read (fitReport) asks the registry; warm itself still needs the model installed.
      if (registryFit && action === 'warm') return fitFromRegistry(orgId, src, seen, out, ctx);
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

  /**
   * quox#2161: GET the registry manifest of a model (https://registry.ollama.ai only, the collector egress guard on
   * every hop, redirects followed by hand and re-guarded, 10 s for the whole read, 1 MB cap, no credential sent).
   * -> { ok:true, bytes } (sum of layers[].size + config.size) | { ok:false, why }. Never a size guessed from the name.
   */
  async function registrySize(model) {
    const mp = registryManifestPath(model);
    if (!mp.ok) return { ok: false, why: mp.why };
    let current = new URL(`${REGISTRY_ORIGIN}${mp.path}`);
    const signal = AbortSignal.timeout(REGISTRY_TIMEOUT_MS);
    let resp;
    try {
      for (let hop = 0; ; hop++) {
        if (current.protocol !== 'https:') return { ok: false, why: 'the registry redirected to an address that is not https' };
        await registryGuard(current.hostname.replace(/^\[|\]$/g, ''));
        resp = await fetchImpl(current.toString(), { method: 'GET', redirect: 'manual', headers: { Accept: MANIFEST_ACCEPT }, signal });
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('location') : null;
          if (!loc) return { ok: false, why: `${REGISTRY_HOST} answered HTTP ${resp.status} with no redirect location` };
          if (hop >= REGISTRY_MAX_HOPS) return { ok: false, why: `${REGISTRY_HOST} redirected too many times` };
          current = new URL(loc, current);
          continue;
        }
        break;
      }
    } catch (e) {
      const timedOut = !!(e && (e.name === 'TimeoutError' || e.name === 'AbortError'));
      const why = timedOut ? `no answer within ${REGISTRY_TIMEOUT_MS} ms` : ((e && e.cause && e.cause.code) || (e && e.message) || 'connection failed');
      return { ok: false, why: String(why).slice(0, 200) };
    }
    if (!resp.ok) return { ok: false, why: `${REGISTRY_HOST} answered HTTP ${resp.status}` };
    let data;
    try {
      const r = await readCapped(resp);
      if (r.tooLarge) return { ok: false, why: 'the manifest was larger than 1 MB' };
      data = r.data;
    } catch {
      return { ok: false, why: 'the registry answer was not JSON' };
    }
    const bytes = manifestBytes(data);
    if (bytes === null) return { ok: false, why: 'the manifest lists no layer sizes' };
    return { ok: true, bytes };
  }

  /**
   * quox#2161: the fit read for a model that is not installed. Policy first (cloud and allowlist refusals as for a pull,
   * the registry is not contacted), then the registry size through the same computeFit. A registry that cannot be read
   * is "not checked" with the reason, never a yes.
   */
  async function fitFromRegistry(orgId, src, seen, out, ctx) {
    const policy = policyFor(orgId);
    if (!policy.ok) return { ...policy, ...ctx };
    const refused = checkPolicy('pull', out.model, null, policy);
    if (refused) return { ...refused, ...ctx };
    const reg = await registrySize(out.model);
    const telem = latestTelemetry(orgId, src.id);
    if (!reg.ok) {
      const base = computeFit({ model: out.model, action: 'warm', loaded: seen.loaded, installed: null, telemetry: telem, now: now() });
      out.fit = { ...base, fits: null, checked: false, needed_bytes: null, would_evict: [], fits_with_swap: null, swap_bytes: null, source: 'registry_manifest', registry_bytes: null, reason: `registry size unavailable (${reg.why})` };
    } else {
      out.fit = { ...computeFit({ model: out.model, action: 'warm', loaded: seen.loaded, installed: { size: reg.bytes }, telemetry: telem, now: now() }), source: 'registry_manifest', registry_bytes: reg.bytes };
      if (out.fit.fits === false) return refusal('model_does_not_fit', `${out.model} will not fit on ${src.name || src.id}: ${out.fit.reason} (size from the Ollama registry).`, { ...ctx, fit: out.fit });
    }
    out._src = src;
    out._entry = null;
    return out;
  }

  /**
   * QLLAMA P6 (proof case qllama-fit-registry-scratch, 2026-12-13): with free memory unknown the agent still said
   * "My guess ... is that it will fit". The result itself now says the verdict, and when it is unknown it carries the
   * instruction not to guess, so the rule travels with the data and not only in the tool description.
   */
  function withFitVerdict(r) {
    const fit = r && r.fit;
    if (!fit || typeof fit !== 'object') return r;
    if (fit.fits === true) return { ...r, verdict: 'fits' };
    if (fit.fits === false) return { ...r, verdict: 'does_not_fit' };
    if (fit.fits === null) {
      // Name the unknown honestly: free memory, or (registry or size unread) the fit itself.
      const memUnknown = fit.free_bytes === null || fit.free_bytes === undefined;
      const what = memUnknown ? 'Free memory is unknown' : 'Whether it fits is unknown';
      // No read failed when the host simply never pushed telemetry: "couldn't get" would claim one (proof run 2026-12-15).
      const state = fit.telemetry === 'stale' ? 'the host has not reported its memory in the last 30 seconds'
        : fit.telemetry === 'fresh' ? 'its latest report carries no memory figures' : 'the host has not reported its memory';
      const said = memUnknown ? ` Say ${state}; never say you could not get, read or reach it, because no read failed.` : '';
      return { ...r, verdict: 'unknown', instruction: `${what} (${fit.reason || 'no reason given'}). Say you cannot tell whether it fits; give no verdict or guess.${said}` };
    }
    return r;
  }

  function strip(p) { const { _src, _entry, ...rest } = p; return rest; }

  /**
   * The read behind `quox llama fit` / llama_fit: policy and fit for loading a model, nothing sent. A model that is
   * not installed is sized from the Ollama registry manifest (fit.source registry_manifest), quox#2161.
   */
  async function fitReport(orgId, hostId, model) {
    const p = await plan(orgId, hostId, 'warm', model, { purpose: 'read', registryFit: true });
    if (p.success) return withFitVerdict({ ...strip(p), allowed: true });
    if (['model_does_not_fit', 'model_not_allowlisted', 'cloud_model_refused', 'model_not_installed', 'policy_unavailable'].includes(p.error)) {
      return withFitVerdict({ success: true, host: p.host, model: p.model, allowed: false, refused: { error: p.error, message: p.message }, fit: p.fit || null });
    }
    return p;
  }

  /**
   * After approval: re-plan, then ONE write. -> { success, sent, action, host, model, http_status, ... } | refusal
   * (sent:false). The caller emits the evidence envelope when sent is true.
   */
  async function execute(orgId, hostId, action, model, { keepAlive, workload } = {}) {
    const p = await plan(orgId, hostId, action, model, { keepAlive, workload, purpose: 'write' });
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
      r = await pullStream(src.baseUrl, p.model, pullTimeoutMs);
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
  createQllamaLifecycle, computeFit, fitWords, parseAllowlist, registryManifestPath, manifestBytes, _setRegistryEgressForTest, isCloudModel, validateModel, validateKeepAlive, canonicalName,
  ACTIONS, ALLOWLIST_KEY, ALLOW_CLOUD_KEY, FRESH_MS, PULL_TIMEOUT_MS, PULL_IDLE_MS,
};
