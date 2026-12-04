/**
 * SessionsBoard: QUOXIDENTITY AS-7, the read-only board of the org sessions
 * index, the SAME data `quox sessions` reads (GET /api/v1/sessions on the
 * collector). Header counts, sections, words and glyphs come from
 * src/lib/sessionsBoard.js, a port of the CLI's sessionsOverview.js with a
 * parity test, so the board and the CLI never disagree.
 *
 * Read-only by design: each row offers copy-to-clipboard for the CLI commands
 * that reach it (peek, attach). Nothing here attaches, kills or types into a
 * session from the browser; the keys route is human-admin only and unused here.
 *
 * Lives in the Dev Suite Sessions tab, above the machine register (SessionsPanel).
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { boardModel } from '../../lib/sessionsBoard'

const STATE_PILL = {
  working: 'qx-pill--online',
  waiting: 'qx-pill--warn',
  failing: 'qx-pill--danger',
  resting: 'qx-pill--ghost',
}

const BoardIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 10h18M9 10v10" strokeLinecap="round" />
  </svg>
)

function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h8" strokeLinecap="round" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M5 12l5 5 9-10" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CopyButton({ command, label, testId }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef(null)
  useEffect(() => () => clearTimeout(timer.current), [])
  const onCopy = () => {
    const done = () => {
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1500)
    }
    const p = navigator.clipboard?.writeText(command)
    if (p && typeof p.then === 'function') p.then(done).catch(() => {})
  }
  return (
    <button
      type="button"
      className="qx-btn qx-btn--ghost qx-btn--sm"
      data-testid={testId}
      data-copy-button="true"
      title={command}
      aria-label={`Copy ${command}`}
      onClick={onCopy}
    >
      {copied ? <CheckIcon /> : <CopyIcon />} {copied ? 'Copied' : label}
    </button>
  )
}

const rowStyle = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 8,
  padding: '8px 0',
  borderBottom: '1px solid var(--border, rgba(255,255,255,0.08))',
  minWidth: 0,
}

function BoardRow({ row }) {
  const meta = [
    row.agent ? `agent ${row.agent}` : null,
    row.slot ? `slot ${row.slot}` : null,
    row.host,
    row.lastActive,
    row.unread ? `${row.unread} unread` : null,
    row.reason,
  ].filter(Boolean)
  return (
    <div style={rowStyle} data-testid="sessions-board-row" data-state={row.state}>
      <span className={`qx-pill qx-pill--sm ${STATE_PILL[row.state] || 'qx-pill--ghost'}`} data-testid="sessions-board-state">
        <span aria-hidden="true">{row.glyph}</span> {row.word}
      </span>
      <div style={{ flex: '1 1 200px', minWidth: 0 }}>
        <code className="qx-code" style={{ color: 'var(--text-primary, #fff)', overflowWrap: 'anywhere' }} data-testid="sessions-board-name">{row.name}</code>
        <div style={{ fontSize: 12, color: 'var(--text-primary, #fff)', overflowWrap: 'anywhere', marginTop: 2 }} data-testid="sessions-board-meta">
          {meta.join(' · ')}
        </div>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {row.commands.map((c) => (
          <CopyButton key={c.kind} command={c.command} label={c.label} testId={`sessions-board-copy-${c.kind}`} />
        ))}
        {row.unsafeNote && (
          <span style={{ fontSize: 12, color: 'var(--text-primary, #fff)' }} data-testid="sessions-board-unsafe">{row.unsafeNote}</span>
        )}
      </div>
    </div>
  )
}

/** AS-7 follow-up (owner card b, 2026-11-15): the org index can take several seconds; after this long the grey bar
 * gains a plain line, so a slow load never reads as "no data". */
export const SLOW_AFTER_MS = 5000

export default function SessionsBoard() {
  const [index, setIndex] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [slow, setSlow] = useState(false)
  const connectionIdRef = useRef(0)

  const fetchIndex = useCallback(async () => {
    const currentId = connectionIdRef.current
    try {
      const res = await fetch('/collector/api/v1/sessions')
      const body = await res.json().catch(() => null)
      if (connectionIdRef.current !== currentId) return
      // An error body is not data: only a 2xx with groups is an index.
      if (!res.ok) {
        setError({ status: res.status, message: body?.error || `HTTP ${res.status}` })
        setIndex(null)
      } else if (!body || !Array.isArray(body.groups)) {
        setError({ status: res.status, message: 'unexpected response from the sessions index' })
        setIndex(null)
      } else {
        setIndex(body)
        setError(null)
      }
    } catch (err) {
      if (connectionIdRef.current === currentId) setError({ status: 0, message: err.message })
    } finally {
      if (connectionIdRef.current === currentId) setLoading(false)
    }
  }, [])

  useEffect(() => {
    connectionIdRef.current++
    fetchIndex()
    const interval = setInterval(fetchIndex, 30000) // view refresh only; the index lives on the collector
    return () => {
      connectionIdRef.current++
      clearInterval(interval)
    }
  }, [fetchIndex])

  useEffect(() => {
    if (!loading) { setSlow(false); return undefined }
    const t = setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    return () => clearTimeout(t)
  }, [loading])

  const model = index ? boardModel(index) : null

  return (
    <div className="qx-card" data-testid="sessions-board" style={{ marginBottom: 16, minWidth: 0 }}>
      <div className="qx-row qx-row--apart" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <div className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          {BoardIcon}
          <h3 style={{ margin: 0 }}>Live sessions</h3>
        </div>
        {model && (
          <span style={{ color: 'var(--text-primary, #fff)', fontSize: 13 }} data-testid="sessions-board-header">
            {model.header}
          </span>
        )}
      </div>

      {loading && (
        <div className="qx-skeleton qx-skeleton--line-md" style={{ width: '60%' }} data-testid="sessions-board-loading" />
      )}
      {loading && slow && (
        <div style={{ color: 'var(--text-primary, #fff)', fontSize: 13, marginTop: 8 }} data-testid="sessions-board-slow">
          Still loading: the sessions list can take a few seconds when many sessions are running.
        </div>
      )}

      {!loading && error && (
        <div className="qx-empty" data-testid="sessions-board-error">
          <div className="qx-empty__title">Sessions index unavailable{error.status ? ` (HTTP ${error.status})` : ''}</div>
          <div className="qx-empty__body">{error.message}</div>
        </div>
      )}

      {!loading && model && (
        <>
          {model.sections.length === 0 && (
            <div style={{ color: 'var(--text-primary, #fff)', marginBottom: 8 }} data-testid="sessions-board-empty">
              No live sessions in this org.
            </div>
          )}
          {model.sections.map((sec) => (
            <section key={sec.title} data-testid="sessions-board-section" data-section={sec.title} style={{ marginBottom: 12, minWidth: 0 }}>
              <h4 style={{ margin: '4px 0', color: 'var(--accent, #38bdf8)' }} data-testid="sessions-board-section-title">
                {sec.title} ({sec.rows.length})
              </h4>
              {sec.rows.map((row) => <BoardRow key={row.key} row={row} />)}
            </section>
          ))}
          {model.hiddenConversations > 0 && (
            <div style={{ color: 'var(--text-primary, #fff)', fontSize: 13, marginBottom: 8 }} data-testid="sessions-board-hidden">
              +{model.hiddenConversations} older chats (last 24 h): <code className="qx-code">quox sessions all</code> lists them.
            </div>
          )}
          {model.badSources.length > 0 && (
            <div className="qx-banner qx-banner--warn" style={{ marginBottom: 8 }} data-testid="sessions-board-sources">
              Could not read: {model.badSources.map((s) => `${s.id} (${s.state}${s.note ? `: ${s.note}` : ''})`).join(' · ')}
            </div>
          )}
        </>
      )}

      {/* The Off group is saved conversations on each machine: the browser cannot list them. */}
      <div style={{ color: 'var(--text-primary, #fff)', fontSize: 13, overflowWrap: 'anywhere' }} data-testid="sessions-board-off">
        Closed sessions are saved on each machine, so they are not listed here: run
        {' '}<code className="qx-code">quox sessions</code> on that machine to see them, and
        {' '}<code className="qx-code">quox sessions attach &lt;name&gt;</code> brings one back.
      </div>
    </div>
  )
}
