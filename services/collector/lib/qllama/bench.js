'use strict';
/**
 * QLLAMA P8: the bench lab's FIXED workload, so a number like "qwen3:14b decodes 24 tok/s on this Mac" is a receipt
 * anyone can reproduce, not an anecdote. Pure: no I/O here. lib/qllama/lifecycle.js runs it (action 'bench') through
 * its own host resolution, egress rules, 1 MB answer cap and time limits, after the fit and policy check and only
 * once a person approved the card (lib/qllamaLifecycleTools.js llama_bench).
 *
 * Workloads (WORKLOAD_VERSION 1; change the prompt, the texts or the options and the version goes up):
 *   generate  REPS (3) x POST /api/generate with BENCH_PROMPT, stream false, think false,
 *             options { temperature 0, seed 42, num_predict 256 }.
 *             Read from Ollama's own counters in each answer (nanoseconds):
 *               decode_tps  = eval_count / eval_duration
 *               prefill_tps = prompt_eval_count / prompt_eval_duration
 *               load_ms     = load_duration
 *               ttft_ms     = load_duration + prompt_eval_duration (the answer is not streamed, so first token time is
 *                             what Ollama spent before decoding started)
 *               wall_ms     = the collector's own clock around the call
 *             The first rep includes the model load when it was not loaded yet; that is what load_ms shows.
 *   embed     REPS (3) x POST /api/embed with the 32 EMBED_TEXTS; texts_per_s = 32 / wall seconds, and the answer must
 *             carry 32 vectors.
 * Summary: the MEDIAN of the reps that worked (reps_ok of reps_total). A rep without the counters is a failed rep with
 * its reason, never zeros.
 */

const WORKLOAD_VERSION = 1;
const WORKLOADS = ['generate', 'embed'];
const REPS = 3;
const NUM_PREDICT = 256;
const GENERATE_OPTIONS = Object.freeze({ temperature: 0, seed: 42, num_predict: NUM_PREDICT });

const BENCH_PROMPT = 'Write a Python function is_prime(n) that returns True when n is a prime number and False otherwise. '
  + 'Use trial division up to the square root of n, include a one line docstring, and add three example calls with their '
  + 'expected output as comments. Reply with only the code.';

const EMBED_TEXTS = Object.freeze([
  'The kettle clicked off just as the phone rang.',
  'Our quarterly report is due on Friday afternoon.',
  'A small boat drifted past the harbour wall.',
  'Please restart the build server after lunch.',
  'The cat slept on the warm laptop keyboard.',
  'Rain is forecast for most of the weekend.',
  'She paid the invoice with a company card.',
  'The new firmware fixes the battery drain bug.',
  'Fresh bread smells better than almost anything.',
  'The meeting moved to the larger room upstairs.',
  'Backups ran overnight and finished at four.',
  'He planted tomatoes along the south fence.',
  'The train to the coast leaves every hour.',
  'Customers asked for a dark mode in the app.',
  'Our office plants need watering twice a week.',
  'The database migration took eleven minutes.',
  'A red kite circled above the empty field.',
  'The contract renews automatically each spring.',
  'Turn left at the bakery, then cross the bridge.',
  'The disk is ninety percent full on the mail host.',
  'Children played football in the park until dusk.',
  'The printer on the second floor is out of toner.',
  'We switched the router to the backup line.',
  'Strong coffee helps on the early shift.',
  'The museum opens late on Thursday evenings.',
  'Two tickets were opened about slow logins.',
  'A bright moon rose over the quiet village.',
  'The supplier confirmed delivery for next Tuesday.',
  'Her bicycle has a flat rear tyre again.',
  'The firewall blocked a scan from an unknown address.',
  'Snow closed the mountain pass for two days.',
  'The team celebrated the release with pizza.',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round2 = (n) => (n === null ? null : Math.round(n * 100) / 100);
const nsToMs = (ns) => (ns === null ? null : Math.round(ns / 1e6));

/** -> { ok:true, workload } | { ok:false, message } (absent = generate) */
function validateWorkload(v) {
  if (v === undefined || v === null || v === '') return { ok: true, workload: 'generate' };
  const w = String(v).trim().toLowerCase();
  if (!WORKLOADS.includes(w)) return { ok: false, message: `workload must be one of ${WORKLOADS.join(', ')}.` };
  return { ok: true, workload: w };
}

function generateRequest(model) {
  return { model, prompt: BENCH_PROMPT, stream: false, think: false, options: { ...GENERATE_OPTIONS } };
}

function embedRequest(model) {
  return { model, input: EMBED_TEXTS };
}

/** One /api/generate answer -> a rep. wallMs is the collector's clock around the call. */
function parseGenerateRep(data, wallMs) {
  const d = isObj(data) ? data : {};
  const evalCount = num(d.eval_count);
  const evalNs = num(d.eval_duration);
  const promptCount = num(d.prompt_eval_count);
  const promptNs = num(d.prompt_eval_duration);
  const loadNs = num(d.load_duration);
  const rep = {
    ok: false,
    prompt_tokens: promptCount,
    output_tokens: evalCount,
    decode_tps: evalCount !== null && evalNs ? round2(evalCount / (evalNs / 1e9)) : null,
    prefill_tps: promptCount !== null && promptNs ? round2(promptCount / (promptNs / 1e9)) : null,
    load_ms: nsToMs(loadNs),
    ttft_ms: promptNs !== null ? nsToMs((loadNs || 0) + promptNs) : null,
    wall_ms: num(wallMs) === null ? null : Math.round(wallMs),
  };
  if (rep.decode_tps === null) {
    rep.error = typeof d.error === 'string' ? `ollama: ${d.error.slice(0, 200)}` : 'the answer has no eval_count / eval_duration';
    return rep;
  }
  rep.ok = true;
  return rep;
}

/** One /api/embed answer -> a rep. */
function parseEmbedRep(data, wallMs) {
  const d = isObj(data) ? data : {};
  const vecs = Array.isArray(d.embeddings) ? d.embeddings : null;
  const wall = num(wallMs) === null ? null : Math.round(wallMs);
  const rep = {
    ok: false,
    texts: vecs ? vecs.length : null,
    dims: vecs && Array.isArray(vecs[0]) ? vecs[0].length : null,
    prompt_tokens: num(d.prompt_eval_count),
    texts_per_s: null,
    load_ms: nsToMs(num(d.load_duration)),
    wall_ms: wall,
  };
  if (!vecs || vecs.length !== EMBED_TEXTS.length) {
    rep.error = typeof d.error === 'string' ? `ollama: ${d.error.slice(0, 200)}` : `expected ${EMBED_TEXTS.length} vectors, got ${vecs ? vecs.length : 'none'}`;
    return rep;
  }
  rep.texts_per_s = wall ? round2(EMBED_TEXTS.length / (wall / 1000)) : null;
  rep.ok = rep.texts_per_s !== null;
  if (!rep.ok) rep.error = 'no wall time measured';
  return rep;
}

function median(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : round2((v[mid - 1] + v[mid]) / 2);
}

/** The medians over the reps that worked. */
function summarize(workload, reps) {
  const all = Array.isArray(reps) ? reps : [];
  const ok = all.filter((r) => r && r.ok);
  const m = (k) => median(ok.map((r) => r[k]));
  const base = { workload, workload_version: WORKLOAD_VERSION, reps_total: all.length, reps_ok: ok.length };
  if (workload === 'embed') {
    return { ...base, texts: EMBED_TEXTS.length, texts_per_s: m('texts_per_s'), wall_ms: m('wall_ms'), load_ms: m('load_ms'), dims: m('dims') };
  }
  return { ...base, num_predict: NUM_PREDICT, decode_tps: m('decode_tps'), prefill_tps: m('prefill_tps'), ttft_ms: m('ttft_ms'),
    load_ms: m('load_ms'), wall_ms: m('wall_ms'), output_tokens: m('output_tokens'), prompt_tokens: m('prompt_tokens') };
}

const TELEMETRY_FIELDS = ['package_w', 'gpu_w', 'cpu_w', 'max_temp_c', 'fans_rpm', 'mem_pressure_pct', 'swap_used', 'on_battery', 'throttled', 'loaded_models'];

/** lib/qllama/telemetry.js latest() -> the few numbers a bench receipt keeps (watts, temperature, memory), or null. */
function telemetryBrief(latest) {
  if (!isObj(latest)) return null;
  let s = isObj(latest.summary) ? latest.summary : null;
  if (!s && isObj(latest.snapshot)) {
    try { s = require('./telemetry.js').summarizeSnapshot(latest.snapshot); } catch { s = null; }
  }
  if (!s) return null;
  const out = { received_at: num(latest.received_at) === null ? null : new Date(latest.received_at).toISOString() };
  for (const k of TELEMETRY_FIELDS) out[k] = s[k] === undefined ? null : s[k];
  return out;
}

/**
 * Run the workload. request(method, path, body) is the lifecycle's capped, redirect-refusing call to THIS host
 * (-> { ok, data, error, tooLarge }); onRep(rep, index) is called after each rep (the flight recorder).
 * -> { reps, summary, started_at, finished_at }  (ms)
 */
async function runWorkload({ request, model, workload, now = Date.now, onRep = null }) {
  const reps = [];
  const startedAt = now();
  for (let i = 0; i < REPS; i++) {
    const t0 = now();
    const r = workload === 'embed'
      ? await request('POST', '/api/embed', embedRequest(model))
      : await request('POST', '/api/generate', generateRequest(model));
    const wall = now() - t0;
    let rep;
    if (!r || !r.ok) {
      rep = workload === 'embed' ? parseEmbedRep(null, wall) : parseGenerateRep(null, wall);
      rep.error = (r && r.error) || 'no answer';
      if (r && r.timedOut) rep.timed_out = true;
    } else if (r.tooLarge) {
      rep = workload === 'embed' ? parseEmbedRep(null, wall) : parseGenerateRep(null, wall);
      rep.error = 'the answer was larger than 1 MB and was not read';
    } else {
      rep = workload === 'embed' ? parseEmbedRep(r.data, wall) : parseGenerateRep(r.data, wall);
    }
    rep.rep = i + 1;
    reps.push(rep);
    if (typeof onRep === 'function') { try { onRep(rep, i); } catch { /* the recorder never breaks a bench */ } }
  }
  return { reps, summary: summarize(workload, reps), started_at: startedAt, finished_at: now() };
}

module.exports = {
  WORKLOAD_VERSION, WORKLOADS, REPS, NUM_PREDICT, GENERATE_OPTIONS, BENCH_PROMPT, EMBED_TEXTS,
  validateWorkload, generateRequest, embedRequest, parseGenerateRep, parseEmbedRep, median, summarize, telemetryBrief, runWorkload,
};
