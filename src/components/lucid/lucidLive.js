/**
 * lucidLive: the live behaviour of the terminal deck (`quox lucid deck`, cli/lib/tui/views/LucidDeck.jsx)
 * brought to /lucid. Same server reads as the deck (GET /lucid/situation, POST /lucid/ack); nothing new.
 *
 *   useVisibleInterval  refresh while the page is visible; no timer at all while it is hidden
 *   applyResult         a failed read keeps the last good picture, marked stale (never "all quiet")
 *   arrivals            refs that appeared since the previous read (the deck's "+N new")
 *   sinceLooked         refs the server says changed since this viewer's cursor (server-side, so a
 *                       fresh browser shows the same marks)
 */
import { useEffect, useRef } from 'react'

/** The deck refreshes every 10s; the collector memoises the situation for 10s and answers 304 when unchanged. */
export const LIVE_MS = 10000

export function useVisibleInterval(fn, ms) {
  const fnRef = useRef(fn)
  fnRef.current = fn
  useEffect(() => {
    let id = null
    const tick = () => fnRef.current()
    const start = () => { if (id == null) { tick(); id = setInterval(tick, ms) } }
    const stop = () => { if (id != null) { clearInterval(id); id = null } }
    const onVis = () => { if (document.hidden) stop(); else start() }
    if (!document.hidden) start()
    document.addEventListener('visibilitychange', onVis)
    return () => { stop(); document.removeEventListener('visibilitychange', onVis) }
  }, [ms])
}

export function applyResult(prev, r, at) {
  if (r && r.ok) return { loading: false, ok: true, situation: r.situation, error: null, stale: false, fetchedAt: at }
  const error = String((r && (r.status || r.error)) || 'unknown error')
  if (prev && prev.situation) return { ...prev, loading: false, error, stale: true }
  return { loading: false, ok: false, situation: null, error, stale: false, fetchedAt: null }
}

export function arrivals(prevNeeds, curNeeds) {
  if (!prevNeeds) return []
  const had = new Set(prevNeeds.map((i) => i.ref))
  return (curNeeds || []).filter((i) => !had.has(i.ref)).map((i) => i.ref)
}

export function sinceLooked(sit) {
  const m = new Map()
  for (const c of (sit && sit.changed) || []) {
    m.set(c.ref, c.from == null ? 'New since you looked' : 'Changed since you looked')
  }
  return m
}
