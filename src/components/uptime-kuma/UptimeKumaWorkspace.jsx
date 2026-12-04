/**
 * UptimeKumaWorkspace: the Uptime Kuma plugin as a Quox surface (NQ-KUMA P9).
 *
 * Toolbar (name, live summary pill, refresh) + tabs + collapsible VIGIL sidebar.
 * Every governed write shows its true state: 202 means "awaiting approval" with the
 * approval id, never "applied". Read failures show their status, never an empty list.
 * Global .qx-* utilities only; the sidebar frame reuses the shared views.css layout.
 */

import { useState, useEffect, useCallback, useMemo } from 'react'
import UptimeKumaChatSidebar from './UptimeKumaChatSidebar'
import {
  kuma, getStatusInfo, formatPing, formatUptime, isStatusStale, summariseLive,
} from '../../services/uptimeKumaClient'
import './uptime-kuma.css'

const TABS = [
  { id: 'status', label: 'Status' },
  { id: 'monitors', label: 'Monitors' },
  { id: 'incidents', label: 'Incidents' },
  { id: 'coverage', label: 'Coverage' },
  { id: 'reports', label: 'Reports' },
  { id: 'maintenance', label: 'Maintenance' },
]

/** Plain-language banner for a non-ok call result. Returns null for ok/awaiting. */
export function ResultBanner({ result }) {
  if (!result || result.state === 'ok') return null
  if (result.state === 'awaiting_approval') {
    return (
      <div className="qx-banner qx-banner--info" role="status">
        Awaiting approval, not applied yet.{' '}
        {result.approvalId ? <>Approval id <code>{result.approvalId}</code>. </> : null}
        An admin approves it in the inbox.
      </div>
    )
  }
  if (result.state === 'admin_required') {
    return <div className="qx-banner qx-banner--warn" role="alert">An org admin can change monitors.</div>
  }
  if (result.state === 'not_configured') return <NotConfigured />
  return (
    <div className="qx-banner qx-banner--error" role="alert">
      {result.status ? `Error ${result.status}: ` : ''}{result.error}
    </div>
  )
}

function NotConfigured() {
  return (
    <div className="qx-empty">
      <span className="qx-empty__icon">◉</span>
      <p className="qx-empty__title">Uptime Kuma is not connected for this org</p>
      <p className="qx-empty__body">
        Add the Kuma base URL, username and password to the vault (Settings, Vault), then run
        {' '}<code>quox kuma hooks create</code> to receive alerts.
      </p>
    </div>
  )
}

function Loading() {
  return (
    <div className="qx-empty kuma-ws__loading" role="status">
      <div className="qx-spinner" />
      <p className="qx-empty__body">Loading...</p>
    </div>
  )
}

/** Load a governed read once, and again on demand. */
function useKumaRead(fetcher, deps) {
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(true)
  const load = useCallback(async () => {
    setLoading(true)
    const r = await fetcher()
    setResult(r)
    setLoading(false)
    return r
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(() => { load() }, [load])
  return { result, loading, reload: load }
}

// ── Status ────────────────────────────────────────────────

function dotFor(m) {
  if (m.active === false) return 'idle'
  return m.status === 1 ? 'online' : m.status === 0 ? 'offline' : 'degraded'
}

function PublicStatusPage({ connected, setupSlot, onAddPage, onReconfigure }) {
  return (
    <details className="qx-disclosure kuma-ws__public">
      <summary className="qx-disclosure__head">
        <strong>Public status page</strong>
        <span className="qx-pill qx-pill--ghost qx-pill--sm">{connected ? 'connected' : 'optional'}</span>
        <span className="qx-disclosure__chev">›</span>
      </summary>
      <div className="qx-disclosure__body">
        {connected ? (
          <div className="qx-row qx-row--tight">
            {onAddPage && <button className="qx-btn qx-btn--sm" onClick={onAddPage}>Add status page</button>}
            {onReconfigure && <button className="qx-btn qx-btn--sm" onClick={onReconfigure}>Reconfigure</button>}
          </div>
        ) : setupSlot}
      </div>
    </details>
  )
}

function StatusTab({ live, loading, connected, setupSlot, onAddPage, onReconfigure }) {
  let body
  if (loading && !live) {
    body = <Loading />
  } else if (!live) {
    body = null
  } else if (live.state === 'not_configured') {
    body = <NotConfigured />
  } else if (!live.ok) {
    body = <ResultBanner result={live} />
  } else {
    const monitors = live.data?.monitors || []
    body = !monitors.length ? (
      <div className="qx-empty">
        <p className="qx-empty__title">No monitors in Kuma</p>
        <p className="qx-empty__body">Kuma answered with an empty list. Add monitors in the Monitors tab.</p>
      </div>
    ) : (
      <div className="qx-card">
        <table className="qx-table">
          <thead><tr><th>State</th><th>Monitor</th><th>Target</th><th>Ping</th><th>24h uptime</th></tr></thead>
          <tbody>
            {monitors.map((m) => {
              const dot = dotFor(m)
              const text = m.active === false ? 'Paused' : getStatusInfo(m.status).text
              return (
                <tr key={m.id} title={m.message || undefined}>
                  <td><span className={`qx-pill qx-pill--${dot}`}><span className={`qx-dot qx-dot--${dot} qx-dot--sm`} /> {text}</span></td>
                  <td>{m.name}</td>
                  <td>{m.target || ''}</td>
                  <td>{formatPing(m.ping)}</td>
                  <td>{formatUptime(m.uptime24h)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }
  return (
    <div className="qx-stack">
      {body}
      <PublicStatusPage connected={connected} setupSlot={setupSlot} onAddPage={onAddPage} onReconfigure={onReconfigure} />
    </div>
  )
}

// ── Monitors ──────────────────────────────────────────────

function MonitorsTab({ call }) {
  const { result, loading, reload } = useKumaRead(() => kuma.listMonitors(call), [call.orgId])
  const [action, setAction] = useState(null)
  const [form, setForm] = useState({ name: '', url: '' })

  async function run(fn) {
    setAction(null)
    const r = await fn()
    setAction(r)
    if (r.state === 'ok') reload()
  }

  if (loading && !result) return <Loading />
  if (result && !result.ok) return <ResultBanner result={result} />
  const monitors = result?.data?.monitors || []

  return (
    <div className="qx-stack">
      <ResultBanner result={action} />
      <div className="qx-card">
        <div className="qx-section-title">Add a monitor</div>
        <form
          className="qx-row qx-row--wrap"
          onSubmit={(e) => {
            e.preventDefault()
            run(() => kuma.addMonitor({ type: 'http', name: form.name.trim(), url: form.url.trim() }, call))
          }}
        >
          <input className="qx-input qx-input--grow" placeholder="Name" value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })} aria-label="Monitor name" />
          <input className="qx-input qx-input--grow qx-input--mono" placeholder="https://example.com" value={form.url}
            onChange={(e) => setForm({ ...form, url: e.target.value })} aria-label="Monitor URL" />
          <button type="submit" className="qx-btn qx-btn--primary" disabled={!form.name.trim() || !form.url.trim()}>Request add</button>
        </form>
      </div>
      {!monitors.length ? (
        <div className="qx-empty">
          <p className="qx-empty__title">No monitors</p>
          <p className="qx-empty__body">Kuma answered with an empty list. Add one above; it is held for approval.</p>
        </div>
      ) : (
        <div className="qx-card">
          <table className="qx-table">
            <thead><tr><th>Name</th><th>Type</th><th>Target</th><th>State</th><th>Actions</th></tr></thead>
            <tbody>
              {monitors.map((m) => (
                <tr key={m.id}>
                  <td>{m.name}</td>
                  <td>{m.type}</td>
                  <td>{m.url || m.hostname || ''}</td>
                  <td><span className={`qx-pill qx-pill--${m.active === false ? 'degraded' : 'online'}`}>{m.active === false ? 'Paused' : 'Active'}</span></td>
                  <td>
                    <div className="qx-row qx-row--tight">
                      {m.active === false
                        ? <button className="qx-btn qx-btn--sm" onClick={() => run(() => kuma.resumeMonitor(m.id, call))}>Resume</button>
                        : <button className="qx-btn qx-btn--sm" onClick={() => run(() => kuma.pauseMonitor(m.id, call))}>Pause</button>}
                      <button className="qx-btn qx-btn--sm qx-btn--danger" onClick={() => run(() => kuma.removeMonitor(m.id, call))}>Remove</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ── Incidents ─────────────────────────────────────────────

function fmtDuration(s) {
  if (s == null) return 'ongoing'
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  return `${(s / 3600).toFixed(1)}h`
}

function IncidentsTab({ call }) {
  const { result, loading, reload } = useKumaRead(() => kuma.listIncidents(call), [call.orgId])
  const [busy, setBusy] = useState(null)
  const [diagError, setDiagError] = useState(null)

  async function diagnose(id) {
    setBusy(id)
    setDiagError(null)
    const r = await kuma.diagnose(id, call)
    setBusy(null)
    if (r.ok) reload(); else setDiagError(r)
  }

  if (loading && !result) return <Loading />
  if (result && !result.ok) return <ResultBanner result={result} />
  const incidents = result?.data?.incidents || []
  if (!incidents.length) {
    return (
      <div className="qx-empty">
        <p className="qx-empty__title">No incidents</p>
        <p className="qx-empty__body">Incidents open when a monitor goes down and an alert hook reports it.</p>
      </div>
    )
  }
  return (
    <div className="qx-stack">
      <ResultBanner result={diagError} />
      <div className="qx-card">
        <table className="qx-table">
          <thead><tr><th>Monitor</th><th>State</th><th>Opened</th><th>Duration</th><th>VIGIL diagnosis</th><th /></tr></thead>
          <tbody>
            {incidents.map((i) => (
              <tr key={i.id}>
                <td>{i.monitor_name || i.target}</td>
                <td><span className={`qx-pill qx-pill--${i.open ? 'offline' : 'online'}`}>{i.open ? 'Open' : 'Closed'}</span></td>
                <td>{i.opened_at ? new Date(i.opened_at).toLocaleString() : ''}</td>
                <td>{fmtDuration(i.duration_s)}</td>
                <td>
                  {i.diagnosis
                    ? <><span className="qx-chip qx-chip--xs">{i.diagnosis.verdict}</span> {i.diagnosis.summary}</>
                    : 'Not diagnosed yet'}
                </td>
                <td>
                  <button className="qx-btn qx-btn--sm" disabled={busy === i.id} onClick={() => diagnose(i.id)}>
                    {busy === i.id ? 'Diagnosing...' : 'Diagnose'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ── Coverage ──────────────────────────────────────────────

function CoverageTab({ call }) {
  const { result, loading } = useKumaRead(() => kuma.coverage(call), [call.orgId])
  const [action, setAction] = useState(null)

  async function propose(names) {
    setAction(null)
    setAction(await kuma.proposeCoverage(names, call))
  }

  if (loading && !result) return <Loading />
  if (result && !result.ok) return <ResultBanner result={result} />
  const d = result?.data || {}
  const unwatched = d.unwatched || []
  return (
    <div className="qx-stack">
      <ResultBanner result={action} />
      <div className="qx-card">
        <div className="qx-row qx-row--apart">
          <div className="qx-stat">
            <div className="qx-stat__value">{d.headline || `${d.watched?.length ?? 0} watched`}</div>
            <div className="qx-stat__label">Coverage</div>
          </div>
          {unwatched.length > 0 && (
            <button className="qx-btn qx-btn--primary" onClick={() => propose(unwatched.map((u) => u.name))}>
              Propose all ({unwatched.length})
            </button>
          )}
        </div>
        {d.partial && <div className="qx-banner qx-banner--warn">Partial inventory: some sources were unreadable, so the count may be low.</div>}
      </div>
      {unwatched.length === 0 ? (
        <div className="qx-empty"><p className="qx-empty__title">Nothing unwatched</p></div>
      ) : (
        <div className="qx-card">
          <table className="qx-table">
            <thead><tr><th>Unwatched</th><th>Kind</th><th>Address</th><th /></tr></thead>
            <tbody>
              {unwatched.map((u) => (
                <tr key={`${u.kind}:${u.name}`}>
                  <td>{u.name}</td><td>{u.kind}</td><td>{u.address || ''}</td>
                  <td><button className="qx-btn qx-btn--sm" onClick={() => propose([u.name])}>Propose</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ── Reports ───────────────────────────────────────────────

function lastMonth() {
  const d = new Date()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth() - 1)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function ReportsTab({ call }) {
  const { result, loading, reload } = useKumaRead(() => kuma.listReports(call), [call.orgId])
  const [month, setMonth] = useState(lastMonth())
  const [gen, setGen] = useState(null)
  const [verified, setVerified] = useState({})

  async function generate() {
    setGen(null)
    const r = await kuma.generateReport(month, call)
    setGen(r)
    if (r.ok) reload()
  }
  async function verify(id) {
    const r = await kuma.verifyReport(id, call)
    setVerified((v) => ({ ...v, [id]: r }))
  }

  if (loading && !result) return <Loading />
  if (result && !result.ok) return <ResultBanner result={result} />
  const reports = result?.data?.reports || []
  return (
    <div className="qx-stack">
      <ResultBanner result={gen} />
      <div className="qx-card">
        <div className="qx-section-title">Generate a signed SLA report</div>
        <div className="qx-row qx-row--wrap">
          <input className="qx-input qx-input--narrow" value={month} onChange={(e) => setMonth(e.target.value)} placeholder="YYYY-MM" aria-label="Report month" />
          <button className="qx-btn qx-btn--primary" onClick={generate} disabled={!/^\d{4}-\d{2}$/.test(month)}>Generate</button>
        </div>
      </div>
      {!reports.length ? (
        <div className="qx-empty"><p className="qx-empty__title">No reports yet</p></div>
      ) : (
        <div className="qx-card">
          <table className="qx-table">
            <thead><tr><th>Period</th><th>Created</th><th>SHA-256</th><th>Verification</th></tr></thead>
            <tbody>
              {reports.map((r) => {
                const v = verified[r.report_id]
                return (
                  <tr key={r.report_id}>
                    <td>{r.period}</td>
                    <td>{r.created_at ? new Date(r.created_at).toLocaleString() : ''}</td>
                    <td><code>{String(r.report_sha256 || '').slice(0, 12)}</code></td>
                    <td>
                      <div className="qx-row qx-row--tight">
                        <button className="qx-btn qx-btn--sm" onClick={() => verify(r.report_id)}>Verify</button>
                        {v && (v.ok && v.data?.valid
                          ? <span className="qx-pill qx-pill--online">Pass</span>
                          : <span className="qx-pill qx-pill--offline" title={v.data?.reason || v.error || ''}>Fail{v.data?.reason ? `: ${v.data.reason}` : (v.error ? `: ${v.error}` : '')}</span>)}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ── Maintenance ───────────────────────────────────────────

function MaintenanceTab({ call }) {
  const { result, loading, reload } = useKumaRead(() => kuma.listMaintenance(call), [call.orgId])
  const [action, setAction] = useState(null)
  const [form, setForm] = useState({ title: '', minutes: '30' })

  async function run(fn) {
    setAction(null)
    const r = await fn()
    setAction(r)
    if (r.state === 'ok') reload()
  }

  if (loading && !result) return <Loading />
  if (result && !result.ok) return <ResultBanner result={result} />
  const windows = result?.data?.windows || []
  const minutes = parseInt(form.minutes, 10)
  return (
    <div className="qx-stack">
      <ResultBanner result={action} />
      <div className="qx-card">
        <div className="qx-section-title">Open a maintenance window (all monitors)</div>
        <div className="qx-row qx-row--wrap">
          <input className="qx-input qx-input--grow" placeholder="Title" value={form.title}
            onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label="Window title" />
          <input className="qx-input qx-input--narrow" value={form.minutes}
            onChange={(e) => setForm({ ...form, minutes: e.target.value })} aria-label="Minutes" />
          <button className="qx-btn qx-btn--primary" disabled={!form.title.trim() || !(minutes > 0)}
            onClick={() => run(() => kuma.openMaintenance({ title: form.title.trim(), minutes, monitors: 'all' }, call))}>
            Request window
          </button>
        </div>
      </div>
      {!windows.length ? (
        <div className="qx-empty"><p className="qx-empty__title">No maintenance windows</p></div>
      ) : (
        <div className="qx-card">
          <table className="qx-table">
            <thead><tr><th>Title</th><th>Status</th><th>Start</th><th>End</th><th /></tr></thead>
            <tbody>
              {windows.map((w) => (
                <tr key={w.id}>
                  <td>{w.title}</td>
                  <td><span className="qx-pill qx-pill--info">{w.status || (w.active ? 'active' : 'inactive')}</span></td>
                  <td>{w.start || ''}</td><td>{w.end || ''}</td>
                  <td><button className="qx-btn qx-btn--sm" onClick={() => run(() => kuma.endMaintenance(w.id, call))}>End</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ── Workspace ─────────────────────────────────────────────

export default function UptimeKumaWorkspace({ orgId, authFetch, connected, setupSlot, onAddPage, onReconfigure, reloadKey = 0 }) {
  const [activeTab, setActiveTab] = useState('status')
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [live, setLive] = useState(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [refreshKey, setRefreshKey] = useState(0)
  const call = useMemo(() => ({ orgId, authFetch }), [orgId, authFetch])

  const loadStatus = useCallback(async () => {
    setStatusLoading(true)
    setLive(await kuma.liveStatus(call))
    setStatusLoading(false)
  }, [call])

  useEffect(() => { loadStatus() }, [loadStatus, reloadKey])

  const liveData = live?.ok ? live.data : null
  const summary = liveData ? summariseLive(liveData.monitors) : null
  const stale = !!liveData && liveData.source === 'status_page' && isStatusStale(liveData.scannedAt)

  function refresh() {
    loadStatus()
    setRefreshKey((k) => k + 1)
  }

  return (
    <div className="qx-view kuma-ws">
      <div className="wazuh-v2-layout">
        <div className="wazuh-v2">
          <div className="qx-stack">
            <div className="qx-card qx-card--bar">
              <div className="qx-row qx-row--apart">
                <div className="qx-row qx-row--tight">
                  <strong>Uptime Kuma</strong>
                  {summary ? (
                    <span className={`qx-pill ${summary.down > 0 ? 'qx-pill--offline' : 'qx-pill--online'}`}>
                      {summary.up} up · {summary.down} down
                    </span>
                  ) : (
                    <span className="qx-pill qx-pill--ghost">
                      {statusLoading ? 'loading' : live && !live.ok ? (live.state === 'not_configured' ? 'not connected' : `error${live.status ? ` ${live.status}` : ''}`) : 'no summary'}
                    </span>
                  )}
                  {liveData?.kumaVersion && <span className="qx-pill qx-pill--ghost">Kuma {liveData.kumaVersion}</span>}
                  {stale && (
                    <span className="qx-pill qx-pill--degraded" title="Snapshot older than 10 minutes">
                      stale {liveData.scannedAt ? `since ${new Date(liveData.scannedAt).toLocaleTimeString()}` : '(unknown age)'}
                    </span>
                  )}
                </div>
                <div className="qx-row qx-row--tight">
                  <button className="qx-btn qx-btn--sm" onClick={refresh}>Refresh</button>
                  {!sidebarOpen && <button className="qx-btn qx-btn--sm" onClick={() => setSidebarOpen(true)}>VIGIL</button>}
                </div>
              </div>
            </div>

            <div className="qx-tabs qx-tabs--underline" role="tablist">
              {TABS.map((t) => (
                <button key={t.id} role="tab" aria-selected={activeTab === t.id}
                  className={`qx-tab${activeTab === t.id ? ' qx-tab--active' : ''}`}
                  onClick={() => setActiveTab(t.id)}>{t.label}</button>
              ))}
            </div>

            <div key={`${activeTab}:${refreshKey}`}>
              {activeTab === 'status' && <StatusTab live={live} loading={statusLoading} connected={connected} setupSlot={setupSlot} onAddPage={onAddPage} onReconfigure={onReconfigure} />}
              {activeTab === 'monitors' && <MonitorsTab call={call} />}
              {activeTab === 'incidents' && <IncidentsTab call={call} />}
              {activeTab === 'coverage' && <CoverageTab call={call} />}
              {activeTab === 'reports' && <ReportsTab call={call} />}
              {activeTab === 'maintenance' && <MaintenanceTab call={call} />}
            </div>
          </div>
        </div>
        {sidebarOpen && (
          <aside className="wazuh-sidebar">
            <UptimeKumaChatSidebar orgId={orgId} activeTab={activeTab} summary={summary} onClose={() => setSidebarOpen(false)} />
          </aside>
        )}
      </div>
    </div>
  )
}
