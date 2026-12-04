/**
 * QLLAMA P10: the Ollama half of /qllama. Loaded and installed models come from
 * the P2 probe (GET /api/v1/llama/status, measured by the collector right now);
 * throughput, slots, spool, request stats and recent requests come from the
 * host's own qllama telemetry (GET /api/v1/llama/hw) when it pushes one. Each
 * panel says which source it needs instead of drawing zeros without it.
 */
import {
  spoolSummary, windowStats, snapshotModels, recentRequests, series,
  fmtBytes, fmtSeconds, fmtTps, fmtPct,
} from './lib/telemetry'
import { Panel, KV, Meter, Spark, Braille } from './QllamaWidgets'

const needsFeed = 'Needs the host\'s hardware feed (qllama --push).'

function ThroughputPanel({ snapshot, history, live }) {
  const w5 = windowStats(snapshot, '5m')
  const w1 = windowStats(snapshot, '1h')
  return (
    <Panel title="Throughput" testId="qllama-panel-throughput" wide>
      {snapshot ? (
        <>
          <div className="qx-row qx-row--apart qx-row--wrap">
            <div className="qx-stat">
              <div className="qx-stat__head">Decode, last 5 min</div>
              <div className="qx-stat__value qx-stat__value--hero qx-stat__value--mono" data-testid="qllama-gen-tps">{fmtTps(w5?.gen_tps)}</div>
              <div className="qx-stat__sub">prompt {fmtTps(w5?.prompt_tps)} · {w5?.gen_tokens ?? 0} tokens generated</div>
            </div>
            <div className="qx-stat">
              <div className="qx-stat__head">Last hour</div>
              <div className="qx-stat__value qx-stat__value--sm qx-stat__value--mono">{fmtTps(w1?.gen_tps)}</div>
              <div className="qx-stat__sub">{w1?.n ?? 0} requests</div>
            </div>
          </div>
          <Braille values={live.tps} width={64} height={4} tone="cyan" label="Decode tokens per second, live" />
          <div className="qx-row qx-row--apart">
            <span className="qllama-note">Last hour, decode tok/s per minute</span>
            <Spark values={series(history, 'decode_tps')} size="lg" label="Decode tok/s, last hour" />
          </div>
        </>
      ) : <p className="qllama-note">{needsFeed}</p>}
    </Panel>
  )
}

function keepAlive(s) {
  if (s == null) return 'n/a'
  if (s <= 0) return 'unloading'
  return fmtSeconds(s)
}

function ModelsPanel({ status, snapshot }) {
  const loaded = Array.isArray(status?.loaded) ? status.loaded : null
  const extra = new Map(snapshotModels(snapshot).filter((m) => m && m.name).map((m) => [m.name, m]))
  return (
    <Panel
      title="Loaded models"
      testId="qllama-panel-models"
      right={loaded && <span className="qx-pill qx-pill--purple qx-pill--sm">{loaded.length} loaded</span>}
    >
      {loaded == null && <p className="qllama-note">The host did not report its loaded models{status?.errors?.ps ? `: ${status.errors.ps}` : '.'}</p>}
      {loaded && loaded.length === 0 && <p className="qllama-note">Nothing loaded right now. Ollama loads a model on its first request.</p>}
      {loaded && loaded.map((m) => {
        const x = extra.get(m.name) || {}
        const vramFrac = m.size ? (m.size_vram ?? 0) / m.size : null
        const slots = typeof x.slots === 'number' ? x.slots : (typeof x.num_parallel === 'number' ? x.num_parallel : null)
        const busy = typeof x.busy === 'number' ? x.busy : (typeof x.busy_slots === 'number' ? x.busy_slots : null)
        return (
          <div key={m.name} className="qx-stack qx-stack--tight qllama-model" data-testid="qllama-loaded-model">
            <div className="qx-row qx-row--apart">
              <span className="qllama-mono qllama-strong">{m.name}</span>
              <span className="qx-row qx-row--tight">
                {m.params && <span className="qx-chip qx-chip--xs qx-chip--static">{m.params}</span>}
                {m.quant && <span className="qx-chip qx-chip--xs qx-chip--static">{m.quant}</span>}
              </span>
            </div>
            <Meter label="In GPU" frac={vramFrac} level={vramFrac != null && vramFrac < 1 ? 'warn' : 'ok'} value={`${fmtBytes(m.size_vram)} of ${fmtBytes(m.size)}`} />
            <div className="qllama-kv-grid">
              <KV label="Context">{m.ctx ?? 'n/a'}</KV>
              <KV label="Keep-alive">{keepAlive(m.keep_alive_left_s)}</KV>
              <KV label="Slots">{slots == null ? 'n/a' : (busy == null ? slots : `${busy} busy / ${slots}`)}</KV>
            </div>
          </div>
        )
      })}
    </Panel>
  )
}

function SlotsPanel({ snapshot, history }) {
  const s = spoolSummary(snapshot)
  return (
    <Panel title="Active slots and spool" testId="qllama-panel-spool">
      {s ? (
        <>
          <div className="qx-grid-3">
            <div className="qx-stat"><div className="qx-stat__head">Busy slots</div><div className="qx-stat__value qx-stat__value--mono" data-testid="qllama-busy-slots">{s.busy_slots ?? 'n/a'}</div></div>
            <div className="qx-stat"><div className="qx-stat__head">Open conns</div><div className="qx-stat__value qx-stat__value--mono">{s.open_conns ?? 'n/a'}</div></div>
            <div className="qx-stat"><div className="qx-stat__head">Waiting</div><div className={`qx-stat__value qx-stat__value--mono${s.est_waiting > 0 ? ' qllama-text--warn' : ''}`}>{s.est_waiting ?? 'n/a'}</div></div>
          </div>
          <KV label="Connected clients">{s.clients}</KV>
          <div className="qx-row qx-row--apart">
            <span className="qllama-note">Last hour, busy slots</span>
            <Spark values={series(history, 'busy_slots')} label="Busy slots, last hour" />
          </div>
        </>
      ) : <p className="qllama-note">{needsFeed}</p>}
    </Panel>
  )
}

function StatsPanel({ snapshot }) {
  const rows = [['5 min', windowStats(snapshot, '5m')], ['1 hour', windowStats(snapshot, '1h')]]
  return (
    <Panel title="Request stats" testId="qllama-panel-stats">
      {snapshot ? (
        <table className="qx-table qx-table--dense">
          <thead>
            <tr><th>Window</th><th>Requests</th><th>Errors</th><th>Gen p50</th><th>Gen p95</th><th>Embed p50</th><th>Clients</th></tr>
          </thead>
          <tbody>
            {rows.map(([label, w]) => (
              <tr key={label} data-testid="qllama-stats-row">
                <td>{label}</td>
                <td className="qllama-mono">{w ? `${w.n} (${w.gen_n} gen, ${w.emb_n} embed)` : 'n/a'}</td>
                <td className={`qllama-mono${w && w.err > 0 ? ' qllama-text--crit' : ''}`}>{w ? `${w.err}${w.err_frac != null ? ` · ${fmtPct(w.err_frac, 1)}` : ''}` : 'n/a'}</td>
                <td className="qllama-mono">{fmtSeconds(w?.gen_p50)}</td>
                <td className="qllama-mono">{fmtSeconds(w?.gen_p95)}</td>
                <td className="qllama-mono">{fmtSeconds(w?.emb_p50)}</td>
                <td className="qllama-mono">{w ? w.clients : 'n/a'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <p className="qllama-note">{needsFeed}</p>}
    </Panel>
  )
}

function RecentPanel({ snapshot }) {
  const recent = recentRequests(snapshot)
  return (
    <Panel title="Recent requests" testId="qllama-panel-recent">
      {!snapshot && <p className="qllama-note">{needsFeed}</p>}
      {snapshot && recent == null && <p className="qllama-note">This qllama version does not send a recent-request list yet; the 5 min and 1 hour stats above cover the same traffic.</p>}
      {recent && recent.length === 0 && <p className="qllama-note">No requests in the feed window.</p>}
      {recent && recent.length > 0 && (
        <table className="qx-table qx-table--dense">
          <thead><tr><th>When</th><th>Kind</th><th>Model</th><th>Took</th><th>tok/s</th></tr></thead>
          <tbody>
            {recent.map((r, i) => (
              <tr key={`${r.ts || i}-${i}`} data-testid="qllama-recent-row">
                <td className="qllama-mono">{r.ts ? new Date(r.ts).toLocaleTimeString() : 'n/a'}</td>
                <td>{r.kind || r.type || 'n/a'}</td>
                <td className="qllama-mono">{r.model || 'n/a'}</td>
                <td className="qllama-mono">{fmtSeconds(r.dur_s ?? r.duration_s)}</td>
                <td className="qllama-mono">{typeof r.tps === 'number' ? r.tps.toFixed(1) : 'n/a'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  )
}

function InstalledPanel({ status }) {
  const installed = Array.isArray(status?.installed) ? status.installed : null
  const total = installed ? installed.reduce((s, m) => s + (m.size || 0), 0) : 0
  return (
    <Panel
      title="Installed models"
      testId="qllama-panel-installed"
      right={installed && <span className="qx-pill qx-pill--ghost qx-pill--sm">{installed.length} · {fmtBytes(total)}</span>}
    >
      {installed == null && <p className="qllama-note">The host did not report its installed models{status?.errors?.tags ? `: ${status.errors.tags}` : '.'}</p>}
      {installed && installed.length === 0 && <p className="qllama-note">No models on disk. Ask QLLAMA what to pull for this machine.</p>}
      {installed && installed.length > 0 && (
        <table className="qx-table qx-table--dense">
          <thead><tr><th>Model</th><th>Params</th><th>Quant</th><th>Family</th><th>Size</th></tr></thead>
          <tbody>
            {installed.map((m) => (
              <tr key={m.name} data-testid="qllama-installed-model">
                <td className="qllama-mono">{m.name}</td>
                <td>{m.params || 'n/a'}</td>
                <td>{m.quant || 'n/a'}</td>
                <td>{m.family || 'n/a'}</td>
                <td className="qllama-mono">{fmtBytes(m.size)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  )
}

export default function OllamaPanels({ status, snapshot, history, live }) {
  return (
    <div className="qx-grid-auto qx-grid-auto--start qllama-grid" data-testid="qllama-ollama">
      <ThroughputPanel snapshot={snapshot} history={history} live={live} />
      <ModelsPanel status={status} snapshot={snapshot} />
      <SlotsPanel snapshot={snapshot} history={history} />
      <StatsPanel snapshot={snapshot} />
      <RecentPanel snapshot={snapshot} />
      <InstalledPanel status={status} />
    </div>
  )
}
