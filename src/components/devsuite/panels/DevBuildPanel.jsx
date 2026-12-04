/**
 * DevBuildPanel — capability panel for dev.build (DEVSUITE-BUILD step 3:
 * the QuoxBuild per-server build queue window).
 *
 * Data (all reads are daemon state and Postgres/SQLite, never an LLM —
 * token-discipline law):
 *   GET  /collector/api/v1/dev-build/:hostId/status   live executor state
 *   GET  /collector/api/v1/dev-build/:hostId/targets  pre-registered targets
 *   GET  /collector/api/v1/build-receipts?host=       durable history (mirror)
 * Action:
 *   POST /collector/api/v1/dev-build/:hostId/dispatch {target, msg?} — the
 *   body names a pre-registered target; the collector signs the envelope
 *   and the host-side executor does the rest. The terminal label on the
 *   receipt is derived server-side from the authenticated caller.
 *
 * Live queue (DEVSUITE-TERMINAL P12, mirrors `quox build queue`):
 *   GET  /collector/api/v1/build-queue/live  this instance's local build
 *   daemon, read from its status mirror: what is building now and for how
 *   long, what is queued, and honest not-reporting / stale states. Polled
 *   only while the page is visible; an operator admin/owner route, so any
 *   other caller gets one quiet note and no further requests.
 */

import { useState, useEffect, useCallback } from 'react'

const OUTCOME_PILL = {
  ok: 'qx-pill--online',
  FAIL: 'qx-pill--warn',
  UNVERIFIED: 'qx-pill--degraded',
  INTERRUPTED: 'qx-pill--ghost',
}

function PlayIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <polygon points="6 4 20 12 6 20 6 4" />
    </svg>
  )
}

function RefreshIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  )
}

/**
 * The receipt `terminal` field is a free-text label with no agreed shape, so
 * it holds whatever the requester wrote. In practice it holds three things:
 *
 *   "T4"                                    from the CLI (useful)
 *   "dashboard:01KKNKG580E967VC6YKAFWRT27"  from dashboard-initiated builds
 *   "dashboard:01KKN...,dashboard:01KKN..." when the queue COALESCED two
 *                                           requests inside its 3s window
 *
 * The third is real information (two people asked for the same build and got
 * one) rendered as noise: the identical id printed twice, comma-joined, wider
 * than every other column on the row. A raw ULID also tells a reader nothing
 * they can act on.
 *
 * Normalise for display only. The stored value is left exactly as it is,
 * because it is evidence.
 */
function terminalLabel(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const parts = [...new Set(raw.split(',').map((p) => p.trim()).filter(Boolean))];
  if (parts.length === 0) return null;
  const pretty = (p) => (p.startsWith('dashboard:') ? 'dashboard' : p);
  const first = pretty(parts[0]);
  // More than one DISTINCT requester means the queue coalesced them, which is
  // worth saying in words rather than making the reader diff two ULIDs.
  return parts.length > 1 ? `${first} +${parts.length - 1} coalesced` : first;
}

function agoLabel(iso) {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

function elapsedLabel(sec) {
  const n = Number(sec)
  if (sec === null || sec === undefined || !Number.isFinite(n)) return ''
  const s = Math.max(0, Math.floor(n))
  const m = Math.floor(s / 60)
  if (m === 0) return `${s}s`
  const h = Math.floor(m / 60)
  return h > 0 ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${m}m ${String(s % 60).padStart(2, '0')}s`
}

const LIVE_POLL_MS = 5000

function pageVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

/**
 * The live local build queue: polls while the page is visible, stops when it
 * is hidden, and stops for good once the route refuses this caller.
 */
function useLiveBuildQueue() {
  const [live, setLive] = useState(null)
  const [refused, setRefused] = useState(null)
  const [visible, setVisible] = useState(pageVisible)

  useEffect(() => {
    const onVis = () => setVisible(pageVisible())
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  const loadLive = useCallback(async () => {
    try {
      const res = await fetch('/collector/api/v1/build-queue/live')
      const data = await res.json().catch(() => ({}))
      if (res.status === 401 || res.status === 403) {
        setRefused(data.error || 'The live build queue is for an admin or owner of the operator organisation.')
        return
      }
      if (!res.ok) {
        setLive({ reporting: false, state: 'unavailable', message: data.error || `Live queue unavailable (${res.status}).` })
        return
      }
      setLive(data)
    } catch (e) {
      setLive({ reporting: false, state: 'unavailable', message: `Live queue unavailable: ${e.message}` })
    }
  }, [])

  useEffect(() => {
    if (!visible || refused) return undefined
    loadLive()
    const t = setInterval(loadLive, LIVE_POLL_MS)
    return () => clearInterval(t)
  }, [visible, refused, loadLive])

  return { live, refused }
}

function LiveQueueSection({ live, refused }) {
  let body
  if (refused) {
    body = <div className="capability-panel-row qx-hint qx-hint--sm" data-testid="dev-build-live-refused">{refused}</div>
  } else if (live === null) {
    body = <div className="capability-panel-row qx-hint qx-hint--sm">Reading the build daemon…</div>
  } else if (live.reporting !== true) {
    body = (
      <div className="capability-panel-row" data-testid="dev-build-live-not-reporting">
        <span className="qx-pill qx-pill--sm qx-pill--warn">{live.state === 'not_reporting' ? 'not reporting' : (live.state || 'unavailable').replace(/_/g, ' ')}</span>
        <span className="qx-hint qx-hint--sm">{live.message || 'The build daemon is not reporting.'}</span>
      </div>
    )
  } else {
    const c = live.state === 'building' ? live.current : null
    const queue = Array.isArray(live.queue) ? live.queue : []
    const batch = Array.isArray(live.in_batch) ? live.in_batch : []
    const statePill = live.state === 'building' ? 'qx-pill--info' : live.state === 'idle' ? 'qx-pill--ghost' : 'qx-pill--warn'
    body = (
      <>
        <div className="capability-panel-row">
          <span className={`qx-pill qx-pill--sm ${statePill}`} data-testid="dev-build-live-state">
            {live.state}{live.state === 'idle' && live.last_outcome ? ` · last ${live.last_outcome}` : ''}
          </span>
          {live.stale && <span className="qx-pill qx-pill--sm qx-pill--warn">stale</span>}
          {live.host && <span className="qx-hint qx-hint--sm">{live.host}</span>}
        </div>
        {(live.stale || (live.state === 'stopped' && live.message)) && (
          <div className="capability-panel-row qx-hint qx-hint--warn" data-testid={live.stale ? 'dev-build-live-stale' : 'dev-build-live-stopped'}>
            {live.message || `Last heartbeat ${live.heartbeat_age_seconds ?? '?'}s ago, so this may not be live.`}
          </div>
        )}
        {c && (
          <div className="capability-panel-row" data-testid="dev-build-live-current">
            <span className="qx-pill qx-pill--sm qx-pill--info">building</span>
            <code className="qx-code">{c.target}</code>
            <span className="qx-hint qx-hint--sm">for {elapsedLabel(c.elapsed_seconds)}</span>
            {Array.isArray(c.terminals) && c.terminals.length > 0 && (
              <span className="qx-hint qx-hint--sm">from {c.terminals.join(' ')}</span>
            )}
            {(c.stream || c.phase) && (
              <span className="qx-pill qx-pill--sm qx-pill--ghost">{[c.stream, c.phase].filter(Boolean).join('/')}</span>
            )}
            {c.msg && <span className="qx-hint qx-hint--sm">{c.msg}</span>}
          </div>
        )}
        {batch.length > 0 && (
          <div className="capability-panel-row qx-hint qx-hint--sm" data-testid="dev-build-live-batch">
            next in this run: {batch.join(', ')}
          </div>
        )}
        {queue.length === 0 ? (
          <div className="capability-panel-row qx-hint qx-hint--sm" data-testid="dev-build-live-empty">Nothing queued.</div>
        ) : queue.map((q, i) => (
          <div className="capability-panel-row" data-testid={`dev-build-live-queued-${i}`} key={`${q.target}-${i}`}>
            <span className="qx-pill qx-pill--sm qx-pill--ghost">queued</span>
            <code className="qx-code">{q.target}</code>
            <span className="qx-hint qx-hint--sm">from {q.terminal || 'anon'}</span>
            {(q.stream || q.phase) && (
              <span className="qx-pill qx-pill--sm qx-pill--ghost">{[q.stream, q.phase].filter(Boolean).join('/')}</span>
            )}
            {q.not_before && <span className="qx-hint qx-hint--sm" title={q.not_before}>not before {new Date(q.not_before).toLocaleTimeString()}</span>}
            {q.msg && <span className="qx-hint qx-hint--sm">{q.msg}</span>}
          </div>
        ))}
      </>
    )
  }
  return (
    <div data-testid="dev-build-live">
      <div className="capability-panel-label">Live queue</div>
      {body}
    </div>
  )
}

export default function DevBuildPanel({ server }) {
  const hostId = server?.host_id
  const receiptHost = server?.hostname || server?.host_id
  const [status, setStatus] = useState(null)
  const [targets, setTargets] = useState(null)
  const [receipts, setReceipts] = useState([])
  const [error, setError] = useState(null)
  const [dispatching, setDispatching] = useState(null)
  const [dispatchNote, setDispatchNote] = useState(null)
  const { live, refused } = useLiveBuildQueue()

  const load = useCallback(async () => {
    if (!hostId) return
    try {
      setError(null)
      const [stRes, tgRes] = await Promise.all([
        fetch(`/collector/api/v1/dev-build/${encodeURIComponent(hostId)}/status`),
        fetch(`/collector/api/v1/dev-build/${encodeURIComponent(hostId)}/targets`),
      ])
      if (!stRes.ok) throw new Error(`status failed (${stRes.status})`)
      if (!tgRes.ok) throw new Error(`targets failed (${tgRes.status})`)
      setStatus(await stRes.json())
      const tg = await tgRes.json()
      setTargets(Array.isArray(tg.targets) ? tg.targets : [])
    } catch (e) {
      setError(e.message)
      return
    }
    // History is the durable mirror; a receipts failure degrades the view
    // (live state still renders), it never blanks the panel.
    try {
      const res = await fetch(`/collector/api/v1/build-receipts?host=${encodeURIComponent(receiptHost)}&limit=10`)
      if (res.ok) {
        const data = await res.json()
        setReceipts(Array.isArray(data.receipts) ? data.receipts : [])
      }
    } catch {
      setReceipts([])
    }
  }, [hostId, receiptHost])

  useEffect(() => { load() }, [load])

  // BUNDLE POLISH B: follow a build while it runs, instead of going silent.
  //
  // Dispatching printed "<target> queued (coalesces within the queue window)"
  // and then nothing ever moved again until the user pressed Refresh. A build
  // takes minutes, so the panel's most common state was a stale snapshot of a
  // system that was actively working, and the honest CLI-side signal
  // (queued is not built) had no counterpart here.
  //
  // Poll only WHILE something is building, and stop when it is not: an idle
  // panel must not sit on a timer forever, and this is a per-host request.
  useEffect(() => {
    if (!status?.building) return undefined
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [status?.building, load])

  const onDispatch = useCallback(async (targetName) => {
    setDispatchNote(null)
    setDispatching(targetName)
    try {
      const res = await fetch(`/collector/api/v1/dev-build/${encodeURIComponent(hostId)}/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: targetName, msg: 'dispatched from hub panel' }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `dispatch failed (${res.status})`)
      // "queued" is the honest word for what just happened, and it is NOT
       // "built". The polling effect above takes over from here and the pill
       // row shows what the queue is actually doing.
      setDispatchNote({ ok: true, text: `${targetName} queued. Watching the queue…`, target: targetName })
      // Give the executor a moment to pick the run up, then refresh.
      setTimeout(load, 2500)
    } catch (e) {
      setDispatchNote({ ok: false, text: e.message })
    } finally {
      setDispatching(null)
    }
  }, [hostId, load])

  // The local live queue is independent of the remote dev-build executor, so it renders even when that
  // call fails or is still loading. The shared key keeps it mounted (and its rows in place) across those states.
  if (error) {
    return (
      <div className="capability-panel-dev-build" data-testid="capability-panel-dev-build">
        <div className="capability-panel-row" data-testid="dev-build-error">Build queue unavailable: {error}</div>
        <LiveQueueSection key="live-queue" live={live} refused={refused} />
      </div>
    )
  }
  if (status === null || targets === null) {
    return (
      <div className="capability-panel-dev-build" data-testid="capability-panel-dev-build">
        <div className="capability-panel-row" data-testid="dev-build-loading">Loading build queue…</div>
        <LiveQueueSection key="live-queue" live={live} refused={refused} />
      </div>
    )
  }

  const prereqs = status.prereqs || {}
  const lastOutcomes = status.last_outcomes || {}

  return (
    <div className="capability-panel-dev-build" data-testid="capability-panel-dev-build">
      <div className="capability-panel-row">
        <span className={`qx-pill qx-pill--sm ${status.ready ? 'qx-pill--online' : 'qx-pill--warn'}`}>
          {status.ready ? 'ready' : 'degraded'}
        </span>
        {status.building
          ? <span className="qx-pill qx-pill--sm qx-pill--info">building: {status.building}</span>
          : <span className="qx-pill qx-pill--sm qx-pill--ghost">idle</span>}
        <span className="qx-hint qx-hint--sm">
          {status.target_count || 0} registered targets
        </span>
        <button type="button" className="qx-btn qx-btn--sm" data-testid="dev-build-refresh" onClick={load}>
          <RefreshIcon /> Refresh
        </button>
      </div>

      {!status.ready && (
        <div className="capability-panel-row qx-hint qx-hint--warn" data-testid="dev-build-degraded">
          {prereqs.config_error || 'No build-targets.yaml registered on this host. `quox dev enable` provisions it.'}
        </div>
      )}
      {Array.isArray(prereqs.missing_workdirs) && prereqs.missing_workdirs.length > 0 && (
        <div className="capability-panel-row qx-hint qx-hint--warn">
          missing workdirs: {prereqs.missing_workdirs.join(', ')}
        </div>
      )}

      {dispatchNote && (
        <div data-testid="dev-build-dispatch-note"
             className={`capability-panel-row qx-hint ${dispatchNote.ok ? '' : 'qx-hint--warn'}`}>
          {/*
            Once the queue reports an outcome for the target we dispatched, say
            THAT instead of still saying "queued". A note frozen on the word
            queued while the receipt below already reads FAIL is the panel
            disagreeing with itself.
          */}
          {dispatchNote.ok && dispatchNote.target && lastOutcomes[dispatchNote.target]
            ? `${dispatchNote.target}: ${lastOutcomes[dispatchNote.target]}`
            : dispatchNote.text}
        </div>
      )}

      {targets.length === 0 ? (
        <div className="capability-panel-row" data-testid="dev-build-no-targets">No pre-registered targets on this host.</div>
      ) : targets.map((t) => {
        const outcome = lastOutcomes[t.name]
        return (
          <div className="capability-panel-row" data-testid={`dev-build-target-${t.name}`} key={t.name}
              >
            <code className="qx-code">{t.name}</code>
            {t.composite && t.composite.length > 0
              ? <span className="qx-pill qx-pill--sm qx-pill--ghost">→ {t.composite.join(' + ')}</span>
              : <span className="qx-hint qx-hint--sm">{t.steps} steps · {t.verify_count} probes</span>}
            {outcome && <span className={`qx-pill qx-pill--sm ${OUTCOME_PILL[outcome] || 'qx-pill--ghost'}`}>{outcome}</span>}
            <button
              type="button"
              className="qx-btn qx-btn--sm"
              data-testid={`dev-build-dispatch-${t.name}`}
              disabled={!status.ready || dispatching === t.name}
              onClick={() => onDispatch(t.name)}
            >
              <PlayIcon /> {dispatching === t.name ? 'Queuing…' : 'Build'}
            </button>
          </div>
        )
      })}

      <LiveQueueSection key="live-queue" live={live} refused={refused} />

      {receipts.length > 0 && (
        <>
          <div className="capability-panel-label">Recent receipts</div>
          {receipts.map((r) => (
            <div className="capability-panel-row" data-testid={`dev-build-receipt-${r.id}`} key={r.id}
                >
              <span className={`qx-pill qx-pill--sm ${OUTCOME_PILL[r.result] || 'qx-pill--ghost'}`}>{r.result}</span>
              <code className="qx-code">{r.target}</code>
              {terminalLabel(r.terminal) && <span className="qx-hint qx-hint--sm" title={r.terminal}>{terminalLabel(r.terminal)}</span>}
              {(r.stream || r.phase) && (
                <span className="qx-pill qx-pill--sm qx-pill--ghost">{[r.stream, r.phase].filter(Boolean).join('/')}</span>
              )}
              {Number.isFinite(r.duration_seconds) && r.duration_seconds !== null && (
                <span className="qx-hint qx-hint--sm">{r.duration_seconds}s</span>
              )}
              <span className="qx-hint qx-hint--sm">{agoLabel(r.created_at)}</span>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
