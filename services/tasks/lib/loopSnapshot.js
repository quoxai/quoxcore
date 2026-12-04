/**
 * loopSnapshot.js — QLOOP-LIVE: GET /api/loops/:id (snapshot) and GET /api/loops (list),
 * both derived from the objective row plus its durable loop_events log, so they answer
 * the same after a restart as before.
 */

import { splitLoopReason } from './loopReason.js'
import { readLoopEvents, appendLoopEvent, observeOf } from './loopEventLog.js'

const LAST_TURNS = 5

/** Receipt state per envelope from the log: latest loop.ward wins over the completed event's 'pending'. */
function receiptsFrom(events) {
  const m = new Map()
  for (const e of events) {
    if (e.type === 'loop.turn.completed' && e.envelope_id) m.set(e.envelope_id, { envelope_id: e.envelope_id, turn: e.turn, status: e.ward?.status || 'pending' })
    if (e.type === 'loop.ward') {
      // a later block of an already-completed turn announces its receipt as a pending ward event
      if (!m.has(e.envelope_id)) m.set(e.envelope_id, { envelope_id: e.envelope_id, turn: e.turn ?? null, status: e.status })
      else if (!(m.get(e.envelope_id).status === 'WITNESSED' && e.status === 'pending')) m.get(e.envelope_id).status = e.status
    }
  }
  return [...m.values()]
}

function iterationOf(objective) {
  try { return JSON.parse(objective.loop_state || 'null')?.iteration ?? null } catch { return null }
}

const LIVE_STATUSES = ['pending', 'running', 'starting', 'paused']

/**
 * THE turn count, shared by the snapshot (status) and the list so they cannot drift. A runner-driven loop's turn is
 * the runner's iteration; a plain loop's is its highest started turn. A loop with a row that started (started_at, a
 * runner record, any loop event, or still live) and ran nothing is a real 0; null means no record at all.
 * ev = { lastStarted, completed, events } counted from loop_events.
 */
export function loopTurnCount(o, ev = {}) {
  const it = iterationOf(o)
  const best = o.loop_until
    ? (it ?? (o.iteration_count || ev.lastStarted || ev.completed || 0))
    : (ev.lastStarted || ev.completed || o.iteration_count || 0)
  if (best > 0) return best
  const started = !!o.started_at || it != null || (ev.events || 0) > 0 || LIVE_STATUSES.includes(o.status)
  return started ? 0 : null
}

/** A human halt leaves the objective row status 'failed'; this is how every read tells it apart from a real failure. */
export const HUMAN_HALT_RE = /^Loop (?:halted on demand|stopped by human review)/i
const isHumanHalt = (o) => !!o && ['failed', 'cancelled', 'aborted', 'halted'].includes(o.status) && (o.status === 'halted' || o.status === 'cancelled' || HUMAN_HALT_RE.test(String(o.error_message || '')))

/** Objective-list view of a halted loop: the state word and the clean reason (the row's own status stays 'failed'). */
export function withHaltedView(db, o) {
  if (!o || o.execution_mode !== 'loop' || !isHumanHalt(o)) return o
  const turns = db.prepare("SELECT COUNT(*) AS n FROM loop_events WHERE objective_id = ? AND type = 'loop.turn.completed'").get(o.id)?.n || 0
  const { reason, diagnostics } = splitLoopReason('halted', o.error_message, { turns })
  return { ...o, loop_state: 'halted', loop_reason: reason, ...(diagnostics ? { loop_diagnostics: diagnostics } : {}) }
}

export function buildLoopSnapshot(db, objective) {
  const events = readLoopEvents(db, objective.id, 0, 100000)
  const started = events.find(e => e.type === 'loop.started') || null
  const finished = [...events].reverse().find(e => e.type === 'loop.finished') || null
  const completed = events.filter(e => e.type === 'loop.turn.completed')
  const lastTurn = events.reduce((n, e) => (e.type === 'loop.turn.started' ? Math.max(n, e.turn) : n), 0)
  const receipts = receiptsFrom(events)
  const tools = new Map()
  for (const e of events) if (e.type === 'loop.turn.tool') { (tools.get(e.turn) || tools.set(e.turn, []).get(e.turn)).push({ tool: e.tool, ok: e.ok, ms: e.ms, ...(e.denied ? { denied: e.denied } : {}) }) }
  const lastEvent = events.length ? events[events.length - 1] : null
  // Clean reason for display; raw text kept as diagnostics. A loop.finished written before the split carries a raw reason.
  const haltedNoEvent = !finished && isHumanHalt(objective)
  const terminal = finished ? finished.state : (haltedNoEvent ? 'halted' : objective.status)
  const split = finished && finished.diagnostics !== undefined
    ? { reason: finished.reason || null, diagnostics: finished.diagnostics }
    : splitLoopReason(terminal === 'failed' || terminal === 'cancelled' || terminal === 'aborted' ? 'failed' : terminal, finished ? finished.reason : objective.error_message, { turns: finished?.turns ?? (haltedNoEvent ? (objective.loop_until ? (iterationOf(objective) ?? lastTurn) : lastTurn) : null) })
  return {
    objective_id: objective.id,
    title: objective.title,
    state: finished ? finished.state : (haltedNoEvent ? 'halted' : objective.status),
    objective_status: objective.status,
    // a runner-driven loop's turn is the runner's iteration, not the count of model messages inside it
    turn: loopTurnCount(objective, { lastStarted: lastTurn, completed: completed.length, events: events.length }),
    max_turns: started?.max_turns ?? objective.max_iterations ?? null,
    host: started?.host || null,
    backend: started?.backend || objective.loop_backend || null,
    scope: started?.scope || (() => { try { return JSON.parse(objective.capability_scope || '[]') } catch { return [] } })(),
    session_id: objective.loop_session_id || null,
    // QLOOP runner semantics: the done criterion, the cadence, the turn the runner is on, and where the work lives
    until: objective.loop_until || null,
    every_seconds: objective.loop_every_seconds || null,
    iteration: iterationOf(objective),
    iteration_count: objective.iteration_count ?? 0,
    workspace: objective.loop_workspace || null,
    observe: observeOf(objective),
    started_at: objective.started_at || null,
    completed_at: objective.completed_at || null,
    reason: split.reason,
    diagnostics: split.diagnostics || null,
    receipts: { total: receipts.length, witnessed: receipts.filter(r => r.status === 'WITNESSED').length, items: receipts },
    last_event_seq: lastEvent ? lastEvent.event_seq : 0,
    finished: !!finished,
    last_turns: completed.slice(-LAST_TURNS).map(e => ({
      turn: e.turn, summary: e.summary, envelope_id: e.envelope_id,
      ward: (receipts.find(r => r.envelope_id === e.envelope_id) || {}).status || e.ward?.status || 'pending',
      tools: tools.get(e.turn) || [],
      at: e.at,
    })),
  }
}

/** Running + recent loops for the org, newest first. */
export function listLoops(db, orgId, limit = 20) {
  const rows = db.prepare(`
    SELECT id, title, status, loop_backend, loop_session_id, max_iterations, iteration_count, loop_until, loop_state, created_at, started_at, completed_at, error_message, metadata
    FROM objectives WHERE org_id = ? AND execution_mode = 'loop'
    ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(orgId, Math.max(1, Math.min(100, Number(limit) || 20)))
  // One aggregate over the whole page (not N+1): events per loop, highest started turn, and the latest finish payload.
  const agg = new Map()
  if (rows.length) {
    const marks = rows.map(() => '?').join(',')
    const ids = rows.map(r => r.id)
    for (const r of db.prepare(`
      SELECT objective_id,
             COUNT(*) AS events,
             SUM(CASE WHEN type = 'loop.turn.completed' THEN 1 ELSE 0 END) AS completed,
             MAX(CASE WHEN type = 'loop.turn.started' THEN COALESCE(json_extract(payload, '$.turn'), 0) ELSE 0 END) AS last_started
      FROM loop_events WHERE objective_id IN (${marks}) GROUP BY objective_id
    `).all(...ids)) agg.set(r.objective_id, r)
    for (const r of db.prepare(`
      SELECT e.objective_id, e.payload FROM loop_events e
      WHERE e.objective_id IN (${marks}) AND e.type = 'loop.finished'
        AND e.event_seq = (SELECT MAX(event_seq) FROM loop_events WHERE objective_id = e.objective_id AND type = 'loop.finished')
    `).all(...ids)) { const a = agg.get(r.objective_id) || {}; a.fin = r.payload; agg.set(r.objective_id, a) }
  }
  return rows.map(o => {
    const a = agg.get(o.id) || {}
    let state = o.status
    try { if (a.fin) state = JSON.parse(a.fin).state } catch { /* keep objective status */ }
    if (!a.fin && isHumanHalt(o)) state = 'halted'
    let conversationId = null
    try { conversationId = JSON.parse(o.metadata || 'null')?.chat?.conversation_id || null } catch { /* no chat origin */ }
    const turn = loopTurnCount(o, { lastStarted: a.last_started, completed: a.completed, events: a.events })
    return { conversation_id: conversationId, objective_id: o.id, title: o.title, state, objective_status: state, objective_row_status: o.status, turn, max_turns: o.max_iterations, iteration_count: o.iteration_count ?? 0, backend: o.loop_backend, created_at: o.created_at, started_at: o.started_at, completed_at: o.completed_at }
  })
}

/**
 * Re-ask WARD about receipts still pending on a snapshot read (a finished loop whose covering tip
 * signed after the stream ended). Appends loop.ward for each newly WITNESSED. Bounded (<= 50 ids), and a
 * lookup failure is returned, never swallowed into "0 witnessed".
 */
export async function reconcileWard(db, objective, wardCheckFn) {
  const events = readLoopEvents(db, objective.id, 0, 100000)
  const pending = receiptsFrom(events).filter(r => r.status === 'pending').map(r => r.envelope_id).slice(0, 50)
  if (!pending.length) return { checked: 0, witnessed: 0, error: null }
  try {
    const statuses = await wardCheckFn(objective.org_id, pending)
    let witnessed = 0
    for (const id of pending) {
      if (statuses[id] === 'WITNESSED') { appendLoopEvent(db, objective, 'loop.ward', { envelope_id: id, status: 'WITNESSED' }); witnessed += 1 }
    }
    return { checked: pending.length, witnessed, error: null }
  } catch (err) {
    return { checked: pending.length, witnessed: 0, error: err.message }
  }
}
