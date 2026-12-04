/**
 * loopTimeline: the logic behind the Objectives live loop timeline (DEVSUITE-TERMINAL P12), the dashboard
 * mirror of `quox loop watch <id>` (cli/lib/commands/loop.js, cli/lib/core/loopGlyph.js).
 *
 * Same stream as the CLI: GET /collector/api/v1/loops/:id/events, SSE, `?since=<event_seq>` resumes. The
 * collector forwards the caller's own identity to tasks, which applies the objective's org rule (404 unknown,
 * 403 another org), so the browser sees only its own org's loops.
 *
 * Pure parts (state, rows, follow) are separate from the stream controller so each is testable alone.
 */

/** Every event type the tasks log writes (services/tasks/lib/loopEventLog.js), plus the server's `end` frame. */
export const LOOP_STREAM_EVENTS = Object.freeze([
  'loop.started', 'loop.turn.started', 'loop.turn.output', 'loop.turn.tool', 'loop.turn.completed',
  'loop.observe', 'loop.ward', 'loop.approval', 'loop.finished', 'end',
])

const HIDDEN = new Set(['loop.turn.started', 'loop.turn.output'])
const RECEIPT_RANK = { pending: 0, NOT_WITNESSED: 1, WITNESSED: 2 }

export function emptyTimeline() {
  return { events: [], lastSeq: 0, receipts: {}, finished: null, ended: null }
}

function betterReceipt(prev, next) {
  if (!next) return prev
  if (!prev) return next
  return (RECEIPT_RANK[next] ?? 0) >= (RECEIPT_RANK[prev] ?? 0) ? next : prev
}

/**
 * Fold incoming frames into the timeline. Returns the SAME object when nothing changed, so React can skip a render.
 * Dedupe is by event_seq (a reconnect replays an overlap); order is by event_seq whatever the arrival order.
 */
export function applyLoopEvents(state, incoming) {
  let next = null
  const seen = new Set(state.events.map((e) => e.event_seq))
  const touch = () => {
    if (!next) next = { ...state, events: [...state.events], receipts: { ...state.receipts } }
    return next
  }
  for (const e of incoming || []) {
    if (!e || typeof e !== 'object') continue
    if (!e.type && e.reason && !state.ended) { touch().ended = { status: e.status || null, reason: e.reason }; continue }
    if (typeof e.type !== 'string' || !e.type.startsWith('loop.')) continue
    if (typeof e.event_seq !== 'number' || seen.has(e.event_seq)) continue
    seen.add(e.event_seq)
    const s = touch()
    s.lastSeq = Math.max(s.lastSeq, e.event_seq)
    if (HIDDEN.has(e.type)) continue
    s.events.push(e)
    if (e.type === 'loop.turn.completed' && e.envelope_id) {
      s.receipts[e.envelope_id] = betterReceipt(s.receipts[e.envelope_id], (e.ward && e.ward.status) || 'pending')
    }
    if (e.type === 'loop.ward' && e.envelope_id) s.receipts[e.envelope_id] = betterReceipt(s.receipts[e.envelope_id], e.status)
    if (e.type === 'loop.finished') s.finished = e
  }
  if (!next) return state
  next.events.sort((a, b) => a.event_seq - b.event_seq)
  return next
}

export function shortReceipt(id) {
  return id ? String(id).slice(0, 12) : null
}

const OBSERVE_STATUS = { interval: 'busy', milestone: 'ok', error: 'fail', approval: 'warn', stall: 'warn' }

function receiptOf(id, receipts) {
  return id ? { id, short: shortReceipt(id), status: receipts[id] || 'pending' } : null
}

/** One display row per event, in the CLI's words (renderEvent in cli/lib/core/loopGlyph.js). */
export function timelineRows(state) {
  const rows = []
  for (const e of state.events) {
    const base = { seq: e.event_seq, at: e.at || null }
    switch (e.type) {
      case 'loop.started': {
        const scope = Array.isArray(e.scope) && e.scope.length ? e.scope.join(',') : 'none'
        rows.push({ ...base, kind: 'start', status: 'busy', title: 'started', detail: `host ${e.host || '-'} · ${e.backend || '-'} · scope ${scope}${e.max_turns ? ` · ${e.max_turns} turns max` : ''}` })
        break
      }
      case 'loop.turn.tool': {
        let detail
        let status
        if (e.note) { detail = `${e.tool} no result (${e.note})`; status = 'warn' }
        else if (e.denied) { detail = `${e.tool} denied: ${e.denied}`; status = 'warn' }
        else { detail = `${e.tool} ${e.ok ? 'ok' : 'failed'}${e.ms ? ` ${e.ms}ms` : ''}`; status = e.ok ? 'ok' : 'fail' }
        rows.push({ ...base, kind: 'tool', status, title: `turn ${e.turn}`, detail })
        break
      }
      case 'loop.turn.completed':
        rows.push({ ...base, kind: 'turn', status: 'ok', title: `turn ${e.turn}`, detail: e.summary || '', receipt: receiptOf(e.envelope_id, state.receipts) })
        break
      case 'loop.approval':
        rows.push({ ...base, kind: 'gate', status: 'warn', title: 'gate', detail: e.what || '', checkpointId: e.checkpoint_id || null })
        break
      case 'loop.observe':
        rows.push({ ...base, kind: 'observe', status: OBSERVE_STATUS[e.kind] || 'busy', title: e.kind === 'interval' ? 'status' : (e.kind || 'observe'), detail: e.text || '' })
        break
      case 'loop.ward':
        if (e.status === 'pending') break
        rows.push({ ...base, kind: 'receipt', status: e.status === 'WITNESSED' ? 'ok' : 'warn', title: 'receipt', detail: e.status, receipt: receiptOf(e.envelope_id, state.receipts) })
        break
      case 'loop.finished': {
        const status = e.state === 'completed' ? 'ok' : e.state === 'failed' ? 'fail' : 'warn'
        const wit = e.receipts != null ? `, ${e.witnessed}/${e.receipts} witnessed` : ''
        const reason = String(e.reason || '').replace(/\s+/g, ' ').trim().replace(/^[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*:\s+/, '')
        const why = e.state !== 'completed' && reason ? `: ${reason}` : ''
        rows.push({ ...base, kind: 'verdict', status, title: 'verdict', detail: `${e.state}, ${e.turns} turn${e.turns === 1 ? '' : 's'}${wit}${why}` })
        break
      }
      default:
        break
    }
  }
  return rows
}

// ---- follow / pause -------------------------------------------------------------------------------------------

export function isAtBottom({ scrollTop, scrollHeight, clientHeight }, slack = 24) {
  return scrollHeight - (scrollTop + clientHeight) <= slack
}

export function initialFollow() {
  return { following: true, unseen: 0 }
}

/** scroll: user moved (follow iff at bottom); rows: n rows arrived; jump: back to the newest. */
export function followReducer(state, action) {
  switch (action.type) {
    case 'scroll': {
      const following = isAtBottom(action.metrics)
      if (following) return { following: true, unseen: 0 }
      return state.following ? { ...state, following: false } : state
    }
    case 'rows':
      if (state.following || !action.added) return state
      return { ...state, unseen: state.unseen + action.added }
    case 'jump':
      return { following: true, unseen: 0 }
    default:
      return state
  }
}

// ---- stream controller ---------------------------------------------------------------------------------------

const BACKOFF_BASE_MS = 1000
const BACKOFF_CAP_MS = 10000

/**
 * Follow one loop's event stream. status: live | reconnecting | paused | ended | lost | refused.
 * Ends for good on loop.finished or the server's `end` frame; pause() (tab hidden) closes it and resume()
 * reopens after the last event_seq. A dropped stream reconnects with backoff, bounded by maxRetries (the CLI
 * gives up after 10 and prints the resume command; so does this).
 */
export function createLoopStream({
  objectiveId,
  EventSourceImpl = globalThis.EventSource,
  onEvents,
  onStatus,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (t) => clearTimeout(t),
  maxRetries = 10,
  base = '/collector/api/v1/loops',
  fetchFn = null,
}) {
  let es = null
  let timer = null
  let lastSeq = 0
  let failures = 0
  let ended = false
  let stopped = false
  let refusal = null
  const setStatus = (s) => onStatus && onStatus(s)

  function close() {
    if (es) { try { es.close() } catch { /* already closed */ } es = null }
    if (timer != null) { clearTimeoutFn(timer); timer = null }
  }

  function finish() {
    ended = true
    close()
    setStatus('ended')
  }

  function connect() {
    if (ended || stopped || !EventSourceImpl) return
    const url = `${base}/${encodeURIComponent(objectiveId)}/events${lastSeq ? `?since=${lastSeq}` : ''}`
    const src = new EventSourceImpl(url, { withCredentials: true })
    es = src
    const handle = (msg) => {
      if (es !== src) return
      let data
      try { data = JSON.parse(msg.data) } catch { return }
      if (data && typeof data.event_seq === 'number') lastSeq = Math.max(lastSeq, data.event_seq)
      failures = 0
      onEvents && onEvents([data])
      if (data && (data.type === 'loop.finished' || (!data.type && data.reason))) finish()
    }
    for (const t of LOOP_STREAM_EVENTS) src.addEventListener(t, handle)
    const retry = () => {
      if (ended || stopped || refusal) return
      failures += 1
      if (failures > maxRetries) { setStatus('lost'); return }
      setStatus('reconnecting')
      const wait = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (failures - 1))
      timer = setTimeoutFn(() => { timer = null; connect() }, wait)
    }
    src.onerror = () => {
      if (es !== src || ended) return undefined
      close()
      if (!fetchFn) { retry(); return undefined }
      // EventSource cannot see the HTTP status. Ask the snapshot route (same org rule) once: a refusal
      // (401/403/404 and friends, not 429) ends the watch now with the server's words, as the CLI does.
      return Promise.resolve()
        .then(() => fetchFn(`${base}/${encodeURIComponent(objectiveId)}`, { credentials: 'include' }))
        .then(async (res) => {
          if (res && res.status >= 400 && res.status < 500 && res.status !== 429) {
            let body = null
            try { body = await res.json() } catch { body = null }
            refusal = { status: res.status, message: (body && (body.error || body.message)) || `HTTP ${res.status}` }
            setStatus('refused')
            return
          }
          retry()
        }, () => retry())
    }
    setStatus('live')
  }

  return {
    start() { stopped = false; failures = 0; connect() },
    pause() { if (ended) return; close(); setStatus('paused') },
    resume() { if (ended || stopped || es || refusal) return; failures = 0; connect() },
    stop() { stopped = true; close() },
    get ended() { return ended },
    get lastSeq() { return lastSeq },
    get refusal() { return refusal },
  }
}
