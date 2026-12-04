/**
 * LoopTimeline: the live event timeline of a loop-mode objective, the dashboard mirror of
 * `quox loop watch <id>` (DEVSUITE-TERMINAL P12). Same stream, same words; logic in ./loopTimeline.js.
 *
 * Follows the newest event until the user scrolls up, then holds still and offers a jump pill.
 * Stops streaming when the tab is hidden or the loop has ended. Receipts show as short hashes that
 * open WARD filtered to that envelope (/ward?source_id=<envelope_id>).
 *
 * Composition only: qx-log-stream / qx-log-line / qx-pill, no bespoke CSS.
 */

import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  emptyTimeline, applyLoopEvents, timelineRows,
  followReducer, initialFollow, createLoopStream,
} from './loopTimeline.js'

const LEVEL = { ok: 'ok', fail: 'error', warn: 'warn', busy: 'info' }
const STATUS_PILL = {
  live: ['qx-pill--ok', 'live'],
  reconnecting: ['qx-pill--warn', 'reconnecting'],
  paused: ['', 'paused while hidden'],
  ended: ['', 'ended'],
  lost: ['qx-pill--danger', 'connection lost'],
  refused: ['qx-pill--danger', 'refused'],
  idle: ['', 'connecting'],
}

function timeOf(at) {
  if (!at) return ''
  const d = new Date(at)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function Receipt({ receipt }) {
  if (!receipt) return null
  const witnessed = receipt.status === 'WITNESSED'
  return (
    <Link
      to={`/ward?source_id=${encodeURIComponent(receipt.id)}`}
      className={`qx-pill qx-pill--sm ${witnessed ? 'qx-pill--ok' : 'qx-pill--warn'}`}
      title={`Receipt ${receipt.id}: ${receipt.status}. Open in WARD.`}
      data-testid="loop-timeline-receipt"
      style={{ marginLeft: 8 }}
    >
      <code className="qx-code">{receipt.short}</code>&nbsp;{witnessed ? 'witnessed' : receipt.status.toLowerCase()}
    </Link>
  )
}

export default function LoopTimeline({ objectiveId }) {
  const [state, setState] = useState(emptyTimeline)
  const [status, setStatus] = useState('idle')
  const [follow, dispatch] = useReducer(followReducer, undefined, initialFollow)
  const boxRef = useRef(null)
  const streamRef = useRef(null)
  const prevCount = useRef(0)

  useEffect(() => {
    setState(emptyTimeline())
    setStatus('idle')
    prevCount.current = 0
    dispatch({ type: 'jump' })
    if (!objectiveId || typeof EventSource === 'undefined') return undefined
    const stream = createLoopStream({
      objectiveId,
      onEvents: (evs) => setState((s) => applyLoopEvents(s, evs)),
      onStatus: setStatus,
      fetchFn: (url, opts) => fetch(url, opts),
    })
    streamRef.current = stream
    if (document.visibilityState === 'hidden') setStatus('paused')
    else stream.start()
    const onVis = () => {
      if (document.visibilityState === 'hidden') stream.pause()
      else if (!stream.ended) stream.resume()
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      stream.stop()
      streamRef.current = null
    }
  }, [objectiveId])

  const rows = useMemo(() => timelineRows(state), [state])

  useLayoutEffect(() => {
    const added = rows.length - prevCount.current
    prevCount.current = rows.length
    if (added > 0) dispatch({ type: 'rows', added })
    const el = boxRef.current
    if (el && follow.following) el.scrollTop = el.scrollHeight
  }, [rows, follow.following])

  const onScroll = () => {
    const el = boxRef.current
    if (el) dispatch({ type: 'scroll', metrics: { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } })
  }

  const [pillCls, pillLabel] = STATUS_PILL[status] || STATUS_PILL.idle

  return (
    <div className="qx-card qx-card--compact" style={{ margin: '0 12px 12px' }} data-testid="loop-timeline">
      <div className="qx-row qx-row--apart" style={{ marginBottom: 8 }}>
        <div className="qx-row qx-row--tight" style={{ alignItems: 'center' }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M17 2l4 4-4 4" /><path d="M3 11v-1a4 4 0 014-4h14" />
            <path d="M7 22l-4-4 4-4" /><path d="M21 13v1a4 4 0 01-4 4H3" />
          </svg>
          <span className="qx-section-title" style={{ margin: 0 }}>Loop timeline</span>
        </div>
        <span className={`qx-pill qx-pill--sm ${pillCls}`} data-testid="loop-timeline-status">{pillLabel}</span>
      </div>

      {rows.length === 0 && status !== 'lost' && status !== 'refused' && (
        <div className="qx-hint" data-testid="loop-timeline-empty">
          {status === 'ended' ? 'This loop recorded no events.' : 'Waiting for the first loop event.'}
        </div>
      )}

      {rows.length > 0 && (
        <div className="qx-log-stream" ref={boxRef} onScroll={onScroll} style={{ maxHeight: 320 }} data-testid="loop-timeline-rows">
          {rows.map((r) => (
            <div key={r.seq} className="qx-log-line" data-kind={r.kind}>
              <span className="qx-log-line__ts">{timeOf(r.at)}</span>
              <span className={`qx-log-line__level qx-log-line__level--${LEVEL[r.status] || 'info'}`}>{r.kind}</span>
              <span className="qx-log-line__src">{r.title}</span>
              <span className="qx-log-line__msg">
                {r.detail}
                {r.checkpointId && <> <code className="qx-code">{r.checkpointId}</code></>}
                <Receipt receipt={r.receipt} />
              </span>
            </div>
          ))}
          {!follow.following && (
            <button type="button" className="qx-log-stream__tail" onClick={() => dispatch({ type: 'jump' })} data-testid="loop-timeline-jump">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M12 5v14M5 12l7 7 7-7" /></svg>
              {follow.unseen ? `${follow.unseen} new` : 'jump to latest'}
            </button>
          )}
        </div>
      )}

      {status === 'lost' && (
        <div className="qx-banner qx-banner--warn" style={{ marginTop: 8 }} data-testid="loop-timeline-lost">
          Could not reach the loop stream. Resume from the terminal with
          {' '}<code className="qx-code">quox loop watch {objectiveId}{state.lastSeq ? ` --since ${state.lastSeq}` : ''}</code>
          {' '}or{' '}
          <button type="button" className="qx-btn qx-btn--sm qx-btn--ghost" onClick={() => streamRef.current && streamRef.current.resume()}>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M21 12a9 9 0 11-3-6.7L21 8" /><path d="M21 3v5h-5" /></svg>
            retry
          </button>
        </div>
      )}

      {status === 'refused' && (
        <div className="qx-banner qx-banner--warn" style={{ marginTop: 8 }} data-testid="loop-timeline-refused">
          The loop service refused this stream ({streamRef.current?.refusal?.status}): {streamRef.current?.refusal?.message}
        </div>
      )}

      {state.ended && !state.finished && (
        <div className="qx-hint" style={{ marginTop: 8 }}>Ended without a recorded finish ({state.ended.status || 'unknown'}): {state.ended.reason}</div>
      )}
    </div>
  )
}
