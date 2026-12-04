/**
 * QLLAMA P10: pure derivations over a qllama.telemetry/v0 snapshot (the shape
 * `qllama --push` sends, read back through GET /api/v1/llama/hw). No React and
 * no I/O, so every number the page shows is unit-testable from the fixture.
 *
 * Nothing here invents a value: a field the snapshot does not carry comes back
 * null, and the panels say "not reported" instead of drawing a zero.
 */

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
export const clamp01 = (v) => (isNum(v) ? Math.max(0, Math.min(1, v)) : 0)

// ── formatting ─────────────────────────────────────────────────────────────

export function fmtBytes(n, digits = 1) {
  if (!isNum(n)) return 'n/a'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = n
  let i = 0
  while (Math.abs(v) >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return `${v.toFixed(i === 0 ? 0 : digits)} ${units[i]}`
}

export function fmtRate(bps) {
  if (!isNum(bps)) return 'n/a'
  return `${fmtBytes(bps)}/s`
}

export function fmtWatts(w) {
  if (!isNum(w)) return 'n/a'
  if (w >= 10) return `${w.toFixed(1)} W`
  return `${w.toFixed(2)} W`
}

export function fmtPct(frac, digits = 0) {
  if (!isNum(frac)) return 'n/a'
  return `${(frac * 100).toFixed(digits)}%`
}

export function fmtTemp(c) {
  return isNum(c) ? `${c.toFixed(1)}°C` : 'n/a'
}

export function fmtMhz(m) {
  return isNum(m) ? `${Math.round(m)} MHz` : 'n/a'
}

export function fmtSeconds(s) {
  if (!isNum(s)) return 'n/a'
  if (s < 1) return `${Math.round(s * 1000)} ms`
  if (s < 60) return `${s.toFixed(s < 10 ? 2 : 0)} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${Math.round(s % 60)}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function fmtTps(t) {
  return isNum(t) ? `${t.toFixed(1)} tok/s` : 'n/a'
}

// ── thresholds (shared colour language: ok / warn / crit) ────────────────

export function levelOf(frac, warn = 0.6, crit = 0.85) {
  if (!isNum(frac)) return 'unknown'
  if (frac >= crit) return 'crit'
  if (frac >= warn) return 'warn'
  return 'ok'
}

export function tempLevel(c) {
  if (!isNum(c)) return 'unknown'
  if (c >= 90) return 'crit'
  if (c >= 75) return 'warn'
  return 'ok'
}

// ── power ─────────────────────────────────────────────────────────────────

/** Every rail as { name, w }, biggest first. Aggregate rows keep their own names. */
export function powerRails(snapshot) {
  const rails = snapshot?.hw?.power?.rails
  if (!rails || typeof rails !== 'object') return []
  return Object.entries(rails)
    .filter(([, w]) => isNum(w))
    .map(([name, w]) => ({ name, w }))
    .sort((a, b) => b.w - a.w || a.name.localeCompare(b.name))
}

export function powerSummary(snapshot) {
  const p = snapshot?.hw?.power || {}
  const fallback = snapshot?.system?.power_w || {}
  const pick = (a, b) => (isNum(a) ? a : (isNum(b) ? b : null))
  return {
    package_w: pick(p.package_w, fallback.all),
    cpu_w: pick(p.cpu_w, fallback.cpu),
    gpu_w: pick(p.gpu_w, fallback.gpu),
    ane_w: pick(p.ane_w, fallback.ane),
    dram_w: isNum(p.dram_w) ? p.dram_w : null,
  }
}

// ── CPU ───────────────────────────────────────────────────────────────────

const CLUSTER_LABEL = {
  'CPU:ECPU': 'E-cluster',
  'CPU:PCPU': 'P-cluster 0',
  'CPU:PCPU1': 'P-cluster 1',
  'CPU:ECPM': 'E-cluster memory',
  'CPU:PCPM': 'P-cluster 0 memory',
  'CPU:PCPM1': 'P-cluster 1 memory',
}

/** CPU complexes from hw.cpu (the GPU:* entries are reported by gpuSummary). */
export function cpuClusters(snapshot) {
  const cpu = snapshot?.hw?.cpu
  if (!cpu || typeof cpu !== 'object') return []
  return Object.entries(cpu)
    .filter(([k]) => k.startsWith('CPU:'))
    .map(([key, v]) => ({
      key,
      label: CLUSTER_LABEL[key] || key.replace(/^CPU:/, ''),
      memory: /PM\d*$/.test(key),
      active: isNum(v?.active) ? v.active : null,
      mhz: isNum(v?.mhz) ? v.mhz : null,
    }))
    .sort((a, b) => Number(a.memory) - Number(b.memory) || a.key.localeCompare(b.key))
}

/** Per-core load strip, E cores first then P cores, in hardware order. */
export function cpuCores(snapshot) {
  const cores = snapshot?.hw?.cpu_cores
  if (!cores || typeof cores !== 'object') return []
  return Object.entries(cores)
    .map(([id, v]) => ({
      id,
      kind: id.startsWith('E') ? 'E' : (id.startsWith('P') ? 'P' : '?'),
      active: isNum(v?.active) ? v.active : null,
      mhz: isNum(v?.mhz) ? v.mhz : null,
    }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id))
}

/** Busiest-first mean over the cores that reported. */
export function cpuLoad(snapshot) {
  const cores = cpuCores(snapshot).filter((c) => isNum(c.active))
  if (!cores.length) return null
  return cores.reduce((s, c) => s + c.active, 0) / cores.length
}

// ── GPU ───────────────────────────────────────────────────────────────────

export function gpuSummary(snapshot) {
  const cpu = snapshot?.hw?.cpu || {}
  const gpuKey = Object.keys(cpu).find((k) => k.startsWith('GPU:'))
  const g = gpuKey ? cpu[gpuKey] : null
  const mem = snapshot?.hw?.gpu_memory || null
  const active = isNum(g?.active) ? g.active : (isNum(snapshot?.system?.gpu_active) ? snapshot.system.gpu_active : null)
  return {
    active,
    mhz: isNum(g?.mhz) ? g.mhz : null,
    watts: powerSummary(snapshot).gpu_w,
    temp_c: isNum(snapshot?.hw?.temps?.summary?.gpu_c) ? snapshot.hw.temps.summary.gpu_c : (isNum(snapshot?.system?.gpu_temp_c) ? snapshot.system.gpu_temp_c : null),
    alloc_bytes: isNum(mem?.alloc_bytes) ? mem.alloc_bytes : null,
    in_use_bytes: isNum(mem?.in_use_bytes) ? mem.in_use_bytes : null,
    device_util_pct: isNum(mem?.device_util_pct) ? mem.device_util_pct : null,
    renderer_util_pct: isNum(mem?.renderer_util_pct) ? mem.renderer_util_pct : null,
    tiler_util_pct: isNum(mem?.tiler_util_pct) ? mem.tiler_util_pct : null,
  }
}

// ── temperatures + fans ───────────────────────────────────────────────────

const SUMMARY_LABEL = { cpu_c: 'CPU', gpu_c: 'GPU', soc_c: 'SoC', battery_c: 'Battery', ssd_c: 'SSD', max_c: 'Hottest' }

export function tempSummary(snapshot) {
  const s = snapshot?.hw?.temps?.summary
  if (!s || typeof s !== 'object') return []
  return Object.entries(s)
    .filter(([, v]) => isNum(v))
    .map(([key, c]) => ({ key, label: SUMMARY_LABEL[key] || key, c, level: tempLevel(c) }))
}

/** Every sensor, hottest first. */
export function tempSensors(snapshot) {
  const s = snapshot?.hw?.temps?.sensors
  if (!s || typeof s !== 'object') return []
  return Object.entries(s)
    .filter(([, v]) => isNum(v))
    .map(([name, c]) => ({ name, c, level: tempLevel(c) }))
    .sort((a, b) => b.c - a.c || a.name.localeCompare(b.name))
}

export function fans(snapshot) {
  const f = snapshot?.hw?.fans
  if (!Array.isArray(f)) return []
  return f.map((x, i) => ({
    id: x?.id ?? i,
    rpm: isNum(x?.rpm) ? x.rpm : null,
    max_rpm: isNum(x?.max_rpm) ? x.max_rpm : null,
    frac: isNum(x?.rpm) && isNum(x?.max_rpm) && x.max_rpm > 0 ? x.rpm / x.max_rpm : null,
  }))
}

// ── memory, IO, power source, thermal ─────────────────────────────────────

export function memorySummary(snapshot) {
  const m = snapshot?.hw?.memory || {}
  const s = snapshot?.system || {}
  const pick = (a, b) => (isNum(a) ? a : (isNum(b) ? b : null))
  const ram_total = pick(m.ram_total, s.ram_total)
  const ram_used = pick(m.ram_used, s.ram_used)
  const swap_total = pick(m.swap_total, s.swap_total)
  const swap_used = pick(m.swap_used, s.swap_used)
  const pressure_pct = pick(m.pressure_pct, s.pressure_pct)
  return {
    ram_total, ram_used,
    ram_frac: ram_total ? ram_used / ram_total : null,
    wired: isNum(m.wired) ? m.wired : null,
    compressed: isNum(m.compressed) ? m.compressed : null,
    swap_total, swap_used,
    swap_frac: swap_total ? swap_used / swap_total : null,
    pressure_pct,
  }
}

export function ioSummary(snapshot) {
  const d = snapshot?.hw?.disk || {}
  const n = snapshot?.hw?.net || {}
  const v = (x) => (isNum(x) ? x : null)
  return { read_bps: v(d.read_bps), write_bps: v(d.write_bps), rx_bps: v(n.rx_bps), tx_bps: v(n.tx_bps) }
}

export function powerSource(snapshot) {
  const b = snapshot?.hw?.battery
  const s = snapshot?.system || {}
  if (!b && typeof s.on_battery !== 'boolean') return null
  const onBattery = b && typeof b.on_ac === 'boolean' ? !b.on_ac : s.on_battery === true
  return {
    on_battery: onBattery,
    percent: isNum(b?.percent) ? b.percent : (isNum(s.battery_pct) ? s.battery_pct : null),
    state: typeof b?.state === 'string' ? b.state : null,
    remaining: typeof b?.remaining === 'string' ? b.remaining : null,
  }
}

export function thermalState(snapshot) {
  const t = snapshot?.hw?.thermal
  if (!t) return null
  return {
    throttled: t.throttled === true,
    cpu_speed_limit_pct: isNum(t.cpu_speed_limit_pct) ? t.cpu_speed_limit_pct : null,
    thermal_warning: isNum(t.thermal_warning) ? t.thermal_warning : null,
    performance_warning: isNum(t.performance_warning) ? t.performance_warning : null,
  }
}

// ── Ollama side of the snapshot: models, spool, windows ───────────────────

export function spoolSummary(snapshot) {
  const s = snapshot?.spool
  if (!s) return null
  const clients = s.clients && typeof s.clients === 'object' ? Object.keys(s.clients).length : 0
  return {
    open_conns: isNum(s.open_conns) ? s.open_conns : null,
    busy_slots: isNum(s.busy_slots) ? s.busy_slots : null,
    est_waiting: isNum(s.est_waiting) ? s.est_waiting : null,
    clients,
  }
}

/** Request statistics for one window ('5m' | '1h'). Client addresses are counted, never listed. */
export function windowStats(snapshot, key) {
  const w = snapshot?.window?.[key]
  if (!w) return null
  const n = isNum(w.n) ? w.n : 0
  const err = isNum(w.err) ? w.err : 0
  return {
    n, err,
    err_frac: n ? err / n : null,
    gen_n: isNum(w.gen_n) ? w.gen_n : 0,
    emb_n: isNum(w.emb_n) ? w.emb_n : 0,
    gen_p50: isNum(w.gen_p50) ? w.gen_p50 : null,
    gen_p95: isNum(w.gen_p95) ? w.gen_p95 : null,
    emb_p50: isNum(w.emb_p50) ? w.emb_p50 : null,
    gen_tps: isNum(w.gen_tps) ? w.gen_tps : null,
    prompt_tps: isNum(w.prompt_tps) ? w.prompt_tps : null,
    gen_tokens: isNum(w.gen_tokens) ? w.gen_tokens : 0,
    clients: w.clients && typeof w.clients === 'object' ? Object.keys(w.clients).length : 0,
  }
}

/** Models the snapshot reports (loaded with slots/keep-alive when qllama knows them). */
export function snapshotModels(snapshot) {
  const m = snapshot?.models
  return Array.isArray(m) ? m : []
}

/** Recent requests, newest first, when the snapshot carries them. */
export function recentRequests(snapshot) {
  const r = snapshot?.recent || snapshot?.requests
  return Array.isArray(r) ? r.slice(0, 20) : null
}

// ── history (per-minute points from the hw route) ─────────────────────────

/** One numeric series from the history, nulls kept so gaps stay gaps. */
export function series(history, field) {
  if (!Array.isArray(history)) return []
  return history.map((p) => (isNum(p?.[field]) ? p[field] : null))
}

// ── braille graph (the btop look) ─────────────────────────────────────────

// Dot bits per braille cell, top to bottom: left column 1,2,3,7 and right 4,5,6,8.
const LEFT = [0x01, 0x02, 0x04, 0x40]
const RIGHT = [0x08, 0x10, 0x20, 0x80]

/**
 * Filled-area braille graph: each character holds two samples, `height`
 * characters tall (4 dot rows each). Returns `height` strings, top row first.
 * Missing samples draw nothing. `max` defaults to the series peak.
 */
export function brailleGraph(values, { width = 40, height = 3, max } = {}) {
  const cols = width * 2
  const tail = (Array.isArray(values) ? values : []).slice(-cols)
  const padded = Array(cols - tail.length).fill(null).concat(tail)
  const peak = isNum(max) && max > 0 ? max : Math.max(0, ...padded.filter(isNum))
  const dots = height * 4
  const levels = padded.map((v) => (isNum(v) && peak > 0 ? Math.round(Math.max(0, Math.min(1, v / peak)) * dots) : 0))
  const rows = []
  for (let r = 0; r < height; r += 1) {
    let line = ''
    for (let c = 0; c < width; c += 1) {
      let code = 0x2800
      for (let d = 0; d < 4; d += 1) {
        const y = (height - 1 - r) * 4 + (3 - d)
        if (levels[c * 2] > y) code |= LEFT[d]
        if (levels[c * 2 + 1] > y) code |= RIGHT[d]
      }
      line += String.fromCharCode(code)
    }
    rows.push(line)
  }
  return rows
}

/** Push into a fixed-length ring (returns a new array; display only, never storage). */
export function pushRing(ring, value, size = 120) {
  const next = Array.isArray(ring) ? ring.concat([value]) : [value]
  return next.length > size ? next.slice(next.length - size) : next
}
