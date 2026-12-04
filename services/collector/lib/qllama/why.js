'use strict';
/**
 * QLLAMA P5: "why is my local model slow?", answered from measured numbers only.
 *
 * explainHost({ status, telemetryLatest, telemetryHistory, callSummary, settings, now })
 *   -> { verdict, findings: [{ id, severity, title, evidence, confidence, advice }], unknowns: [string] }
 *
 * Deterministic: no model is asked anything. Each rule is a small pure function over the normalised
 * facts and returns { findings, unknowns }. A rule that lacks the numbers it needs says so in unknowns
 * and never guesses a finding. Every finding carries the numbers that triggered it.
 *
 * Inputs (all optional):
 *   status           one host row from lib/qllama/status.js status() (or the whole report, first host used):
 *                    { reachable, loaded: [{ name, ctx, size, size_vram }], other_servers? }
 *   telemetryLatest  telemetry store latest(): { received_at (ms), client_ts, summary, snapshot }
 *   telemetryHistory telemetry store history(): [{ minute (ms), ...HISTORY_FIELDS }]
 *   callSummary      the P3 recorder's summary of inference_calls over a window (shape CALL_SUMMARY_SHAPE below)
 *   settings         { num_parallel?, num_ctx? }
 *   now              ms epoch (defaults to Date.now())
 *
 * CALL_SUMMARY_SHAPE (what the recorder side supplies; every field optional except calls):
 *   {
 *     window_minutes: number,
 *     calls: number,                       // calls in the window
 *     output_tokens_p50: number,
 *     decode_tps_p50: number,
 *     queue_wait_ms_p50: number, queue_wait_ms_p95: number,
 *     latency_ms_p50: number, latency_ms_p95: number,
 *     error_codes: { [error_code]: count },
 *     models: [{ model, calls, ttft_ms_p50, ttft_ms_max, prompt_tokens_max, ctx, error_codes }]
 *   }
 */

let summarizeSnapshot = null;
try { ({ summarizeSnapshot } = require('./telemetry.js')); } catch { summarizeSnapshot = null; }

// Thresholds (named so the tests and the docs cite the same numbers).
const STALE_AFTER_MS = 2 * 60 * 1000;
const WINDOW_MS = 60 * 60 * 1000;
const PRESSURE_HIGH_PCT = 80;
const SWAP_IN_USE_BYTES = 2 * 1024 ** 3;
const DECODE_DROP_RATIO = 0.75; // "slower" = under 75% of the 1 h median
const MIN_BASELINE_POINTS = 3;
const BATTERY_GPU_ACTIVE = 0.5;
const BATTERY_LOW_PCT = 30;
const THERMAL_MAX_C = 95;
const SLOTS_BUSY_SHARE = 0.6;
const MIN_SLOT_POINTS = 5;
const RELOAD_FLIPS_MIN = 4;
const TTFT_SPIKE_FACTOR = 5;
const TTFT_SPIKE_MIN_MS = 3000;
const TTFT_MIN_CALLS = 3;
const MODEL_RAM_SHARE = 0.6;
const LONG_OUTPUT_TOKENS = 500;
const LOW_DECODE_TPS = 20;
const CTX_NEAR_RATIO = 0.95;
const TRUNCATION_RE = /truncat/i;

const GB = 1024 ** 3;
const SEVERITY_RANK = { bad: 0, warn: 1, info: 2 };

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const gb = (bytes) => Math.round((bytes / GB) * 10) / 10;
const r1 = (v) => Math.round(v * 10) / 10;
const none = () => ({ findings: [], unknowns: [] });

function median(values) {
  const v = values.filter((x) => num(x) !== null).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** Drop null/undefined values so evidence holds only numbers that were actually measured. */
function evidence(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

function finding(id, severity, title, ev, confidence, advice) {
  return { id, severity, title, evidence: evidence(ev), confidence, advice };
}

/* ------------------------------------------------------------------ facts */

function gatherFacts({ status, telemetryLatest, telemetryHistory, callSummary, settings, now } = {}) {
  const t = num(now) !== null ? now : Date.now();
  const st = isObj(status) && Array.isArray(status.hosts) ? (isObj(status.hosts[0]) ? status.hosts[0] : null) : (isObj(status) ? status : null);

  const latest = isObj(telemetryLatest) ? telemetryLatest : null;
  const snapshot = latest && isObj(latest.snapshot) ? latest.snapshot : null;
  let summary = latest && isObj(latest.summary) ? latest.summary : null;
  if (!summary && snapshot && summarizeSnapshot) summary = summarizeSnapshot(snapshot);
  let receivedAt = latest ? num(latest.received_at) : null;
  if (latest && receivedAt === null) {
    const p = Date.parse((latest.client_ts) || (snapshot && snapshot.ts) || '');
    if (Number.isFinite(p)) receivedAt = p;
  }
  const ageMs = receivedAt !== null ? Math.max(0, t - receivedAt) : null;
  const fresh = Boolean(summary) && ageMs !== null && ageMs <= STALE_AFTER_MS;

  const history = (Array.isArray(telemetryHistory) ? telemetryHistory : [])
    .filter((p) => isObj(p) && num(p.minute) !== null && p.minute >= t - WINDOW_MS && p.minute <= t)
    .sort((a, b) => a.minute - b.minute);

  const calls = isObj(callSummary) && num(callSummary.calls) !== null && callSummary.calls > 0 ? callSummary : null;
  const cfg = isObj(settings) ? settings : {};

  const snapModels = snapshot && Array.isArray(snapshot.models) ? snapshot.models.filter(isObj) : [];
  let numParallel = num(cfg.num_parallel);
  if (numParallel === null) {
    const slotCounts = snapModels.map((m) => (Array.isArray(m.slots) ? m.slots.length : 0)).filter((n) => n > 0);
    if (slotCounts.length) numParallel = Math.max(...slotCounts);
  }

  let loaded = null;
  if (st && Array.isArray(st.loaded)) loaded = st.loaded.filter(isObj);
  else if (snapModels.length) loaded = snapModels;

  const hw = snapshot && isObj(snapshot.hw) ? snapshot.hw : {};
  const sys = snapshot && isObj(snapshot.system) ? snapshot.system : {};
  const mem = isObj(hw.memory) ? hw.memory : {};
  const bat = isObj(hw.battery) ? hw.battery : {};
  const host = snapshot && isObj(snapshot.host) ? snapshot.host : {};

  let otherServers = null;
  if (fresh && Array.isArray(host.other_servers)) otherServers = host.other_servers.length;
  if (st && Array.isArray(st.other_servers)) otherServers = Math.max(otherServers || 0, st.other_servers.length);

  return {
    now: t,
    status: st,
    hasLatest: Boolean(summary),
    ageMs,
    fresh,
    cur: fresh ? summary : null,
    history,
    calls,
    numParallel: numParallel !== null && numParallel > 0 ? numParallel : null,
    numCtx: num(cfg.num_ctx),
    loaded,
    ramTotal: num(mem.ram_total) !== null ? mem.ram_total : num(sys.ram_total),
    batteryPct: num(sys.battery_pct) !== null ? sys.battery_pct : num(bat.percent),
    otherServers,
  };
}

/* ------------------------------------------------------------------ rules */

function memorySqueeze(f) {
  const c = f.cur;
  if (!c) return none();
  const p = num(c.mem_pressure_pct); const swap = num(c.swap_used);
  if (p === null || swap === null || p < PRESSURE_HIGH_PCT || swap <= SWAP_IN_USE_BYTES) return none();
  const decodeNow = num(c.decode_tps);
  const baseline = f.history.map((h) => h.decode_tps).filter((x) => num(x) !== null);
  const med = baseline.length >= MIN_BASELINE_POINTS ? median(baseline) : null;
  const slowed = decodeNow !== null && med !== null && med > 0 && decodeNow < med * DECODE_DROP_RATIO;
  return {
    findings: [finding('memory_squeeze', slowed ? 'bad' : 'warn',
      slowed ? 'Memory squeeze is slowing generation' : 'Memory squeeze: the machine is short of memory and using swap',
      { pressure_pct: p, swap_used_gb: gb(swap), decode_tps_now: slowed ? decodeNow : null, decode_tps_1h_median: slowed ? r1(med) : null },
      slowed ? 'correlated' : 'measured',
      'Close other memory heavy apps or use a smaller model so the model stays in memory instead of swapping.')],
    unknowns: [],
  };
}

function batteryUnderLoad(f) {
  const c = f.cur;
  if (!c || c.on_battery !== 1) return none();
  const gpu = num(c.gpu_active); const busy = num(c.busy_slots);
  const loaded = (gpu !== null && gpu > BATTERY_GPU_ACTIVE) || (busy !== null && busy > 0);
  if (!loaded) return none();
  const low = f.batteryPct !== null && f.batteryPct < BATTERY_LOW_PCT;
  return {
    findings: [finding('battery_under_load', low ? 'bad' : 'warn',
      low ? 'Running on a low battery under load' : 'Running on battery under load',
      { on_battery: true, battery_pct: f.batteryPct, gpu_active: gpu, busy_slots: busy },
      'measured',
      'Plug the machine into power, since many laptops slow the chip down on battery.')],
    unknowns: [],
  };
}

function thermalThrottling(f) {
  const c = f.cur;
  if (!c) return none();
  const maxC = num(c.max_temp_c);
  const throttled = c.throttled === 1;
  if (!throttled && !(maxC !== null && maxC >= THERMAL_MAX_C)) return none();
  return {
    findings: [finding('thermal_throttling', 'bad', 'The chip is too hot and is slowing itself down',
      { throttled, max_temp_c: maxC }, 'measured',
      'Give the machine more airflow and check the fans are clear, as heat is cutting its speed.')],
    unknowns: [],
  };
}

function slotsSaturated(f) {
  const pts = f.history.filter((h) => num(h.busy_slots) !== null);
  if (pts.length < MIN_SLOT_POINTS) return none();
  if (f.numParallel === null) {
    return { findings: [], unknowns: ['The number of parallel slots is not known, so slot saturation was not checked.'] };
  }
  const busyPoints = pts.filter((h) => h.busy_slots >= f.numParallel).length;
  const share = busyPoints / pts.length;
  if (share <= SLOTS_BUSY_SHARE) return none();
  const cs = f.calls || {};
  return {
    findings: [finding('slots_saturated', 'warn', 'All slots busy, requests queue',
      {
        num_parallel: f.numParallel, points: pts.length, busy_points: busyPoints, busy_share_pct: Math.round(share * 100),
        queue_wait_ms_p50: num(cs.queue_wait_ms_p50), queue_wait_ms_p95: num(cs.queue_wait_ms_p95), latency_ms_p95: num(cs.latency_ms_p95),
      },
      'measured',
      'Spread requests out over time or allow more parallel slots if memory has room for them.')],
    unknowns: [],
  };
}

function modelReloadChurn(f) {
  let changes = 0; let prev = null;
  for (const h of f.history) {
    const n = num(h.loaded_models);
    if (n === null) continue;
    if (prev !== null && n !== prev) changes += 1;
    prev = n;
  }
  const flips = changes >= RELOAD_FLIPS_MIN;

  let spike = null;
  const models = f.calls && Array.isArray(f.calls.models) ? f.calls.models.filter(isObj) : [];
  for (const m of models) {
    const p50 = num(m.ttft_ms_p50); const max = num(m.ttft_ms_max); const n = num(m.calls);
    if (p50 === null || max === null || p50 <= 0) continue;
    if (n !== null && n < TTFT_MIN_CALLS) continue;
    if (max >= TTFT_SPIKE_MIN_MS && max >= p50 * TTFT_SPIKE_FACTOR && (!spike || max / p50 > spike.ratio)) {
      spike = { model: typeof m.model === 'string' ? m.model.slice(0, 120) : null, p50, max, ratio: max / p50 };
    }
  }
  if (!flips && !spike) return none();
  return {
    findings: [finding('model_reload_churn', 'warn', 'Models being reloaded',
      {
        loaded_count_changes: flips ? changes : null, history_points: flips ? f.history.length : null,
        model: spike ? spike.model : null, ttft_ms_p50: spike ? spike.p50 : null, ttft_ms_max: spike ? spike.max : null,
      },
      flips ? 'measured' : 'correlated',
      'Keep the model loaded longer or use fewer different models, since each reload costs seconds before the first word.')],
    unknowns: [],
  };
}

function modelTooLarge(f) {
  if (!f.loaded || !f.loaded.length || !f.cur) return none();
  if (f.ramTotal === null || f.ramTotal <= 0) {
    return { findings: [], unknowns: ['The total memory of the machine is not known, so model size against memory was not checked.'] };
  }
  const p = num(f.cur.mem_pressure_pct); const swap = num(f.cur.swap_used);
  const pressured = (p !== null && p >= PRESSURE_HIGH_PCT) || (swap !== null && swap > SWAP_IN_USE_BYTES);
  if (!pressured) return none();
  let worst = null;
  for (const m of f.loaded) {
    const v = num(m.size_vram);
    if (v === null) continue;
    const share = v / f.ramTotal;
    if (share > MODEL_RAM_SHARE && (!worst || share > worst.share)) worst = { name: m.name, v, share };
  }
  if (!worst) return none();
  return {
    findings: [finding('model_too_large', 'warn', 'The model is large for this machine',
      {
        model: typeof worst.name === 'string' ? worst.name.slice(0, 120) : null, size_vram_gb: gb(worst.v), ram_total_gb: gb(f.ramTotal),
        share_of_ram_pct: Math.round(worst.share * 100), pressure_pct: p, swap_used_gb: swap !== null ? gb(swap) : null,
      },
      'measured',
      'Try a smaller model or a smaller quantisation so it leaves memory for the rest of the machine.')],
    unknowns: [],
  };
}

function longOutputs(f) {
  if (!f.calls) return none();
  const out = num(f.calls.output_tokens_p50); const tps = num(f.calls.decode_tps_p50);
  if (out === null || tps === null || out <= LONG_OUTPUT_TOKENS || tps >= LOW_DECODE_TPS) return none();
  return {
    findings: [finding('long_outputs', 'info', 'Long answers, possibly thinking tokens',
      { output_tokens_p50: out, decode_tps_p50: tps }, 'guess',
      'If the model thinks out loud before answering, turning thinking off or asking for shorter answers will finish sooner.')],
    unknowns: [],
  };
}

function contextOverflow(f) {
  if (!f.calls) return none();
  const countTrunc = (codes) => (isObj(codes)
    ? Object.entries(codes).filter(([k]) => TRUNCATION_RE.test(k)).reduce((s, [, v]) => s + (num(v) || 0), 0) : 0);
  let trunc = countTrunc(f.calls.error_codes);
  let worst = null;
  const loadedCtx = (name) => {
    const m = (f.loaded || []).find((x) => x.name === name);
    return m ? num(m.ctx) : null;
  };
  for (const m of (Array.isArray(f.calls.models) ? f.calls.models.filter(isObj) : [])) {
    trunc += countTrunc(m.error_codes);
    const pmax = num(m.prompt_tokens_max);
    let ctx = num(m.ctx);
    if (ctx === null) ctx = loadedCtx(m.model);
    if (ctx === null) ctx = f.numCtx;
    if (pmax === null || ctx === null || ctx <= 0) continue;
    const ratio = pmax / ctx;
    if (ratio >= CTX_NEAR_RATIO && (!worst || ratio > worst.ratio)) {
      worst = { model: typeof m.model === 'string' ? m.model.slice(0, 120) : null, pmax, ctx, ratio };
    }
  }
  if (!worst && trunc === 0) return none();
  return {
    findings: [finding('context_overflow', 'warn', 'Prompts cut to the context window',
      {
        model: worst ? worst.model : null, prompt_tokens_max: worst ? worst.pmax : null, ctx: worst ? worst.ctx : null,
        truncation_errors: trunc > 0 ? trunc : null,
      },
      trunc > 0 ? 'measured' : 'correlated',
      'Send shorter prompts or raise the context size, since the start of long prompts is being dropped.')],
    unknowns: [],
  };
}

function twoServers(f) {
  if (!f.otherServers) return none();
  return {
    findings: [finding('two_servers', 'warn', 'More than one Ollama server is running',
      { other_servers: f.otherServers }, 'measured',
      'Stop the extra Ollama server so the two do not compete for the same memory and chip.')],
    unknowns: [],
  };
}

/** Unknowns about whole inputs (absent or stale), so nothing is invented from data that is not there. */
function coverage(f) {
  const u = [];
  if (!f.hasLatest) {
    u.push('No hardware telemetry has been pushed for this host, so memory, battery, heat and second server checks were skipped.');
  } else if (!f.fresh) {
    const age = f.ageMs === null ? 'of unknown age' : `${Math.round(f.ageMs / 60000)} minutes old`;
    u.push(`The newest hardware reading is ${age} (the limit is ${STALE_AFTER_MS / 60000}), so memory, battery, heat and second server checks were skipped.`);
  }
  if (!f.history.length) u.push('No telemetry history in the last hour, so slot saturation, model reloads and the decode speed baseline were not checked.');
  if (!f.calls) u.push('No per call records, so queueing delay, answer length, first token spikes and context limits were not checked.');
  if (!f.status) {
    if (!f.loaded) u.push('The host was not probed, so loaded model sizes were not checked.');
  } else if (f.status.reachable === false) {
    u.push('The host did not answer the status probe, so loaded model sizes were not checked.');
  }
  return u;
}

const rules = {
  memorySqueeze, batteryUnderLoad, thermalThrottling, slotsSaturated, modelReloadChurn,
  modelTooLarge, longOutputs, contextOverflow, twoServers,
};

function explainHost(input = {}) {
  const f = gatherFacts(input);
  const findings = []; const unknowns = coverage(f);
  for (const rule of Object.values(rules)) {
    const r = rule(f);
    findings.push(...r.findings);
    unknowns.push(...r.unknowns);
  }
  // Stable sort: severity first, then rule order.
  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  const usable = f.fresh || f.history.length > 0 || Boolean(f.calls) || Boolean(f.status && f.status.reachable);
  let verdict;
  if (!usable && !findings.length) verdict = 'unknown';
  else if (findings.some((x) => x.severity === 'bad')) verdict = 'degraded';
  else if (findings.some((x) => x.severity === 'warn')) verdict = 'constrained';
  else verdict = 'healthy';
  return { verdict, findings, unknowns };
}

module.exports = {
  explainHost, gatherFacts, rules,
  STALE_AFTER_MS, WINDOW_MS, PRESSURE_HIGH_PCT, SWAP_IN_USE_BYTES, DECODE_DROP_RATIO, MIN_BASELINE_POINTS,
  BATTERY_GPU_ACTIVE, BATTERY_LOW_PCT, THERMAL_MAX_C, SLOTS_BUSY_SHARE, MIN_SLOT_POINTS, RELOAD_FLIPS_MIN,
  TTFT_SPIKE_FACTOR, TTFT_SPIKE_MIN_MS, TTFT_MIN_CALLS, MODEL_RAM_SHARE, LONG_OUTPUT_TOKENS, LOW_DECODE_TPS,
  CTX_NEAR_RATIO,
};
