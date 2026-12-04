/**
 * BastionTerminalTab: the Bastion page's terminal tab (DEVSUITE-TERMINAL P11).
 *
 *   Fleet        the Quox CLI fleet-watch app (/terminal/quox-cli/ws?app=fleet-watch). If the socket is refused, the
 *                user is told it opens to builders when the sandboxed terminal ships.
 *   SSH to host  owner/admin only: a mode=ssh session to a host from the panel's own host list, recorded (output only).
 *   Recordings   the shell recordings the user may read, each with a read-only replay.
 *
 * Replaces the old tab, which opened SSH to the jump host and auto-typed the retired Bastion TUI command. TerminalEmbed is
 * imported unchanged.
 */
import { useState, useMemo, useCallback, useEffect } from 'react'
import TerminalEmbed from '../terminal/TerminalEmbed'
import CastReplay from './CastReplay'
import {
  buildFleetWatchWsUrl, buildSshWsUrl, canOpenSsh, fleetRefused, FLEET_REFUSED_MESSAGE, RECORDINGS_PATH,
  recordingPath, parseCast, formatBytes, recordingTitle,
} from './bastionTerminalModel'

const FleetIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <rect x="3" y="4" width="18" height="6" rx="1" /><rect x="3" y="14" width="18" height="6" rx="1" /><path d="M7 7h.01M7 17h.01" />
  </svg>
)
const SshIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M4 17l6-5-6-5" /><path d="M12 19h8" />
  </svg>
)
const RecordIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3" fill="currentColor" />
  </svg>
)
const PlugIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4" />
  </svg>
)
const CloseIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M18 6L6 18M6 6l12 12" />
  </svg>
)
const RefreshIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" />
  </svg>
)
const PlayIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4v16l13-8z" /></svg>
)

function stamp(ms) {
  if (!ms) return '-'
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? '-' : d.toLocaleString()
}

function FleetView({ visible, loc }) {
  const [everConnected, setEverConnected] = useState(false)
  const [refused, setRefused] = useState(false)
  const [key, setKey] = useState(0)
  const wsUrl = useMemo(() => buildFleetWatchWsUrl(loc), [loc])

  const retry = () => { setRefused(false); setEverConnected(false); setKey((k) => k + 1) }

  if (refused) {
    return (
      <div className="qx-stack">
        <div className="qx-banner qx-banner--info">{FLEET_REFUSED_MESSAGE}</div>
        <div className="qx-row">
          <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={retry}><RefreshIcon /> Try again</button>
        </div>
      </div>
    )
  }
  return (
    <div className="bastion-cli-terminal">
      <TerminalEmbed
        key={key}
        wsUrl={wsUrl}
        visible={visible}
        onConnect={() => setEverConnected(true)}
        onDisconnect={() => { if (fleetRefused({ everConnected })) setRefused(true) }}
        className="bastion-cli-embed"
      />
    </div>
  )
}

function SshView({ visible, loc, hosts }) {
  const [picked, setPicked] = useState('')
  const [open, setOpen] = useState(null) // { hostId, key }
  const connect = () => { if (picked) setOpen((o) => ({ hostId: picked, key: (o?.key || 0) + 1 })) }
  const wsUrl = useMemo(() => (open ? buildSshWsUrl(loc, open.hostId) : null), [open, loc])

  return (
    <div className="qx-stack">
      <div className="qx-row">
        <label className="qx-field">
          <span className="qx-field__label">Host</span>
          <select className="qx-select qx-select--auto" value={picked} onChange={(e) => setPicked(e.target.value)}>
            <option value="">Choose a host</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>{h.id}{h.group ? ` (${h.group})` : ''}</option>
            ))}
          </select>
        </label>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--primary" onClick={connect} disabled={!picked}>
          <PlugIcon /> Connect
        </button>
        {open && (
          <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={() => setOpen(null)}>
            <CloseIcon /> Disconnect
          </button>
        )}
      </div>
      <div className="qx-field__hint">
        SSH sessions opened here are recorded: output only (never keystrokes), secrets redacted, kept 30 days.
      </div>
      {open && (
        <div className="bastion-cli-terminal">
          <TerminalEmbed key={`${open.hostId}-${open.key}`} wsUrl={wsUrl} visible={visible} className="bastion-cli-embed" />
        </div>
      )}
    </div>
  )
}

function RecordingsView({ authFetch }) {
  const [state, setState] = useState({ loading: true, error: null, recordings: [] })
  const [replay, setReplay] = useState(null) // { rec, cast, error, loading }

  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }))
    try {
      const res = await authFetch(RECORDINGS_PATH)
      if (!res.ok) {
        let msg = ''
        try { msg = (await res.json())?.error || '' } catch { /* not JSON */ }
        setState({ loading: false, error: `HTTP ${res.status}${msg ? ` ${msg}` : ''}`, recordings: [] })
        return
      }
      const body = await res.json()
      setState({ loading: false, error: null, recordings: Array.isArray(body?.recordings) ? body.recordings : [] })
    } catch (err) {
      setState({ loading: false, error: err?.message || 'Request failed', recordings: [] })
    }
  }, [authFetch])

  useEffect(() => { load() }, [load])

  const openReplay = async (rec) => {
    setReplay({ rec, cast: null, error: null, loading: true })
    try {
      const res = await authFetch(recordingPath(rec.id))
      if (!res.ok) { setReplay({ rec, cast: null, error: `HTTP ${res.status}`, loading: false }); return }
      setReplay({ rec, cast: parseCast(await res.text()), error: null, loading: false })
    } catch (err) {
      setReplay({ rec, cast: null, error: err?.message || 'Request failed', loading: false })
    }
  }

  return (
    <div className="qx-stack">
      <div className="qx-row">
        <span className="qx-field__hint">Shell sessions record their output only, with secrets redacted, for 30 days. SSH sessions: you see your own, owners and admins see the org&apos;s. Local host shells: owners only.</span>
        <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={load}><RefreshIcon /> Refresh</button>
      </div>
      {state.loading && <div className="qx-spinner" aria-label="Loading recordings" />}
      {!state.loading && state.error && <div className="qx-banner qx-banner--error">Could not load recordings: {state.error}</div>}
      {!state.loading && !state.error && state.recordings.length === 0 && (
        <div className="qx-empty">
          <div className="qx-empty__title">No recordings yet</div>
          <div className="qx-empty__body">SSH and shell sessions opened from the dashboard appear here.</div>
        </div>
      )}
      {!state.loading && !state.error && state.recordings.length > 0 && (
        <table className="qx-table qx-table--dense">
          <thead>
            <tr><th>Session</th><th>Started</th><th>User</th><th>Size</th><th /></tr>
          </thead>
          <tbody>
            {state.recordings.map((r) => (
              <tr key={r.id} className={replay?.rec?.id === r.id ? 'qx-table__row--active' : undefined}>
                <td>
                  {recordingTitle(r)}
                  {!r.endedAt && <span className="qx-pill"> live</span>}
                  {r.truncated && <span className="qx-pill"> truncated</span>}
                </td>
                <td>{stamp(r.startedAt)}</td>
                <td>{r.userId || '-'}</td>
                <td>{formatBytes(r.bytes)}</td>
                <td>
                  <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={() => openReplay(r)}>
                    <PlayIcon /> Replay
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {replay?.loading && <div className="qx-spinner" aria-label="Loading recording" />}
      {replay?.error && <div className="qx-banner qx-banner--error">Could not load the recording: {replay.error}</div>}
      {replay?.cast && (
        <CastReplay cast={replay.cast} title={`${recordingTitle(replay.rec)}, ${stamp(replay.rec.startedAt)}`} truncated={!!replay.rec.truncated} />
      )}
    </div>
  )
}

export default function BastionTerminalTab({ active = false, hosts = [], role = null, authFetch }) {
  const [view, setView] = useState('fleet')
  const [mounted, setMounted] = useState({ fleet: false, ssh: false })
  const sshAllowed = canOpenSsh(role)
  const loc = useMemo(() => ({ protocol: window.location.protocol, host: window.location.host }), [])

  // Mount each terminal on first visit and keep it alive after, so switching views keeps the session.
  useEffect(() => {
    if (active && (view === 'fleet' || view === 'ssh')) setMounted((m) => (m[view] ? m : { ...m, [view]: true }))
  }, [active, view])

  const seg = (id, label, Icon) => (
    <button
      type="button"
      className={`qx-seg__btn${view === id ? ' qx-seg__btn--active' : ''}`}
      onClick={() => setView(id)}
      aria-pressed={view === id}
    >
      <Icon /> {label}
    </button>
  )

  return (
    <div className="qx-stack">
      <div className="bastion-cli-header">
        <div className="qx-seg" role="group" aria-label="Terminal views">
          {seg('fleet', 'Fleet', FleetIcon)}
          {sshAllowed && seg('ssh', 'SSH to host', SshIcon)}
          {seg('recordings', 'Recordings', RecordIcon)}
        </div>
      </div>
      {mounted.fleet && (
        <div style={{ display: view === 'fleet' ? 'block' : 'none' }}>
          <FleetView visible={active && view === 'fleet'} loc={loc} />
        </div>
      )}
      {sshAllowed && mounted.ssh && (
        <div style={{ display: view === 'ssh' ? 'block' : 'none' }}>
          <SshView visible={active && view === 'ssh'} loc={loc} hosts={hosts} />
        </div>
      )}
      {view === 'recordings' && <RecordingsView authFetch={authFetch} />}
    </div>
  )
}
