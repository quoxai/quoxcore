/**
 * loopEventLog.js — QLOOP-LIVE: the durable, per-loop event log.
 *
 * Contract (pinned, see ~/quoxon-work/qloop-live-design.md section 1): every event is
 *   { event_seq, type, objective_id, session_id, at, ...payload }
 * with event_seq monotonic per loop. Rows live in loop_events (migration 044) and are
 * retired with their objective (ON DELETE CASCADE). Live followers subscribe in
 * process; a reader that connects later replays from the table first, so a follower
 * that drops, or a tasks restart, resumes with `?since=<event_seq>` and loses nothing.
 */

import { redactSecrets } from './redactSecrets.js'

/** Per-loop cap on persisted spool rows. Past it, loop.turn.output is dropped (counted), everything else is kept. */
export const MAX_SPOOL_ROWS_PER_LOOP = 4000

export const LOOP_EVENT_TYPES = Object.freeze([
  'loop.started', 'loop.turn.started', 'loop.turn.output', 'loop.turn.tool', 'loop.turn.completed',
  'loop.observe', 'loop.ward', 'loop.approval', 'loop.finished',
])

// string fields that can carry model/tool text: redacted at the write chokepoint
const TEXT_FIELDS = ['chunk', 'summary', 'text', 'reason', 'what', 'tool', 'denied']

const subscribers = new Map() // objectiveId -> Set<fn(event)>
const nextSeq = new Map() // objectiveId -> next event_seq (primed from the table)
const spoolRows = new Map() // objectiveId -> persisted loop.turn.output count

function primeCounters(db, objectiveId) {
  if (nextSeq.has(objectiveId)) return
  const row = db.prepare('SELECT COALESCE(MAX(event_seq), 0) AS m, SUM(CASE WHEN type = ? THEN 1 ELSE 0 END) AS s FROM loop_events WHERE objective_id = ?')
    .get('loop.turn.output', objectiveId)
  nextSeq.set(objectiveId, (row?.m || 0) + 1)
  spoolRows.set(objectiveId, row?.s || 0)
}

/** Test seam: forget in-memory counters/subscribers (a new DB handle must re-prime). */
export function resetLoopEventLog() {
  subscribers.clear()
  nextSeq.clear()
  spoolRows.clear()
}

/**
 * Append one event. Redacts secrets in text fields, assigns event_seq, persists, then
 * notifies live followers. Never throws: a log that cannot be written must not kill a
 * running loop (the failure is logged loudly instead).
 * @returns {object|null} the event as stored, or null if it was not persisted
 */
export function appendLoopEvent(db, objective, type, payload = {}) {
  try {
    const id = objective.id
    primeCounters(db, id)
    if (type === 'loop.turn.output' && (spoolRows.get(id) || 0) >= MAX_SPOOL_ROWS_PER_LOOP) return null
    const clean = { ...payload }
    for (const k of TEXT_FIELDS) {
      if (typeof clean[k] === 'string') clean[k] = redactSecrets(clean[k])
    }
    const seq = nextSeq.get(id)
    const event = {
      event_seq: seq,
      type,
      objective_id: id,
      session_id: objective.loop_session_id || null,
      at: new Date().toISOString(),
      ...clean,
    }
    db.prepare('INSERT INTO loop_events (objective_id, event_seq, org_id, type, at, payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, seq, objective.org_id, type, event.at, JSON.stringify(event))
    nextSeq.set(id, seq + 1)
    if (type === 'loop.turn.output') spoolRows.set(id, (spoolRows.get(id) || 0) + 1)
    const subs = subscribers.get(id)
    if (subs) for (const fn of [...subs]) { try { fn(event) } catch { subs.delete(fn) } }
    return event
  } catch (err) {
    console.error(`[LoopEvents] append ${type} failed for ${objective && objective.id}: ${err.message}`)
    return null
  }
}

/** Events with event_seq > since, oldest first. */
export function readLoopEvents(db, objectiveId, since = 0, limit = 5000) {
  const rows = db.prepare('SELECT payload FROM loop_events WHERE objective_id = ? AND event_seq > ? ORDER BY event_seq ASC LIMIT ?')
    .all(objectiveId, Math.max(0, Number(since) || 0), limit)
  const out = []
  for (const r of rows) { try { out.push(JSON.parse(r.payload)) } catch { /* unreadable row: skipped, never fatal */ } }
  return out
}

export function subscribeLoopEvents(objectiveId, fn) {
  if (!subscribers.has(objectiveId)) subscribers.set(objectiveId, new Set())
  subscribers.get(objectiveId).add(fn)
  return () => {
    const s = subscribers.get(objectiveId)
    if (s) { s.delete(fn); if (s.size === 0) subscribers.delete(objectiveId) }
  }
}

export function loopSubscriberCount(objectiveId) {
  return subscribers.get(objectiveId)?.size || 0
}

// ─── observe config ───────────────────────────────────────────────────────────

export const OBSERVE_ON = Object.freeze(['tool_error', 'file_write', 'approval', 'stall'])

/** Defaults a loop created from chat gets (design section 2). */
export const CHAT_DEFAULT_OBSERVE = Object.freeze({ every_turns: 1, milestones: true, on: ['tool_error', 'approval', 'stall'] })

/**
 * Validate a client-supplied observe object. Returns { ok, value } or { ok:false, error }.
 * Unknown keys / values are refused loudly (an ignored observer = an expected update that never comes).
 */
export function validateObserve(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'observe must be an object' }
  const allowed = new Set(['every_turns', 'every_seconds', 'on', 'milestones'])
  for (const k of Object.keys(raw)) if (!allowed.has(k)) return { ok: false, error: `observe.${k} is not a known field (every_turns, every_seconds, on, milestones)` }
  const value = {}
  if (raw.every_turns !== undefined) {
    const n = Number(raw.every_turns)
    if (!Number.isInteger(n) || n < 1 || n > 100) return { ok: false, error: 'observe.every_turns must be an integer 1-100' }
    value.every_turns = n
  }
  if (raw.every_seconds !== undefined) {
    const n = Number(raw.every_seconds)
    if (!Number.isInteger(n) || n < 5 || n > 3600) return { ok: false, error: 'observe.every_seconds must be an integer 5-3600' }
    value.every_seconds = n
  }
  if (raw.on !== undefined) {
    if (!Array.isArray(raw.on) || raw.on.some(x => !OBSERVE_ON.includes(x))) return { ok: false, error: `observe.on must be a list of: ${OBSERVE_ON.join(', ')}` }
    value.on = [...new Set(raw.on)]
  }
  if (raw.milestones !== undefined) {
    if (typeof raw.milestones !== 'boolean') return { ok: false, error: 'observe.milestones must be true or false' }
    value.milestones = raw.milestones
  }
  return { ok: true, value }
}

/** The observe config of an objective row (metadata.observe), or null. Never throws. */
export function observeOf(objective) {
  try {
    const meta = typeof objective.metadata === 'string' ? JSON.parse(objective.metadata) : objective.metadata
    const v = validateObserve(meta && meta.observe)
    return v.ok ? v.value : null
  } catch { return null }
}
