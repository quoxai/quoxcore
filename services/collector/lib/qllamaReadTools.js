'use strict';
/**
 * QLLAMA P2: read-only chat tools for the org's local model servers (Ollama, LM Studio, vLLM).
 *
 *   llama_hosts   the org's hosts: id, name, engine, origin (no probe)
 *   llama_status  per host: reachable, Ollama version, loaded models, installed models
 *   llama_models  installed models per host
 *   llama_ps      loaded models per host (VRAM, context, keep-alive left)
 *   llama_hw      QLLAMA P4: hardware telemetry PUSHED by qllama on each host (power, temps, fans, memory
 *                 pressure, decode tok/s, busy slots), latest summary + 24 h of one-per-minute history
 *   llama_watch   QLLAMA P4b: that pushed history over the last N minutes (default 60, at most 1440) summarised per
 *                 metric: min, avg, max, last and a trend word (lib/qllama/watch.js); no data is an empty answer
 *   llama_why    QLLAMA P5: why one host is slow, from measured numbers only (lib/qllama/why.js over one status
 *                probe and the pushed telemetry): verdict, findings with their numbers and advice, and what was not checked
 *   llama_history QLLAMA P3: the flight recorder's local inference calls, newest first (agent, model, host, kind, since, limit)
 *   llama_top     QLLAMA P3: calls, tokens, errors and latency per model, agent or host since a time (default 24 h)
 *   llama_queue   QLLAMA P7: the admission queues per host pool now: slots in use, waiting per lane, timeouts, rejections
 *   llama_benches QLLAMA P8: the org's kept benches (fixed workload results), newest first (host, model, limit)
 *
 * Each one is a GET of the collector's own /api/v1/llama/* route with the caller's bearer
 * (ctx.token), so the route's auth, the local-inference licence gate, the org scoping and
 * the egress rules (lib/qllama/status.js) are exactly the CLI's. Rules kept here:
 *  - READ-ONLY. Pulling, deleting, loading or unloading a model is a later approval path.
 *  - The org is ctx.orgId's, applied by the route from the bearer; no tool takes an org.
 *  - A non-2xx is an error with its status, never "no hosts" or "no models".
 *  - Gated per tool on the 'local-inference' licence (TOOL_REQUIRES_PLUGIN in agentTools.js).
 */

const COLLECTOR_SELF = () => `http://127.0.0.1:${process.env.COLLECTOR_PORT || process.env.PORT || 9848}`;
// The route probes each host with a 3s limit per call, in parallel; leave room for the vault list.
const TIMEOUT_MS = 15000;
const HOST_ID_MAX = 128;

function needOrgAndUser(ctx, tool) {
  if (!ctx || !ctx.orgId || !ctx.token) {
    return { success: false, error: 'org_context_required', message: `${tool} needs an authenticated user session with organization context.` };
  }
  return null;
}

const hasHostList = (body) => Array.isArray(body.hosts);

// A host's network address never reaches chat (the same rule as the history route: host_origin is never sent to a
// caller or into chat; host_id names the host). The CLI still shows the owner the URL; this is only the model's copy.
const URL_KEYS = new Set(['origin', 'base_url', 'baseUrl', 'url', 'host_origin']);
const HIDDEN = '(address hidden)';
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g;
const IPV6_BRACKET_RE = /\[[0-9A-Fa-f:.]+(?:%[\w.-]+)?\](?::\d{1,5})?/g;
// Names that are addresses in all but name: Tailscale MagicDNS (*.ts.net) and mDNS (*.local), with an optional port.
// Label repeat bounded to {1,10} (VULCAN): an unbounded '+' here is quadratic on runs like 'a.a.a.' (8.9 s at 50k chars),
// and these strings can come from an org-registered remote host, so one org could stall the shared event loop.
const LOCAL_NAME_RE = /\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,10}(?:ts\.net|local)\b(?::\d{1,5})?/gi;
// Belt and braces: no single string reaches the regexes longer than this; the rest is cut and marked.
const MAX_SCRUB_CHARS = 8000;
// Bare IPv6 (fe80::1, 2001:db8::5, the full 8-group form) with an optional %zone. A candidate counts only with '::' or at
// least 5 groups, so clock times (12:30:45), durations and model tags (qwen3:14b) are left alone.
const IPV6_BARE_RE = /(?<![0-9A-Za-z:.])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?:%[0-9A-Za-z_.-]+)?(?![0-9A-Za-z:])/g;
function bareIpv6(m) {
  const addr = m.split('%')[0];
  if (!/[0-9A-Fa-f]/.test(addr)) return m;
  return addr.includes('::') || addr.split(':').length >= 5 ? HIDDEN : m;
}
function hideAddresses(v) {
  if (typeof v === 'string') {
    if (v.length > MAX_SCRUB_CHARS) v = `${v.slice(0, MAX_SCRUB_CHARS)} (cut)`;
    return v.replace(IPV6_BRACKET_RE, HIDDEN).replace(LOCAL_NAME_RE, HIDDEN).replace(IPV4_RE, HIDDEN).replace(IPV6_BARE_RE, bareIpv6);
  }
  if (Array.isArray(v)) return v.map(hideAddresses);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) if (!URL_KEYS.has(k)) out[k] = hideAddresses(x);
    return out;
  }
  return v;
}

// Every result (success, the hw no_telemetry state, errors) is scrubbed before it reaches chat.
async function readRoute(...args) { return hideAddresses(await readRouteRaw(...args)); }

async function readRouteRaw(verb, input, ctx, tool, { valid = hasHostList, expect = 'host list', params = null } = {}) {
  const refused = needOrgAndUser(ctx, tool);
  if (refused) return refused;
  let qs = '';
  if (params) {
    // QLLAMA P3: only the named filters are sent, as given; the route validates them and answers 400 on a bad one.
    const sp = new URLSearchParams();
    for (const p of params) {
      const v = input ? input[p] : undefined;
      if ((typeof v === 'string' && v.trim()) || (typeof v === 'number' && Number.isFinite(v))) sp.set(p, String(v).trim());
    }
    qs = sp.toString() ? `?${sp.toString()}` : '';
  } else {
    const host = input && typeof input.host === 'string' && input.host.trim() ? input.host.trim() : null;
    if (host && host.length > HOST_ID_MAX) return { success: false, error: 'invalid_host', message: 'host must be one host id from llama_hosts' };
    qs = host ? `?host=${encodeURIComponent(host)}` : '';
  }
  const url = `${COLLECTOR_SELF()}/api/v1/llama/${verb}${qs}`;
  let resp;
  try {
    resp = await fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    return { success: false, error: `GET /api/v1/llama/${verb} failed: ${(err && err.message) || 'no answer'}` };
  }
  const body = await resp.json().catch(() => null);
  // A host that never pushed: the hw route says 404 no_telemetry for one host id (the same for another org's id, so
  // nothing leaks). That is the honest empty state the unfiltered read answers as 200 { hosts: [] }, not a failure.
  if (verb === 'hw' && resp.status === 404 && body && body.error === 'no_telemetry') {
    return { success: true, hosts: [], pushed: false, message: body.message };
  }
  if (!resp.ok) {
    return {
      success: false,
      status: resp.status,
      error: (body && (body.error || body.message)) || `HTTP ${resp.status}`,
      ...(body && body.message ? { message: body.message } : {}),
    };
  }
  if (!body || typeof body !== 'object' || !valid(body)) {
    return { success: false, error: `GET /api/v1/llama/${verb} returned no ${expect}` };
  }
  return { success: true, ...body };
}

const HOST_PARAM = {
  host: { type: 'string', description: 'Only this host: an id from llama_hosts. Omit for every host in the org.' },
};

const QLLAMA_READ_TOOLS = {
  llama_hosts: {
    name: 'llama_hosts',
    description: "List this org's local model servers (Ollama, LM Studio, vLLM hosts stored in the vault): id, name, engine, origin and default model. Does not contact the hosts; use llama_status to measure them. Read-only.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => readRoute('hosts', {}, ctx, 'llama_hosts'),
  },

  llama_status: {
    name: 'llama_status',
    description: "Measure the org's local model servers now: for each host whether it answered, its Ollama version, the models loaded in memory (VRAM, context, keep-alive left) and the models installed. An unreachable host, a host refused by the egress rules and a host not probed (LM Studio and vLLM are listed but not measured yet) are each reported as such, never as a host with no models. Read-only.",
    input_schema: { type: 'object', properties: { ...HOST_PARAM }, required: [] },
    execute: async (input, ctx) => readRoute('status', input, ctx, 'llama_status'),
  },

  llama_models: {
    name: 'llama_models',
    description: "List the models installed on the org's local model servers (Ollama /api/tags): name, size in bytes, parameter count, quantization, family and when it changed, per host. Read-only; pulling or deleting a model is not done here.",
    input_schema: { type: 'object', properties: { ...HOST_PARAM }, required: [] },
    execute: async (input, ctx) => readRoute('models', input, ctx, 'llama_models'),
  },

  llama_ps: {
    name: 'llama_ps',
    description: "List the models loaded in memory right now on the org's local model servers (Ollama /api/ps): name, parameters, quantization, context length, size and VRAM in bytes, and seconds of keep-alive left, per host. Read-only; loading or unloading a model is not done here.",
    input_schema: { type: 'object', properties: { ...HOST_PARAM }, required: [] },
    execute: async (input, ctx) => readRoute('ps', input, ctx, 'llama_ps'),
  },

  llama_hw: {
    name: 'llama_hw',
    description: "Hardware telemetry pushed by qllama from the org's local model machines (only hosts running `qllama --push` with a push token): package, GPU and CPU watts, GPU busy fraction, hottest temperature, fan rpm, memory pressure and swap, decode tokens per second, busy slots, loaded models, on battery, throttled; the latest snapshot with its age in seconds (fresh = under 30 s) and one point per minute for the last 24 h. A host that has never pushed is not listed (that is not the same as idle). Read-only.",
    input_schema: { type: 'object', properties: { ...HOST_PARAM }, required: [] },
    execute: async (input, ctx) => readRoute('hw', input, ctx, 'llama_hw'),
  },

  llama_watch: {
    name: 'llama_watch',
    description: "How hot did my local AI machine run and how much power did it use over the last hour (or the last N minutes, up to 24 h), and is memory pressure rising? From the hardware readings qllama pushed once a minute (only hosts running `qllama --push` with a push token): for package power, GPU power and CPU power in watts, hottest temperature in C, memory pressure %, swap used, GPU busy % and decode tokens per second (only if any were reported) it gives the lowest, average, highest and latest value and whether it is rising, falling or steady (first third of the window against the last third, 10% band; unknown under 3 readings), plus how many minutes had a reading, the first and last minute and minutes on battery. pushed:false with no hosts means no host pushed in that window: say that, never invent a reading. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        ...HOST_PARAM,
        minutes: { type: 'integer', description: 'How far back to look, in minutes (default 60, at most 1440 = 24 h).' },
      },
      required: [],
    },
    execute: async (input, ctx) => readRoute('watch', input, ctx, 'llama_watch', { params: ['host', 'minutes'] }),
  },

  llama_why: {
    name: 'llama_why',
    description: "Explain why a local model server is slow or struggling, from measured numbers only (no guessing): one status probe of the host plus the hardware telemetry qllama pushed (latest and the last hour). Returns a verdict (healthy, constrained, degraded or unknown), findings each with a severity (bad, warn, info), the numbers that triggered it and advice (memory squeeze, on battery under load, thermal throttling, all slots busy, model reloads, model too large, long answers, prompts cut to the context window, a second Ollama server), and a list of what could not be checked and why. It also reads the flight recorder's calls to that host in the last hour (queueing, answer length, first-token time, errors); with no calls those checks come back as not checked. Use it when someone says their local AI box, local model machine or Ollama server feels slow, sluggish or laggy, or asks what is holding it back or where the bottleneck is. Omit host for the org's first host. Read-only.",
    input_schema: { type: 'object', properties: { ...HOST_PARAM }, required: [] },
    execute: async (input, ctx) => readRoute('why', input, ctx, 'llama_why', { valid: (b) => typeof b.verdict === 'string' && Array.isArray(b.findings), expect: 'verdict' }),
  },

  llama_history: {
    name: 'llama_history',
    description: "List the org's recorded local inference calls (Ollama, LM Studio, vLLM; cloud calls are never recorded), newest first: when, agent, kind (chat or embed), host, model, prompt, cached and output tokens, time to first token, decode tokens per second, latency, queue wait, outcome and error code. Filter by agent, model, host (an id from llama_hosts), kind and since (relative like 1h, 24h, 7d, or an ISO time); limit defaults to 50, at most 500. An empty list means no calls were recorded in that window, nothing more. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Only calls made by this agent id.' },
        model: { type: 'string', description: 'Only calls to this model name, e.g. qwen2.5:7b.' },
        host: { type: 'string', description: 'Only calls to this host: an id from llama_hosts.' },
        kind: { type: 'string', enum: ['chat', 'embed'], description: 'Only chat or only embedding calls.' },
        since: { type: 'string', description: 'Only calls since this time: relative (30m, 1h, 24h, 7d) or ISO. Omit for every recorded call.' },
        limit: { type: 'integer', description: 'How many calls, newest first (default 50, at most 500).' },
      },
      required: [],
    },
    execute: async (input, ctx) => readRoute('history', input, ctx, 'llama_history', {
      params: ['agent', 'model', 'host', 'kind', 'since', 'limit'], valid: (b) => Array.isArray(b.calls), expect: 'call list' }),
  },

  llama_top: {
    name: 'llama_top',
    description: "Summarise the org's recorded local inference calls since a time (default the last 24 h), one row per model, agent or host: calls, ok, errors by outcome, prompt, cached and output tokens, p50 and p95 latency in ms and mean decode tokens per second, busiest first, plus a total. No rows means no calls were recorded in that window. Use it for: which local AI model gets used the most, how busy the local models were this week, how fast they answered, which agent uses them. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Window start: relative (1h, 24h, 7d) or ISO. Default 24h.' },
        by: { type: 'string', enum: ['model', 'agent', 'host'], description: 'Group by model (default), agent or host.' },
      },
      required: [],
    },
    execute: async (input, ctx) => readRoute('top', input, ctx, 'llama_top', {
      params: ['since', 'by'], valid: (b) => Array.isArray(b.rows), expect: 'summary rows' }),
  },

  llama_queue: {
    name: 'llama_queue',
    description: "Is the org's local AI box busy right now, and is anything waiting for it? The live admission queues of the org's local Ollama hosts, per host pool (chat or embed): slots, slots in use, how many requests are waiting in each lane (interactive for people chatting, agent for agent work, background for jobs like embedding backfill), how long the oldest one has waited in ms, and how many were granted, timed out waiting (timeouts) or refused because the queue was full (rejections), and how many background embeds were held back because people or agents were using the same host for chat (deferrals; background work yields to chat, and waits at most half its time before going anyway). The granted, timeouts, rejections and deferrals counts are since the collector started, not a time window. No hosts means no local model call has gone through admission since the collector started (nothing busy, nothing waiting), never a host that is down. Filter by host (an id from llama_hosts). Read-only.",
    input_schema: { type: 'object', properties: { ...HOST_PARAM }, required: [] },
    execute: async (input, ctx) => readRoute('queue', input, ctx, 'llama_queue'),
  },

  llama_benches: {
    name: 'llama_benches',
    description: "List the org's kept local model benches (each one a fixed workload run with `quox llama bench` after a person approved it), newest first: when, host, model, workload (generate or embed), the median decode and prefill tokens per second, time to first token, load time (or texts per second for embed), how many of the 3 runs worked, and the host's pushed watts, temperature and memory pressure at start and end when it pushes telemetry. Filter by host (an id from llama_hosts), model and limit (default 20, at most 200). An empty list means no bench was run, nothing more. Read-only: running a bench is llama_bench.",
    input_schema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Only benches on this host: an id from llama_hosts.' },
        model: { type: 'string', description: 'Only benches of this model name, e.g. qwen3:8b.' },
        limit: { type: 'integer', description: 'How many benches, newest first (default 20, at most 200).' },
      },
      required: [],
    },
    execute: async (input, ctx) => readRoute('benches', input, ctx, 'llama_benches', {
      params: ['host', 'model', 'limit'], valid: (b) => Array.isArray(b.benches), expect: 'bench list' }),
  },
};

module.exports = { QLLAMA_READ_TOOLS, hideAddresses };
