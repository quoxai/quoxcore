/**
 * loopLive.js — QLOOP-LIVE: turns the loop runner's stream into the pinned live event
 * contract (~/quoxon-work/qloop-live-design.md section 1) and runs the observer points
 * (section 2). loopDispatch.consumeLoopEvents only calls the small hook surface below;
 * all emission, coalescing, redaction, observe and receipt-watching logic lives here so
 * the runner's own logic is untouched.
 *
 * One path serves both substrates: core-local and fleet loops both arrive as the same
 * stream-json events through consumeLoopEvents, so a host label is the only difference.
 *
 * Notes on honesty:
 *  - The backends deliver whole assistant messages (no token deltas), so the "spool" is
 *    those texts, coalesced: at most 4 loop.turn.output per second and 2 KB a chunk while
 *    live. A turn boundary or the end of the loop drains whatever is queued at once
 *    (order beats rate), still in <= 2 KB chunks.
 *  - A claude tool call is only known to have succeeded when its tool_result arrives in a
 *    later `user` event, so loop.turn.tool for those trails the turn's own events. The
 *    `turn` field always names the turn the tool belongs to.
 *  - loop.ward is emitted when a receipt is actually WITNESSED (checked against WARD via
 *    the collector), never inferred.
 */

import { appendLoopEvent, readLoopEvents, observeOf } from './loopEventLog.js'
import { splitLoopReason } from './loopReason.js'

export const SPOOL_MIN_INTERVAL_MS = 250 // <= 4 per second
export const SPOOL_CHUNK_BYTES = 2048
export const MIN_STALL_MS = 20000 // floor under "2 x median turn time" so a fast loop is not flagged on model latency
const WARD_POLL_BASE_MS = 4000
const WARD_POLL_CAP_MS = 30000
const WARD_MAX_ATTEMPTS = 120 // per receipt; then it is reported NOT_WITNESSED and retired
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'])
export const MILESTONE_HINT = 'Progress marker: when you reach a meaningful milestone, put a line on its own that starts with "MILESTONE: " followed by one short sentence saying what is now true. Use it sparingly (a few times in a whole run); the person watching sees these as headline updates.'
const MILESTONE_RE = /^[ \t]*MILESTONE:[ \t]*(.+?)[ \t]*$/gim

function oneLine(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** Split text into <= max-char chunks, cutting at whitespace when one is near the end (never mid-word if avoidable). */
export function chunkText(text, max = SPOOL_CHUNK_BYTES) {
  const out = []
  let rest = String(text)
  while (rest.length > max) {
    let cut = max
    const ws = rest.lastIndexOf(' ', max)
    const nl = rest.lastIndexOf('\n', max)
    const best = Math.max(ws, nl)
    if (best > max - 256) cut = best + 1
    // never split a surrogate pair
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest.length) out.push(rest)
  return out
}

/** Pull `MILESTONE: x` lines out of text. Returns { text (stripped), milestones[] }. */
export function liftMilestones(text) {
  const milestones = []
  const stripped = String(text).replace(MILESTONE_RE, (_m, body) => { milestones.push(body); return '' })
    .replace(/\n{3,}/g, '\n\n').trim()
  return { text: stripped, milestones }
}

function textOf(event) {
  if (event?.type === 'assistant') {
    const c = event?.message?.content
    if (!Array.isArray(c)) return ''
    return c.filter(b => b?.type === 'text' && b.text).map(b => b.text).join('\n')
  }
  if (event?.type === 'item.completed' && event.item?.type === 'agent_message') return String(event.item.text || '')
  return ''
}

/** The tool calls inside one turn event: [{ id, tool, input, immediate?: {ok} }]. */
function toolsOf(event) {
  const out = []
  if (event?.type === 'assistant') {
    const c = event?.message?.content
    if (Array.isArray(c)) for (const b of c) if (b?.type === 'tool_use') out.push({ id: b.id || null, tool: b.name || 'tool', input: b.input || {} })
  } else if (event?.type === 'tool_use') {
    out.push({ id: event.id || null, tool: event.name || event.tool_name || event.tool || 'tool', input: event.input || {} })
  } else if (event?.type === 'item.completed') {
    const it = event.item || {}
    if (it.type === 'command_execution') out.push({ id: null, tool: 'command', input: { command: it.command }, immediate: { ok: it.exit_code == null || it.exit_code === 0 } })
    else if (it.type === 'mcp_tool_call') out.push({ id: null, tool: [it.server, it.tool].filter(Boolean).join('.') || 'mcp_tool', input: {}, immediate: { ok: !it.error } })
    else if (it.type === 'file_change') out.push({ id: null, tool: 'apply_patch', input: { path: it.path || (it.changes && it.changes[0] && it.changes[0].path) }, immediate: { ok: it.status !== 'failed' } })
    else if (it.type === 'web_search') out.push({ id: null, tool: 'web_search', input: {}, immediate: { ok: true } })
  }
  return out
}

function pathOf(input) {
  if (!input || typeof input !== 'object') return null
  return input.file_path || input.path || input.notebook_path || null
}

/** `Glob(STATUS_AND_LIMITS_*.md)`: a tool name with one representative argument, so a tool-only turn says what it did. */
export function toolHint(t) {
  const inp = t.input || {}
  let hint = ''
  for (const k of ['command', 'file_path', 'path', 'notebook_path', 'pattern', 'query', 'url', 'description']) {
    if (typeof inp[k] === 'string' && inp[k].trim()) { hint = inp[k]; break }
  }
  hint = oneLine(hint, 60)
  return hint ? `${t.tool}(${hint})` : t.tool
}

function median(xs) {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * Coalesces spool text into loop.turn.output events: <= 4 per second and <= 2 KB a chunk while live.
 * drain(true) is the barrier path (turn boundary / end of loop): everything queued goes out at once, in
 * chunks, because event order matters more than rate there.
 */
export class SpoolCoalescer {
  constructor({ emit, nowFn }) {
    this.emit = emit
    this.nowFn = nowFn
    this.buf = ''
    this.turn = 0
    this.last = -Infinity
  }

  push(turn, text) {
    if (!text) return
    if (this.buf && this.turn !== turn) this.drain(true)
    this.turn = turn
    this.buf += (this.buf ? '\n' : '') + text
    this.drain(false)
  }

  drain(force) {
    while (this.buf.length) {
      const now = this.nowFn()
      if (!force && now - this.last < SPOOL_MIN_INTERVAL_MS) return
      const [chunk] = chunkText(this.buf)
      this.buf = this.buf.slice(chunk.length)
      this.emit(this.turn, chunk)
      this.last = now
    }
  }
}

/** Default receipt check: ask the collector which envelopes WARD has witnessed. Throws on transport failure. */
export async function collectorWardCheck(orgId, ids, fetchFn = globalThis.fetch) {
  const url = `${process.env.COLLECTOR_URL || 'http://collector:9848'}/api/internal/loops/ward-status`
  const resp = await fetchFn(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {}) },
    body: JSON.stringify({ org_id: orgId, envelope_ids: ids }),
    signal: AbortSignal.timeout(10000),
  })
  if (!resp.ok) throw new Error(`ward-status returned ${resp.status}`)
  const body = await resp.json()
  return body.statuses || {}
}

/** Map the final objective row (+ what the runner saw) to a loop.finished state. `reason` is clean; raw text is `diagnostics`. */
export function finalStateOf(row, { interrupted = false, toolErrors = 0, turns = null } = {}) {
  const raw = rawFinalStateOf(row, { interrupted, toolErrors })
  const { reason, diagnostics } = splitLoopReason(raw.state, raw.reason, { turns })
  return { ...raw, reason, ...(diagnostics ? { diagnostics } : {}) }
}

function rawFinalStateOf(row, { interrupted = false, toolErrors = 0 } = {}) {
  const status = row?.status
  const msg = String(row?.error_message || '')
  if (status === 'completed') return { state: toolErrors > 0 ? 'completed_with_errors' : 'completed', reason: msg || null }
  // QLOOP semantics: a loop that hit its turn / time limit before its goal was met says so, never a clean completed
  if (status === 'completed_with_errors') return { state: 'completed_with_errors', reason: msg || null }
  if (status === 'failed' || status === 'cancelled' || status === 'aborted') {
    if (/^Loop (halted on demand|stopped by human review)/i.test(msg) || status === 'cancelled') return { state: 'halted', reason: msg || null }
    if (interrupted || /^Loop halted:/i.test(msg) || /^QLoop Observer/i.test(msg)) return { state: 'interrupted', reason: msg || null }
    // LOOP-DURABLE: the platform under the loop failed, not the task: its own state, flagged retryable
    if (/^Loop interrupted by infrastructure/i.test(msg)) return { state: 'interrupted', reason: msg, retryable: true }
    return { state: 'failed', reason: msg || 'the loop ended without a result' }
  }
  return { state: 'interrupted', reason: msg || `the loop stream ended while the objective was ${status || 'unknown'}` }
}

/**
 * @param {object} db
 * @param {object} objective  the objective row (carries loop_session_id)
 * @param {object} [opts]
 * @param {() => number} [opts.nowFn]
 * @param {string} [opts.host]
 * @param {boolean} [opts.timers=true]   false in tests: drive tick() by hand
 * @param {Function} [opts.wardCheckFn]  async (orgId, ids) => { [id]: status }
 * @param {number} [opts.wardGraceMs=15000]
 * @param {Function} [opts.sleepFn]
 */
export function createLoopLive(db, objective, opts = {}) {
  const nowFn = opts.nowFn || (() => Date.now())
  const sleepFn = opts.sleepFn || ((ms) => new Promise(r => setTimeout(r, ms)))
  const observe = observeOf(objective) || {}
  const on = new Set(observe.on || [])
  const liftMilestonesOn = observe.milestones !== false
  // A runner-driven loop (loopTurns.js) counts TURNS the runner takes (max_iterations); the model-message counter is not
  // capped by it, so advertising max_iterations against message numbers read "turn 9/6". Say nothing there; the status
  // lines and the snapshot carry turn/max in the runner's own turns.
  const turnedLoop = typeof objective.loop_until === 'string' && objective.loop_until.trim() !== '' && (objective.loop_backend || 'claude') === 'claude'
  const maxTurns = turnedLoop ? null : (objective.max_iterations || null)
  const wardCheckFn = opts.wardCheckFn || ((orgId, ids) => collectorWardCheck(orgId, ids))
  // Under vitest (same guard server.js uses to skip listen) the receipt grace and timers are off unless a test opts in:
  // suites that stub global fetch must not have WARD polls land in their call queues.
  const underTest = !!process.env.VITEST
  const wardGraceMs = opts.wardGraceMs ?? (underTest ? 0 : 15000)

  // — resume: a restarted consumer continues the same log —
  const prior = readLoopEvents(db, objective.id, 0, 100000)
  let turn = 0
  let alreadyStarted = false
  let alreadyFinished = false
  const receipts = new Map() // envelopeId -> { turn, status, attempts }
  for (const e of prior) {
    if (e.type === 'loop.started') alreadyStarted = true
    if (e.type === 'loop.finished') alreadyFinished = true
    if (e.type === 'loop.turn.started') turn = Math.max(turn, e.turn)
    if (e.type === 'loop.turn.completed' && e.envelope_id) receipts.set(e.envelope_id, { turn: e.turn, status: e.ward?.status || 'pending', attempts: 0 })
    if (e.type === 'loop.ward') {
      if (!receipts.has(e.envelope_id)) receipts.set(e.envelope_id, { turn: e.turn ?? null, status: e.status, attempts: 0 })
      else if (!(receipts.get(e.envelope_id).status === 'WITNESSED' && e.status === 'pending')) receipts.get(e.envelope_id).status = e.status
    }
  }

  const startedAt = nowFn()
  let lastTurnDoneAt = startedAt
  const turnMs = []
  let toolCount = 0
  let toolErrors = 0
  let lastDoing = ''
  let lastIntervalAt = startedAt
  let stallFlagged = false
  let iteration = 0
  let iterationMax = null
  let waiting = false
  const pendingTools = new Map() // tool_use id -> { turn, tool, t0 }
  const denied = new Map() // raw tool name -> reason
  let timer = null
  let wardBusy = false
  let nextWardAt = 0
  let wardIdleTicks = 0
  let wardFailures = 0
  let finished = alreadyFinished

  const emitRaw = (type, payload) => appendLoopEvent(db, objective, type, payload)

  const spool = new SpoolCoalescer({ nowFn, emit: (t, chunk) => emitRaw('loop.turn.output', { turn: t, chunk }) })
  const drainSpool = (force) => spool.drain(force)

  // every non-output event is a barrier: queued spool text goes out first so order holds
  function emit(type, payload) {
    drainSpool(true)
    return emitRaw(type, payload)
  }

  const queueOutput = (forTurn, text) => spool.push(forTurn, text)

  function observeLine(kind, text) {
    emit('loop.observe', { turn, kind, text: oneLine(text, 300) })
  }

  function receiptsLine() {
    const total = receipts.size
    const w = [...receipts.values()].filter(r => r.status === 'WITNESSED').length
    return { total, witnessed: w }
  }

  let cur = null // the turn in progress: { n, msgId, completed, envs[] }

  function completeTurn(c, summary) {
    c.completed = true
    const envId = c.envs.length ? c.envs[c.envs.length - 1] : null
    for (const id of c.envs) receipts.set(id, { turn: c.n, status: 'pending', attempts: 0 })
    emit('loop.turn.completed', { turn: c.n, summary, envelope_id: envId, ward: { status: 'pending' } })
    for (const id of c.envs) if (id !== envId) emit('loop.ward', { envelope_id: id, status: 'pending', turn: c.n })
    const now = nowFn()
    turnMs.push(Math.max(0, now - lastTurnDoneAt))
    lastTurnDoneAt = now
    stallFlagged = false
    if (observe.every_turns && c.n % observe.every_turns === 0) {
      lastIntervalAt = now
      observeLine('interval', live.statusText())
    }
  }

  const live = {
    get turn() { return turn },
    receipts: receiptsLine,

    started({ backend, scope } = {}) {
      if (alreadyStarted) return
      alreadyStarted = true
      emit('loop.started', {
        host: opts.host || 'core-local',
        backend: backend || objective.loop_backend || 'claude',
        scope: Array.isArray(scope) ? scope : [],
        max_turns: maxTurns,
        observe: Object.keys(observe).length ? observe : null,
      })
      if (opts.timers === true || (opts.timers === undefined && !underTest)) {
        timer = setInterval(() => { live.tick().catch(err => console.error('[LoopLive] tick failed:', err.message)) }, 1000)
        if (timer.unref) timer.unref()
      }
    },

    /** A tool was refused by scope before it ran: surfaced on the tool event of its turn. */
    markDenied(rawTool, reason) { denied.set(rawTool, reason) },

    /** Non-turn events: claude tool results arrive as `user` events. */
    noteEvent(event) {
      if (event?.type !== 'user') return
      const c = event?.message?.content
      if (!Array.isArray(c)) return
      for (const b of c) {
        if (b?.type !== 'tool_result') continue
        const p = b.tool_use_id && pendingTools.get(b.tool_use_id)
        if (!p) continue
        pendingTools.delete(b.tool_use_id)
        const ok = !b.is_error
        emit('loop.turn.tool', { turn: p.turn, tool: p.tool, ok, ms: Math.max(0, nowFn() - p.t0) })
        if (!ok) {
          toolErrors += 1
          if (on.has('tool_error')) {
            const detail = typeof b.content === 'string' ? b.content : (Array.isArray(b.content) ? (b.content.find(x => x?.type === 'text')?.text || '') : '')
            observeLine('error', `${p.tool} failed${detail ? `: ${detail}` : ''}`)
          }
        }
      }
    },

    /**
     * One recorded stream event. A turn is one MODEL MESSAGE: claude streams a message as several assistant events
     * (thinking, text, tool_use) sharing message.id, and they all belong to the same turn, so "turn 3/5" counts
     * what the loop's turn cap counts. Emits started, output, tool(s), observe(s), completed in that order;
     * completion waits for the first block that says or does something.
     */
    turn(event, norm, { title, envelopeId } = {}) {
      const msgId = event?.type === 'assistant' ? (event.message?.id || null) : null
      if (cur && !cur.completed && !(msgId && cur.msgId === msgId)) completeTurn(cur, 'thinking') // a message that never said or did anything
      const continuing = !!(cur && msgId && cur.msgId === msgId)
      if (!continuing) {
        turn += 1
        cur = { n: turn, msgId, completed: false, envs: [] }
        emit('loop.turn.started', { turn: turn })
      }
      const c = cur
      const n = c.n

      // spool + milestones
      let text = textOf(event)
      if (text) {
        if (liftMilestonesOn) {
          const lifted = liftMilestones(text)
          text = lifted.text
          for (const m of lifted.milestones) observeLine('milestone', m)
        }
        queueOutput(n, text)
      }

      // tools
      const writes = []
      for (const t of toolsOf(event)) {
        toolCount += 1
        if (denied.has(t.tool)) {
          emit('loop.turn.tool', { turn: n, tool: t.tool, ok: false, ms: 0, denied: denied.get(t.tool) })
          denied.delete(t.tool)
          continue
        }
        if (FILE_WRITE_TOOLS.has(t.tool)) writes.push(pathOf(t.input))
        if (t.immediate) {
          emit('loop.turn.tool', { turn: n, tool: t.tool, ok: t.immediate.ok, ms: 0 })
          if (!t.immediate.ok) {
            toolErrors += 1
            if (on.has('tool_error')) observeLine('error', `${t.tool} failed`)
          }
        } else if (t.id) {
          pendingTools.set(t.id, { turn: n, tool: t.tool, t0: nowFn() })
        } else {
          emit('loop.turn.tool', { turn: n, tool: t.tool, ok: true, ms: 0 })
        }
      }

      // what the turn did, in words: the model's own text (milestone markers already lifted out), else its tool calls
      const toolsDone = toolsOf(event)
      const plainTitle = String(title || '').replace(/^(Assistant|Tool call):\s*/i, '')
      const said = text ? oneLine(text, 200) : ''
      const did = toolsDone.length ? toolsDone.map(toolHint).join(', ') : ''
      const content = said || did
      if (content) lastDoing = oneLine(content, 120)
      if (on.has('file_write')) for (const p of writes) observeLine('interval', `wrote ${p || 'a file'}`)

      if (envelopeId) {
        if (c.completed) {
          // a later block of an already-completed turn: its receipt is real and pending, so say so
          receipts.set(envelopeId, { turn: n, status: 'pending', attempts: 0 })
          emit('loop.ward', { envelope_id: envelopeId, status: 'pending', turn: n })
        } else c.envs.push(envelopeId)
      }
      if (!c.completed && (content || !msgId)) completeTurn(c, oneLine(content || liftMilestones(plainTitle).text || plainTitle, 200))
    },

    /** Runner-driven loops (loopTurns.js): a TURN is one invocation, so status and the limit count those. */
    beginIteration(i, max) { iteration = i; iterationMax = max; waiting = false },

    /** The runner is in its cadence wait between turns: that quiet is by design, not a stall. */
    setWaiting(on) { waiting = !!on; if (!waiting) lastTurnDoneAt = nowFn() },

    /** A runner-authored loop.observe line (milestone: DONE evidence, interval: next check, error: a turn retried). */
    observe(kind, text) { observeLine(kind, text) },

    statusText() {
      const r = receiptsLine()
      if (iteration) return `turn ${iteration}/${iterationMax || maxTurns || '?'} · ${lastDoing || 'working'} · tools ${toolCount} · receipts ${r.witnessed}/${r.total} witnessed`
      return `turn ${turn}${maxTurns ? `/${maxTurns}` : ''} · ${lastDoing || 'working'} · tools ${toolCount} · receipts ${r.witnessed}/${r.total} witnessed`
    },

    /** The runner raised a live gate (budget / risk / interval). */
    approval(checkpointId, what) {
      emit('loop.approval', { checkpoint_id: checkpointId, what: oneLine(what, 300) })
      if (on.has('approval')) observeLine('approval', `waiting for a human: ${oneLine(what, 200)}`)
    },

    /** Timer body (also called by tests): interval-by-seconds, stall, spool drain, receipt poll. */
    async tick() {
      if (finished) return
      const now = nowFn()
      drainSpool(false)
      if (observe.every_seconds && now - lastIntervalAt >= observe.every_seconds * 1000) {
        lastIntervalAt = now
        observeLine('interval', live.statusText())
      }
      if (on.has('stall') && !waiting && turnMs.length >= 2 && !stallFlagged) {
        const limit = Math.max(MIN_STALL_MS, 2 * median(turnMs))
        if (now - lastTurnDoneAt >= limit) {
          stallFlagged = true
          observeLine('stall', `no turn progress for ${Math.round((now - lastTurnDoneAt) / 1000)}s (usual turn ${Math.round(median(turnMs) / 1000)}s)`)
        }
      }
      if (now >= nextWardAt) await live.pollWard()
    },

    /** Ask WARD about pending receipts; emit loop.ward for each newly WITNESSED. Backs off on zero progress. */
    async pollWard() {
      if (wardBusy) return 0
      const pending = [...receipts.entries()].filter(([, r]) => r.status === 'pending').map(([id]) => id).slice(0, 50)
      if (!pending.length) { nextWardAt = nowFn() + WARD_POLL_BASE_MS; return 0 }
      wardBusy = true
      let progressed = 0
      try {
        const statuses = await wardCheckFn(objective.org_id, pending)
        for (const id of pending) {
          const r = receipts.get(id)
          r.attempts += 1
          if (statuses[id] === 'WITNESSED') {
            r.status = 'WITNESSED'
            progressed += 1
            emit('loop.ward', { envelope_id: id, status: 'WITNESSED' })
          } else if (r.attempts >= WARD_MAX_ATTEMPTS) {
            r.status = 'NOT_WITNESSED'
            emit('loop.ward', { envelope_id: id, status: 'NOT_WITNESSED' })
          }
        }
        wardFailures = 0
      } catch (err) {
        // a failed lookup is NOT "0 witnessed": counted and logged distinctly
        wardFailures += 1
        console.warn(`[LoopLive] ward check failed for ${objective.id} (${wardFailures} in a row): ${err.message}`)
      } finally {
        wardBusy = false
      }
      wardIdleTicks = progressed ? 0 : wardIdleTicks + 1
      nextWardAt = nowFn() + Math.min(WARD_POLL_CAP_MS, WARD_POLL_BASE_MS * 2 ** Math.min(wardIdleTicks, 5))
      return progressed
    },

    /** End of the loop: drain, give pending receipts a bounded grace, then the final event. Idempotent. */
    async finish({ interrupted = false } = {}) {
      if (finished) return
      finished = true
      if (timer) { clearInterval(timer); timer = null }
      if (cur && !cur.completed) completeTurn(cur, 'thinking')
      drainSpool(true)
      // tool calls that never got a result
      for (const [, p] of pendingTools) emit('loop.turn.tool', { turn: p.turn, tool: p.tool, ok: false, ms: Math.max(0, nowFn() - p.t0), note: 'the loop ended before this call returned' })
      pendingTools.clear()
      if (wardGraceMs > 0) {
        const deadline = nowFn() + wardGraceMs
        for (;;) {
          const stillPending = [...receipts.values()].some(r => r.status === 'pending')
          if (!stillPending) break
          await live.pollWard()
          if (![...receipts.values()].some(r => r.status === 'pending') || nowFn() >= deadline) break
          await sleepFn(Math.min(2000, Math.max(0, deadline - nowFn())))
        }
      }
      let row = null
      try { row = db.prepare('SELECT status, error_message FROM objectives WHERE id = ?').get(objective.id) } catch { row = null }
      const { state, reason, diagnostics, retryable } = finalStateOf(row, { interrupted, toolErrors, turns: turn })
      const r = receiptsLine()
      emit('loop.finished', { state, turns: turn, reason, ...(diagnostics ? { diagnostics } : {}), receipts: r.total, witnessed: r.witnessed, ...(retryable ? { retryable: true, infrastructure: true } : {}) })
    },
  }
  return live
}
