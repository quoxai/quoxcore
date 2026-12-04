/**
 * QLLAMA P10: the hardware half of /qllama, rendered from one qllama.telemetry/v0
 * snapshot (latest) plus the per-minute history from GET /api/v1/llama/hw.
 * Every element of the snapshot has a home: power rails, CPU clusters + per-core
 * heat strip, GPU, temperatures, fans, memory, disk/net, power source, thermal.
 */
import { useState } from 'react'
import {
  powerRails, powerSummary, cpuClusters, cpuCores, cpuLoad, gpuSummary,
  tempSummary, tempSensors, fans as fanList, memorySummary, ioSummary,
  powerSource, thermalState, series, levelOf,
  fmtBytes, fmtRate, fmtWatts, fmtPct, fmtTemp, fmtMhz,
} from './lib/telemetry'
import { Panel, Meter, KV, Spark, Braille, NotReported } from './QllamaWidgets'

const TOP_RAILS = 8
const HOTTEST = 5

const ChevronIcon = ({ open }) => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : 'none' }}>
    <path d="M6 9l6 6 6-6" />
  </svg>
)

function ToggleButton({ open, onClick, more, less, testId }) {
  return (
    <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={onClick} aria-expanded={open} data-testid={testId}>
      <ChevronIcon open={open} />{open ? less : more}
    </button>
  )
}

function PowerPanel({ snapshot, history, live }) {
  const [all, setAll] = useState(false)
  const p = powerSummary(snapshot)
  const rails = powerRails(snapshot)
  const shown = all ? rails : rails.slice(0, TOP_RAILS)
  const peak = rails.length ? rails[0].w : 0
  return (
    <Panel
      title="Power"
      testId="qllama-panel-power"
      right={rails.length > TOP_RAILS && (
        <ToggleButton open={all} onClick={() => setAll((v) => !v)} more={`All ${rails.length} rails`} less={`Top ${TOP_RAILS}`} testId="qllama-rails-toggle" />
      )}
    >
      <div className="qx-row qx-row--apart">
        <div className="qx-stat">
          <div className="qx-stat__head">Package</div>
          <div className="qx-stat__value qx-stat__value--mono" data-testid="qllama-package-w">{fmtWatts(p.package_w)}</div>
        </div>
        <Braille values={live.package_w} width={24} height={2} tone="violet" label="Package power, live" />
      </div>
      <div className="qllama-kv-grid">
        <KV label="CPU">{fmtWatts(p.cpu_w)}</KV>
        <KV label="GPU">{fmtWatts(p.gpu_w)}</KV>
        <KV label="ANE">{fmtWatts(p.ane_w)}</KV>
        <KV label="DRAM">{fmtWatts(p.dram_w)}</KV>
      </div>
      <div className="qx-row qx-row--apart">
        <span className="qllama-note">Last hour, package watts</span>
        <Spark values={series(history, 'package_w')} label="Package watts, last hour" />
      </div>
      {rails.length ? (
        <div className="qx-stack qx-stack--tight" data-testid="qllama-rails">
          {shown.map((r) => (
            <div className="qx-hbar" key={r.name} data-testid="qllama-rail">
              <span className="qx-hbar__label qllama-mono">{r.name}</span>
              <div className="qx-hbar__track" style={{ '--qx-h': peak > 0 ? r.w / peak : 0 }} />
              <span className="qx-hbar__value">{fmtWatts(r.w)}</span>
            </div>
          ))}
        </div>
      ) : <NotReported what="Power rails" />}
    </Panel>
  )
}

function CpuPanel({ snapshot, history, live }) {
  const clusters = cpuClusters(snapshot)
  const cores = cpuCores(snapshot)
  const load = cpuLoad(snapshot)
  const counts = snapshot?.hw?.cores
  return (
    <Panel
      title="CPU"
      testId="qllama-panel-cpu"
      right={counts && <span className="qx-pill qx-pill--ghost qx-pill--sm">{counts.e ?? '?'}E + {counts.p ?? '?'}P cores</span>}
    >
      <div className="qx-row qx-row--apart">
        <div className="qx-stat">
          <div className="qx-stat__head">Mean core load</div>
          <div className="qx-stat__value qx-stat__value--mono">{fmtPct(load)}</div>
        </div>
        <Braille values={live.cpu} width={24} height={2} max={1} label="CPU load, live" />
      </div>
      {clusters.length ? clusters.map((c) => (
        <Meter
          key={c.key}
          testId="qllama-cluster"
          label={c.label}
          frac={c.active}
          level={c.memory ? null : levelOf(c.active, 0.7, 0.9)}
          value={`${fmtPct(c.active)} · ${fmtMhz(c.mhz)}`}
        />
      )) : <NotReported what="CPU clusters" />}
      {cores.length ? (
        <div className="qx-heatmap qllama-cores" data-testid="qllama-core-strip">
          {cores.map((c) => (
            <div
              key={c.id}
              data-testid="qllama-core"
              className={`qx-heatmap__cell qx-heatmap__cell--${c.active == null ? 'unknown' : (c.active >= 0.9 ? 'crit' : c.active >= 0.6 ? 'warn' : 'healthy')}`}
              style={{ '--qx-cell-intensity': Math.max(0.08, c.active || 0) }}
              title={`${c.id}: ${fmtPct(c.active)} at ${fmtMhz(c.mhz)}`}
            >
              <span className="qx-heatmap__label">{c.kind}{c.id.replace(/^[EP]CPU/, '')}</span>
              <span className="qx-heatmap__val">{fmtPct(c.active)}</span>
              <span className="qx-heatmap__val">{c.mhz == null ? 'idle' : `${(c.mhz / 1000).toFixed(2)}G`}</span>
            </div>
          ))}
        </div>
      ) : <NotReported what="Per-core load" />}
      <div className="qx-row qx-row--apart">
        <span className="qllama-note">Last hour, CPU watts</span>
        <Spark values={series(history, 'cpu_w')} label="CPU watts, last hour" />
      </div>
    </Panel>
  )
}

function GpuPanel({ snapshot, history, live }) {
  const g = gpuSummary(snapshot)
  const memFrac = g.alloc_bytes ? (g.in_use_bytes ?? 0) / g.alloc_bytes : null
  return (
    <Panel title="GPU" testId="qllama-panel-gpu">
      <div className="qx-row qx-row--apart">
        <div className="qx-stat">
          <div className="qx-stat__head">Active</div>
          <div className="qx-stat__value qx-stat__value--mono" data-testid="qllama-gpu-active">{fmtPct(g.active, 1)}</div>
          <div className="qx-stat__sub">{fmtMhz(g.mhz)} · {fmtWatts(g.watts)} · {fmtTemp(g.temp_c)}</div>
        </div>
        <Braille values={live.gpu} width={24} height={2} max={1} tone="violet" label="GPU active, live" />
      </div>
      <Meter label="Active" frac={g.active} level={levelOf(g.active, 0.7, 0.9)} value={fmtPct(g.active, 1)} />
      <Meter
        label="Memory"
        testId="qllama-gpu-memory"
        frac={memFrac}
        value={g.alloc_bytes == null ? 'n/a' : `${fmtBytes(g.in_use_bytes)} in use / ${fmtBytes(g.alloc_bytes)} allocated`}
      />
      <div className="qllama-kv-grid">
        <KV label="Device util">{g.device_util_pct == null ? 'n/a' : `${g.device_util_pct}%`}</KV>
        <KV label="Renderer">{g.renderer_util_pct == null ? 'n/a' : `${g.renderer_util_pct}%`}</KV>
        <KV label="Tiler">{g.tiler_util_pct == null ? 'n/a' : `${g.tiler_util_pct}%`}</KV>
      </div>
      <div className="qx-row qx-row--apart">
        <span className="qllama-note">Last hour, GPU active</span>
        <Spark values={series(history, 'gpu_active')} max={1} label="GPU active, last hour" />
      </div>
    </Panel>
  )
}

function MemoryPanel({ snapshot, history }) {
  const m = memorySummary(snapshot)
  if (m.ram_total == null && m.swap_total == null) return <Panel title="Memory" testId="qllama-panel-memory"><NotReported what="Memory" /></Panel>
  const pFrac = m.pressure_pct == null ? null : m.pressure_pct / 100
  return (
    <Panel title="Memory" testId="qllama-panel-memory">
      <Meter label="RAM" frac={m.ram_frac} level={levelOf(m.ram_frac, 0.8, 0.93)} value={`${fmtBytes(m.ram_used)} / ${fmtBytes(m.ram_total)}`} />
      <Meter label="Swap" testId="qllama-swap" frac={m.swap_frac} level={levelOf(m.swap_frac, 0.5, 0.85)} value={`${fmtBytes(m.swap_used)} / ${fmtBytes(m.swap_total)}`} />
      <Meter label="Pressure" frac={pFrac} level={levelOf(pFrac, 0.5, 0.8)} value={m.pressure_pct == null ? 'n/a' : `${m.pressure_pct}%`} />
      <div className="qllama-kv-grid">
        <KV label="Wired">{fmtBytes(m.wired)}</KV>
        <KV label="Compressed">{fmtBytes(m.compressed)}</KV>
      </div>
      <div className="qx-row qx-row--apart">
        <span className="qllama-note">Last hour, pressure %</span>
        <Spark values={series(history, 'pressure_pct')} max={100} label="Memory pressure, last hour" />
      </div>
    </Panel>
  )
}

function TempsPanel({ snapshot, history }) {
  const [all, setAll] = useState(false)
  const summary = tempSummary(snapshot)
  const sensors = tempSensors(snapshot)
  const shown = all ? sensors : sensors.slice(0, HOTTEST)
  return (
    <Panel
      title="Temperatures"
      testId="qllama-panel-temps"
      right={sensors.length > HOTTEST && (
        <ToggleButton open={all} onClick={() => setAll((v) => !v)} more={`All ${sensors.length} sensors`} less="Hottest only" testId="qllama-sensors-toggle" />
      )}
    >
      {summary.length ? (
        <div className="qx-heatmap qllama-temps" data-testid="qllama-temp-summary">
          {summary.map((t) => (
            <div key={t.key} className={`qx-heatmap__cell qx-heatmap__cell--${t.level === 'ok' ? 'healthy' : t.level}`} style={{ '--qx-cell-intensity': Math.min(1, Math.max(0.12, (t.c - 25) / 75)) }}>
              <span className="qx-heatmap__label">{t.label}</span>
              <span className="qx-heatmap__val">{fmtTemp(t.c)}</span>
            </div>
          ))}
        </div>
      ) : <NotReported what="Temperature summary" />}
      <div className="qx-section-title">{all ? 'All sensors' : 'Hottest sensors'}</div>
      {shown.length ? shown.map((s) => (
        <div className="qx-hbar" key={s.name} data-testid="qllama-sensor">
          <span className="qx-hbar__label qllama-mono">{s.name}</span>
          <div className="qx-hbar__track" style={{ '--qx-h': Math.min(1, s.c / 105) }} />
          <span className={`qx-hbar__value${s.level === 'crit' ? ' qllama-text--crit' : s.level === 'warn' ? ' qllama-text--warn' : ''}`}>{fmtTemp(s.c)}</span>
        </div>
      )) : <NotReported what="Sensors" />}
      <div className="qx-row qx-row--apart">
        <span className="qllama-note">Last hour, hottest °C</span>
        <Spark values={series(history, 'max_c')} label="Hottest sensor, last hour" />
      </div>
    </Panel>
  )
}

function FansPanel({ snapshot, history }) {
  const list = fanList(snapshot)
  return (
    <Panel title="Fans" testId="qllama-panel-fans">
      {list.length ? list.map((f) => (
        <Meter
          key={f.id}
          testId="qllama-fan"
          label={`Fan ${f.id}`}
          frac={f.frac}
          level={levelOf(f.frac, 0.6, 0.85)}
          value={`${f.rpm ?? 'n/a'} / ${f.max_rpm ?? 'n/a'} rpm`}
        />
      )) : <p className="qllama-note">No fans reported (fanless, or the sensor is not readable).</p>}
      <div className="qx-row qx-row--apart">
        <span className="qllama-note">Last hour, rpm</span>
        <Spark values={series(history, 'fans_rpm')} label="Fan rpm, last hour" />
      </div>
    </Panel>
  )
}

function IoPanel({ snapshot }) {
  const io = ioSummary(snapshot)
  return (
    <Panel title="Disk and network" testId="qllama-panel-io">
      <div className="qllama-kv-grid">
        <KV label="Disk read">{fmtRate(io.read_bps)}</KV>
        <KV label="Disk write">{fmtRate(io.write_bps)}</KV>
        <KV label="Net in">{fmtRate(io.rx_bps)}</KV>
        <KV label="Net out">{fmtRate(io.tx_bps)}</KV>
      </div>
    </Panel>
  )
}

function PowerSourcePanel({ snapshot, history }) {
  const b = powerSource(snapshot)
  const onBattery = series(history, 'on_battery').some((v) => v === true)
  if (!b) return <Panel title="Power source" testId="qllama-panel-battery"><NotReported what="Power source" /></Panel>
  return (
    <Panel
      title="Power source"
      testId="qllama-panel-battery"
      right={b.on_battery
        ? <span className="qx-pill qx-pill--danger qx-pill--sm" data-testid="qllama-on-battery">On battery</span>
        : <span className="qx-pill qx-pill--online qx-pill--sm" data-testid="qllama-on-ac">On AC</span>}
    >
      {b.on_battery && (
        <div className="qx-banner qx-banner--error" role="alert">
          <span className="qx-banner__title">Running on battery.</span>
          <span>Inference speed and uptime depend on the charge left.</span>
        </div>
      )}
      <Meter
        label="Charge"
        frac={b.percent == null ? null : b.percent / 100}
        level={b.on_battery ? (b.percent != null && b.percent < 20 ? 'crit' : 'warn') : 'ok'}
        value={b.percent == null ? 'n/a' : `${b.percent}%`}
      />
      <div className="qllama-kv-grid">
        <KV label="State">{b.state || 'n/a'}</KV>
        <KV label="Remaining">{b.remaining || 'n/a'}</KV>
      </div>
      {!b.on_battery && onBattery && <p className="qllama-note">This host ran on battery at some point in the last hour.</p>}
    </Panel>
  )
}

function ThermalPanel({ snapshot, history }) {
  const t = thermalState(snapshot)
  const throttledRecently = series(history, 'throttled').some((v) => v === true)
  if (!t) return <Panel title="Thermal throttle" testId="qllama-panel-thermal"><NotReported what="Thermal state" /></Panel>
  return (
    <Panel
      title="Thermal throttle"
      testId="qllama-panel-thermal"
      right={t.throttled
        ? <span className="qx-pill qx-pill--danger qx-pill--sm" data-testid="qllama-throttled">Throttled</span>
        : <span className="qx-pill qx-pill--online qx-pill--sm" data-testid="qllama-not-throttled">Not throttled</span>}
    >
      {t.throttled && (
        <div className="qx-banner qx-banner--error" role="alert">
          <span className="qx-banner__title">Thermal throttling.</span>
          <span>The chip is slowing itself down; token rates will drop until it cools.</span>
        </div>
      )}
      <div className="qllama-kv-grid">
        <KV label="CPU speed limit">{t.cpu_speed_limit_pct == null ? 'none set' : `${t.cpu_speed_limit_pct}%`}</KV>
        <KV label="Thermal warning">{t.thermal_warning ?? 'n/a'}</KV>
        <KV label="Performance warning">{t.performance_warning ?? 'n/a'}</KV>
      </div>
      {!t.throttled && throttledRecently && <p className="qllama-note qllama-text--warn">Throttled at some point in the last hour.</p>}
    </Panel>
  )
}

export default function HardwarePanels({ snapshot, history, live }) {
  return (
    <div className="qx-grid-auto qx-grid-auto--start qllama-grid" data-testid="qllama-hw">
      <PowerSourcePanel snapshot={snapshot} history={history} />
      <ThermalPanel snapshot={snapshot} history={history} />
      <PowerPanel snapshot={snapshot} history={history} live={live} />
      <CpuPanel snapshot={snapshot} history={history} live={live} />
      <GpuPanel snapshot={snapshot} history={history} live={live} />
      <MemoryPanel snapshot={snapshot} history={history} />
      <TempsPanel snapshot={snapshot} history={history} />
      <FansPanel snapshot={snapshot} history={history} />
      <IoPanel snapshot={snapshot} />
    </div>
  )
}
