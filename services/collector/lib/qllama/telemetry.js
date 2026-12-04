'use strict';
/**
 * QLLAMA P4: hardware telemetry pushed by qllama (`qllama --push URL --headless` on the host), schema
 * qllama.telemetry/v0: schema, qllama, ts, host{...}, hw (the qmon/v0 sample), system, models[], spool, window.
 *
 * Kept per org + host:
 *   - the LATEST snapshot (raw JSON, for the hw read and later phases) and its summary;
 *   - a downsampled history: ONE point per minute per host (the last push inside that minute wins), with the
 *     numbers in HISTORY_FIELDS, kept HISTORY_KEEP_MS (24 h). Reads never return older points even before the
 *     pruner runs.
 * Pruning runs from createRetentionScheduler (at most hourly, failures counted apart from empty runs, backoff on
 * failure), never in the request path.
 *
 * Tables are created here (CREATE IF NOT EXISTS, the gpuNodesStore pattern), org_id first.
 */

const SCHEMA = 'qllama.telemetry/v0';
const HISTORY_KEEP_MS = 24 * 60 * 60 * 1000;
const LATEST_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const HISTORY_FIELDS = ['package_w', 'gpu_w', 'cpu_w', 'gpu_active', 'max_temp_c', 'fans_rpm', 'mem_pressure_pct', 'swap_used',
  'decode_tps', 'busy_slots', 'loaded_models', 'on_battery', 'throttled'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const first = (...vals) => { for (const v of vals) { const n = num(v); if (n !== null) return n; } return null; };
const flag = (...vals) => { for (const v of vals) if (typeof v === 'boolean') return v ? 1 : 0; return null; };

function ensureTelemetrySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS llama_hw_latest (
      org_id        TEXT NOT NULL,
      host_id       TEXT NOT NULL,
      received_at   INTEGER NOT NULL,
      client_ts     TEXT,
      summary_json  TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      PRIMARY KEY (org_id, host_id)
    );
    CREATE TABLE IF NOT EXISTS llama_hw_history (
      org_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      minute INTEGER NOT NULL,
      ${HISTORY_FIELDS.map((f) => `${f} REAL`).join(',\n      ')},
      PRIMARY KEY (org_id, host_id, minute)
    );
    CREATE INDEX IF NOT EXISTS idx_llama_hw_history_minute ON llama_hw_history (minute);
  `);
}

/** { ok:true } or { ok:false, error } for a pushed body. */
function validateSnapshot(body) {
  if (!isObj(body)) return { ok: false, error: 'body must be a JSON object with schema qllama.telemetry/v0' };
  if (body.schema !== SCHEMA) return { ok: false, error: `schema must be ${SCHEMA}` };
  for (const k of ['hw', 'host', 'system', 'spool', 'window']) {
    if (body[k] !== undefined && body[k] !== null && !isObj(body[k])) return { ok: false, error: `${k} must be an object` };
  }
  if (body.models !== undefined && body.models !== null && !Array.isArray(body.models)) return { ok: false, error: 'models must be an array' };
  return { ok: true };
}

/** The history numbers from one snapshot. A value that is not a finite number is null, never 0. */
function summarizeSnapshot(s) {
  const hw = isObj(s.hw) ? s.hw : {};
  const sys = isObj(s.system) ? s.system : {};
  const power = isObj(hw.power) ? hw.power : {};
  const sysPower = isObj(sys.power_w) ? sys.power_w : {};
  const temps = isObj(hw.temps) && isObj(hw.temps.summary) ? hw.temps.summary : {};
  const mem = isObj(hw.memory) ? hw.memory : {};
  const thermal = isObj(hw.thermal) ? hw.thermal : {};
  const battery = isObj(hw.battery) ? hw.battery : {};
  const cpu = isObj(hw.cpu) ? hw.cpu : {};
  const gpuph = isObj(cpu['GPU:GPUPH']) ? cpu['GPU:GPUPH'] : {};
  const fans = Array.isArray(hw.fans) ? hw.fans.map((f) => num(f && f.rpm)).filter((n) => n !== null) : [];
  const models = Array.isArray(s.models) ? s.models : [];
  const spool = isObj(s.spool) ? s.spool : {};

  let busy = 0; let tps = 0; let tpsSeen = false;
  for (const m of models) {
    for (const sl of (m && Array.isArray(m.slots) ? m.slots : [])) {
      if (!sl || sl.busy !== true) continue;
      busy += 1;
      const t = num(sl.tok_s);
      if (t !== null) { tps += t; tpsSeen = true; }
    }
  }
  const win5 = isObj(s.window) && isObj(s.window['5m']) ? s.window['5m'] : {};
  let onBattery = flag(sys.on_battery);
  if (typeof battery.on_ac === 'boolean') onBattery = battery.on_ac ? 0 : 1;

  return {
    package_w: first(power.package_w, sysPower.all),
    gpu_w: first(power.gpu_w, sysPower.gpu),
    cpu_w: first(power.cpu_w, sysPower.cpu),
    gpu_active: first(gpuph.active, sys.gpu_active),
    max_temp_c: first(temps.max_c),
    fans_rpm: fans.length ? Math.max(...fans) : null,
    mem_pressure_pct: first(mem.pressure_pct, sys.pressure_pct),
    swap_used: first(mem.swap_used, sys.swap_used),
    decode_tps: tpsSeen ? Math.round(tps * 100) / 100 : first(win5.gen_tps),
    busy_slots: first(spool.busy_slots, busy),
    loaded_models: models.length,
    on_battery: onBattery,
    throttled: flag(thermal.throttled),
  };
}

function requireOrg(orgId) {
  if (!orgId || typeof orgId !== 'string') throw new Error('org_id_required');
}

function createTelemetryStore({ db, now = Date.now } = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('createTelemetryStore needs a db');
  ensureTelemetrySchema(db);

  const upsertLatest = db.prepare(`INSERT INTO llama_hw_latest (org_id, host_id, received_at, client_ts, summary_json, snapshot_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(org_id, host_id) DO UPDATE SET received_at = excluded.received_at, client_ts = excluded.client_ts,
      summary_json = excluded.summary_json, snapshot_json = excluded.snapshot_json`);
  const upsertHistory = db.prepare(`INSERT OR REPLACE INTO llama_hw_history (org_id, host_id, minute, ${HISTORY_FIELDS.join(', ')})
    VALUES (?, ?, ?, ${HISTORY_FIELDS.map(() => '?').join(', ')})`);

  function ingest(orgId, hostId, snapshot) {
    requireOrg(orgId);
    if (!hostId) throw new Error('host_id_required');
    const t = now();
    const summary = summarizeSnapshot(snapshot);
    const minute = Math.floor(t / MINUTE_MS) * MINUTE_MS;
    db.transaction(() => {
      upsertLatest.run(orgId, hostId, t, typeof snapshot.ts === 'string' ? snapshot.ts.slice(0, 40) : null, JSON.stringify(summary), JSON.stringify(snapshot));
      upsertHistory.run(orgId, hostId, minute, ...HISTORY_FIELDS.map((f) => summary[f]));
    })();
    return { received_at: t, minute, summary };
  }

  function latest(orgId, hostId) {
    requireOrg(orgId);
    const r = db.prepare('SELECT * FROM llama_hw_latest WHERE org_id = ? AND host_id = ?').get(orgId, String(hostId || ''));
    if (!r) return null;
    let snapshot = null;
    try { snapshot = JSON.parse(r.snapshot_json); } catch { snapshot = null; }
    return { host_id: r.host_id, received_at: r.received_at, client_ts: r.client_ts, summary: JSON.parse(r.summary_json), snapshot };
  }

  function history(orgId, hostId) {
    requireOrg(orgId);
    return db.prepare(`SELECT minute, ${HISTORY_FIELDS.join(', ')} FROM llama_hw_history
      WHERE org_id = ? AND host_id = ? AND minute >= ? ORDER BY minute`).all(orgId, String(hostId || ''), now() - HISTORY_KEEP_MS);
  }

  function hostsWithData(orgId) {
    requireOrg(orgId);
    return db.prepare('SELECT host_id FROM llama_hw_latest WHERE org_id = ? ORDER BY host_id').all(orgId).map((r) => r.host_id);
  }

  /** Retention: history older than 24 h, latest snapshots not refreshed for 7 days. */
  function prune() {
    const t = now();
    const h = db.prepare('DELETE FROM llama_hw_history WHERE minute < ?').run(t - HISTORY_KEEP_MS);
    const l = db.prepare('DELETE FROM llama_hw_latest WHERE received_at < ?').run(t - LATEST_KEEP_MS);
    return { history_deleted: h.changes, latest_deleted: l.changes };
  }

  return { ingest, latest, history, hostsWithData, prune };
}

// QLLAMA P7: background embeds yield to a host under pressure. Only a FRESH push counts (same 30 s
// window as lib/qllama/pushRoutes.js FRESH_MS); stale or missing telemetry never defers.
const HOST_HEALTH_FRESH_MS = 30 * 1000;
const DEFER_MEM_PRESSURE_PCT = 80;
const DEFER_SWAP_RATIO = 0.9;
const DEFER_BATTERY_PCT = 30;

/**
 * -> hostHealth(orgId, hostId) -> { defer: bool, reason }. Reads only store.latest(orgId, hostId), so
 * another org's telemetry is never consulted. Never throws.
 */
function createHostHealth(store, { now = Date.now, freshMs = HOST_HEALTH_FRESH_MS } = {}) {
  return function hostHealth(orgId, hostId) {
    if (!orgId || !hostId || !store || typeof store.latest !== 'function') return { defer: false, reason: 'no_host' };
    let l;
    try { l = store.latest(orgId, hostId); } catch { return { defer: false, reason: 'telemetry_unavailable' }; }
    if (!l) return { defer: false, reason: 'no_telemetry' };
    if (num(l.received_at) === null || now() - l.received_at > freshMs) return { defer: false, reason: 'stale_telemetry' };
    const s = isObj(l.snapshot) ? l.snapshot : {};
    const hw = isObj(s.hw) ? s.hw : {};
    const sys = isObj(s.system) ? s.system : {};
    const mem = isObj(hw.memory) ? hw.memory : {};
    const bat = isObj(hw.battery) ? hw.battery : {};
    const pressure = first(mem.pressure_pct, sys.pressure_pct);
    if (pressure !== null && pressure >= DEFER_MEM_PRESSURE_PCT) return { defer: true, reason: 'memory_pressure' };
    const swapUsed = first(mem.swap_used, sys.swap_used);
    const swapTotal = first(mem.swap_total, sys.swap_total);
    if (swapUsed !== null && swapTotal !== null && swapTotal > 0 && swapUsed >= DEFER_SWAP_RATIO * swapTotal) return { defer: true, reason: 'swap' };
    let onBattery = null;
    if (typeof bat.on_ac === 'boolean') onBattery = !bat.on_ac;
    else if (typeof sys.on_battery === 'boolean') onBattery = sys.on_battery;
    const pct = first(bat.percent, sys.battery_pct);
    if (onBattery === true && pct !== null && pct < DEFER_BATTERY_PCT) return { defer: true, reason: 'battery' };
    return { defer: false, reason: 'ok' };
  };
}

/**
 * Hourly pruning with the triad: failures counted apart from empty runs, backoff (doubling, capped) after a
 * failure, and retirement (pruned rows are gone, never re-attempted). Never faster than hourly.
 */
function createRetentionScheduler({
  store, intervalMs = HOUR_MS, maxIntervalMs = 6 * HOUR_MS, log = console,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  if (!store || typeof store.prune !== 'function') throw new TypeError('createRetentionScheduler needs a store with prune()');
  if (!(intervalMs >= HOUR_MS)) throw new RangeError('qllama retention runs at most once an hour');
  const st = { runs: 0, pruned_runs: 0, empty_runs: 0, failures: 0, consecutive_failures: 0, rows_deleted: 0, last_error: null, last_run_at: null, next_interval_ms: intervalMs };
  let timer = null; let stopped = true;

  async function tick() {
    st.runs += 1;
    st.last_run_at = Date.now();
    try {
      const r = await store.prune();
      const n = (Number(r && r.history_deleted) || 0) + (Number(r && r.latest_deleted) || 0);
      if (n > 0) { st.pruned_runs += 1; st.rows_deleted += n; } else st.empty_runs += 1;
      st.consecutive_failures = 0;
      st.next_interval_ms = intervalMs;
    } catch (e) {
      st.failures += 1;
      st.consecutive_failures += 1;
      st.last_error = (e && e.message) || String(e);
      st.next_interval_ms = Math.min(maxIntervalMs, intervalMs * (2 ** st.consecutive_failures));
      try { log.warn(`[QLLAMA] telemetry retention prune FAILED (${st.consecutive_failures} in a row, next try in ${Math.round(st.next_interval_ms / 60000)} min): ${st.last_error}`); } catch { /* logging only */ }
    }
    return { ...st };
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeoutImpl(async () => { await tick(); schedule(); }, st.next_interval_ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    tick,
    start() { if (!stopped) return; stopped = false; schedule(); },
    stop() { stopped = true; if (timer) clearTimeoutImpl(timer); timer = null; },
    stats: () => ({ ...st }),
  };
}

module.exports = {
  createTelemetryStore, validateSnapshot, summarizeSnapshot, createRetentionScheduler, ensureTelemetrySchema,
  createHostHealth, HOST_HEALTH_FRESH_MS,
  SCHEMA, HISTORY_KEEP_MS, LATEST_KEEP_MS, HISTORY_FIELDS,
};
