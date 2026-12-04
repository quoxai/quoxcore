/**
 * QllamaView (/qllama): the dashboard version of the qllama terminal monitor.
 * Part of the paid local-inference plugin (branded QLLAMA); plugin id unchanged.
 *
 * Toolbar (icon, name, host picker, live dot, refresh, agent toggle), then the
 * Ollama panels (throughput, loaded models, slots + spool, stats, recent,
 * installed) and the hardware panels (power, CPU, GPU, memory, temperatures,
 * fans, disk/net, power source, thermal), with the QLLAMA agent docked right.
 *
 * Data: GET /api/v1/llama/{hosts,status} (P2) and /api/v1/llama/hw (the host's
 * own qllama --push feed), all through authFetch. Polling is visibility-aware;
 * the live rings are display only (useQllamaLive).
 */
import { useEffect, useMemo, useState, useCallback } from 'react'
import { useAuth } from '../../contexts/AuthContext'
import { useWorkspace } from '../../contexts/WorkspaceContext'
import { usePluginLicensed, usePluginLicenseDiagnosis } from '../../hooks/usePluginLicensed'
import LicenceGate from '../plugins/LicenceGate'
import PluginLicenseNotice from '../plugins/PluginLicenseNotice'
import { createQllamaClient, NO_HW_FEED_GUIDANCE } from '../../services/qllamaClient'
import { useQllamaLive, POLL_MS } from './useQllamaLive'
import OllamaPanels from './OllamaPanels'
import HardwarePanels from './HardwarePanels'
import QllamaChatSidebar from './QllamaChatSidebar'
import { SparkDefs } from './QllamaWidgets'
import { fmtSeconds } from './lib/telemetry'
import '../../styles/qllama.css'

export const QLLAMA_PLUGIN_ID = 'local-inference'
const STALE_AFTER_S = 120

const QllamaIcon = ({ size = 22 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3" stroke="#38bdf8" strokeWidth="1.6" />
    <path d="M6 15l3-4 3 3 3-5 3 4" stroke="#a855f7" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)
const RefreshIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
  </svg>
)
const ChatIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
  </svg>
)
const ServerIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2" y="3" width="20" height="8" rx="2" /><rect x="2" y="13" width="20" height="8" rx="2" /><path d="M6 7h.01M6 17h.01" />
  </svg>
)

// The view ships in the signed local-inference bundle (LL-7), so it must not pull
// PluginLockedView: that reaches thirdPartyPluginHost and the frame host, which a
// plugin bundle cannot build. Same in-view gate as the GitHub bundle view
// (PluginLicenseNotice); the marketing upsell for an unentitled org is the core
// premium route stub for /qllama, which never imports this file.
function QllamaLocked({ diag }) {
  return <PluginLicenseNotice diag={diag} displayName="QLLAMA" accentColor="#a855f7" />
}

function Toolbar({ hosts, hostId, onHost, live, updatedAt, onRefresh, chatOpen, onChat, statusRow }) {
  const [, force] = useState(0)
  useEffect(() => { const t = setInterval(() => force((n) => n + 1), 1000); return () => clearInterval(t) }, [])
  const ago = updatedAt ? Math.max(0, Math.round((Date.now() - updatedAt) / 1000)) : null
  const reach = statusRow == null ? 'loading' : statusRow.reachable ? 'online' : statusRow.error?.code === 'engine_not_probed' ? 'idle' : 'offline'
  return (
    <header className="qx-card qx-card--compact qllama-toolbar" data-testid="qllama-toolbar">
      <div className="qx-row qx-row--apart qx-row--wrap">
        <div className="qx-row qx-row--tight">
          <QllamaIcon />
          <div className="qx-stack" style={{ gap: 0 }}>
            <span className="qllama-title">QLLAMA</span>
            <span className="qllama-note">Local inference monitor</span>
          </div>
        </div>
        <div className="qx-row qx-row--tight qx-row--wrap">
          <label className="qx-row qx-row--tight">
            <span className={`qx-dot qx-dot--${reach}`} aria-hidden="true" />
            <span className="sr-only">Host</span>
            <select className="qx-select qx-select--auto" value={hostId || ''} onChange={(e) => onHost(e.target.value)} aria-label="Host" data-testid="qllama-host-picker">
              {hosts.map((h) => <option key={h.id} value={h.id}>{h.name || h.id} · {h.engine}</option>)}
            </select>
          </label>
          {statusRow?.ollama_version && <span className="qx-chip qx-chip--xs qx-chip--static">Ollama {statusRow.ollama_version}</span>}
          <span className={`qx-pill qx-pill--sm ${live ? 'qx-pill--online' : 'qx-pill--ghost'}`} data-testid="qllama-live">
            <span className={`qx-dot qx-dot--sm ${live ? 'qx-dot--online' : 'qx-dot--idle'}`} aria-hidden="true" />
            {live ? `Live · every ${POLL_MS / 1000}s` : 'Paused (tab hidden)'}
          </span>
          <span className="qllama-note">{ago == null ? 'reading…' : `updated ${ago}s ago`}</span>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={onRefresh} data-testid="qllama-refresh"><RefreshIcon />Refresh</button>
          <button type="button" className="qx-btn qx-btn--ghost qx-btn--sm" onClick={onChat} aria-pressed={chatOpen}><ChatIcon />{chatOpen ? 'Hide QLLAMA' : 'Ask QLLAMA'}</button>
        </div>
      </div>
    </header>
  )
}

function HwEmpty({ hw }) {
  return (
    <div className="qx-card qx-card--compact" data-testid="qllama-hw-empty">
      <div className="qx-empty">
        <div className="qx-empty__icon"><ServerIcon /></div>
        <div className="qx-empty__title">{NO_HW_FEED_GUIDANCE}</div>
        <div className="qx-empty__body">
          {hw?.reason === 'route_absent'
            ? 'This dashboard cannot read hardware telemetry yet. Once it can, power, heat, memory and throughput appear here as soon as the host pushes.'
            : 'The host has never pushed telemetry. Start qllama with --push on that machine and this panel fills within a minute.'}
        </div>
        <code className="qllama-mono">qllama --push</code>
      </div>
    </div>
  )
}

function Body({ client }) {
  const [hostsState, setHostsState] = useState({ loading: true, error: null, hosts: [] })
  const [hostId, setHostId] = useState(null)
  const [chatCollapsed, setChatCollapsed] = useState(false)

  const loadHosts = useCallback(async () => {
    try {
      const r = await client.hosts()
      const hosts = Array.isArray(r?.hosts) ? r.hosts : []
      setHostsState({ loading: false, error: null, hosts })
      setHostId((cur) => (cur && hosts.some((h) => h.id === cur) ? cur : (hosts[0]?.id || null)))
    } catch (err) {
      setHostsState({ loading: false, error: err, hosts: [] })
    }
  }, [client])
  useEffect(() => { loadHosts() }, [loadHosts])

  const live = useQllamaLive(client, hostId)
  const host = hostsState.hosts.find((h) => h.id === hostId) || null
  const snapshot = live.hw?.available ? live.hw.latest : null
  const history = live.hw?.history || []

  const refresh = useCallback(() => { loadHosts(); live.refresh() }, [loadHosts, live])

  let content
  if (hostsState.loading) {
    content = (
      <div className="qx-stack" data-testid="qllama-loading">
        <div className="qx-skeleton qx-skeleton--block" />
        <div className="qx-skeleton qx-skeleton--line-lg" />
        <div className="qx-skeleton qx-skeleton--line-md" />
      </div>
    )
  } else if (hostsState.error) {
    content = (
      <div className="qx-banner qx-banner--error" role="alert" data-testid="qllama-hosts-error">
        <span className="qx-banner__title">Could not list your inference hosts.</span>
        <span>{hostsState.error.message} (HTTP {hostsState.error.status ?? 'n/a'})</span>
      </div>
    )
  } else if (!hostsState.hosts.length) {
    content = (
      <div className="qx-card qx-card--compact" data-testid="qllama-no-hosts">
        <div className="qx-empty">
          <div className="qx-empty__icon"><ServerIcon /></div>
          <div className="qx-empty__title">No local inference hosts in this org yet</div>
          <div className="qx-empty__body">Add an Ollama server to the vault (Settings, Local Inference), or ask QLLAMA to walk you through it.</div>
        </div>
      </div>
    )
  } else {
    const stale = snapshot && typeof live.hw?.age_s === 'number' && live.hw.age_s > STALE_AFTER_S
    content = (
      <div className="qx-stack">
        {live.statusError && (
          <div className="qx-banner qx-banner--error" role="alert">
            <span className="qx-banner__title">Status probe failed.</span>
            <span>{live.statusError.message} (HTTP {live.statusError.status ?? 'n/a'})</span>
          </div>
        )}
        {live.status?.error && live.status.error.code !== 'partial' && (
          <div className={`qx-banner ${live.status.error.code === 'engine_not_probed' ? 'qx-banner--info' : 'qx-banner--warn'}`} role="status" data-testid="qllama-host-error">
            <span className="qx-banner__title">{live.status.error.code === 'engine_not_probed' ? 'Listed, not measured.' : 'Host not answering.'}</span>
            <span>{live.status.error.message}</span>
          </div>
        )}
        {stale && (
          <div className="qx-banner qx-banner--warn" role="status" data-testid="qllama-stale">
            <span className="qx-banner__title">Hardware feed is stale.</span>
            <span>Last push {fmtSeconds(live.hw.age_s)} ago; the numbers below are from then.</span>
          </div>
        )}
        {live.loading ? (
          <div className="qx-stack"><div className="qx-skeleton qx-skeleton--block" /><div className="qx-skeleton qx-skeleton--line-md" /></div>
        ) : (
          <>
            <OllamaPanels status={live.status} snapshot={snapshot} history={history} live={live.rings} />
            <div className="qx-section-title">
              Hardware{snapshot ? ` · ${snapshot.host?.chip || snapshot.hw?.chip || ''}${snapshot.host?.hw_source ? ` · ${snapshot.host.hw_source}` : ''}${snapshot.qllama ? ` · qllama ${snapshot.qllama}` : ''}` : ''}
            </div>
            {live.hwError ? (
              <div className="qx-banner qx-banner--error" role="alert" data-testid="qllama-hw-error">
                <span className="qx-banner__title">Hardware feed could not be read.</span>
                <span>{live.hwError.message} (HTTP {live.hwError.status ?? 'n/a'})</span>
              </div>
            ) : snapshot ? (
              <HardwarePanels snapshot={snapshot} history={history} live={live.rings} />
            ) : (
              <HwEmpty hw={live.hw} />
            )}
          </>
        )}
      </div>
    )
  }

  return (
    <>
      <Toolbar
        hosts={hostsState.hosts}
        hostId={hostId}
        onHost={setHostId}
        live={live.live}
        updatedAt={live.updatedAt}
        onRefresh={refresh}
        chatOpen={!chatCollapsed}
        onChat={() => setChatCollapsed((c) => !c)}
        statusRow={live.status}
      />
      <div className="qllama-shell" data-docked={chatCollapsed ? 'false' : 'true'}>
        <div className="qx-scroll-pane qllama-main">{content}</div>
        <aside className="qllama-agent">
          <QllamaChatSidebar
            host={host}
            status={live.status}
            snapshot={snapshot}
            collapsed={chatCollapsed}
            onToggle={() => setChatCollapsed((c) => !c)}
          />
        </aside>
      </div>
    </>
  )
}

export default function QllamaView() {
  const licensed = usePluginLicensed(QLLAMA_PLUGIN_ID)
  const diag = usePluginLicenseDiagnosis(QLLAMA_PLUGIN_ID)
  const { authFetch } = useAuth()
  const { currentOrg } = useWorkspace() || {}
  const client = useMemo(() => (authFetch ? createQllamaClient(authFetch) : null), [authFetch])

  if (!licensed) return <LicenceGate diag={diag} displayName="QLLAMA" locked={<QllamaLocked diag={diag} />} />

  return (
    <div className="qx-view qllama-view" data-testid="qllama-view">
      <SparkDefs />
      {client ? <Body key={currentOrg?.id || 'org'} client={client} /> : null}
    </div>
  )
}
