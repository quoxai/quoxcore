/**
 * loopRecovery.js: LOOP-DURABLE (2026-10-26) mid-turn recovery, tasks side.
 *
 * coreLocalRecovery.js (collector) already re-spawns a core-local session when the COLLECTOR restarts. This is the
 * other half: the TASKS service restarted while a turn was in flight, so the process that was consuming that turn's
 * events died with it. The turn's conversation (claude --resume) is still on disk, so the runner can pick it up, under
 * the same safety rule the collector applies: never re-run a step that may have already landed.
 *
 *   safe    every tool the turn started has an answer, or only reads (Read/Grep/Glob/WebFetch...) was left open
 *   unsafe  a mutating tool (Write/Edit/Bash/...) was started and never answered; or the runner itself was mid-way
 *           through an ACTION (it may or may not have been performed)
 */

import { isReadOnlyAction } from './loopActions.js'

const COLLECTOR_URL = process.env.COLLECTOR_URL || 'http://collector:9848'
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || ''

// Mirrors services/collector/lib/coreLocalRecovery.js (a separate service/image, so it cannot be imported).
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite', 'ToolSearch', 'LS'])

function parse(raw) {
  try { return JSON.parse(raw) } catch { return null }
}

/** Name of the first non-read-only tool that was started but never answered, or null. */
export function unsafeDanglingTool(events) {
  const open = new Map()
  for (const e of events || []) {
    const o = typeof e.raw === 'string' ? parse(e.raw) : e
    const c = o && o.message && o.message.content
    if (!Array.isArray(c)) continue
    for (const b of c) {
      if (o.type === 'assistant' && b && b.type === 'tool_use') open.set(b.id, b.name)
      if (o.type === 'user' && b && b.type === 'tool_result') open.delete(b.tool_use_id)
    }
  }
  for (const name of open.values()) {
    if (!READ_ONLY_TOOLS.has(name) && !/^mcp__.*__(?:get|list|read|search)/.test(String(name))) return String(name)
  }
  return null
}

/** The collector's stored events for a session, all pages. Throws on any transport / HTTP failure. */
export async function fetchSessionEvents(sessionId, fetchFn = globalThis.fetch) {
  let since = 0
  let status = null
  const events = []
  for (let page = 0; page < 50; page += 1) {
    const resp = await fetchFn(
      `${COLLECTOR_URL}/api/v1/dev-sessions/${encodeURIComponent(sessionId)}/events?since_seq=${since}&limit=200`,
      { headers: { 'Content-Type': 'application/json', ...(INTERNAL_SERVICE_KEY ? { 'X-Service-Key': INTERNAL_SERVICE_KEY } : {}) }, signal: AbortSignal.timeout(10000) },
    )
    if (!resp.ok) throw new Error(`event read for ${sessionId} returned ${resp.status}`)
    const body = await resp.json()
    status = body.status || status
    const got = body.events || []
    for (const e of got) { events.push(e); since = Math.max(since, e.seq) }
    if (got.length < 200) break
  }
  return { status, events }
}

/**
 * Decide whether an interrupted turn can be resumed.
 * @param {object} p
 * @param {object} p.state          the parsed objectives.loop_state
 * @param {string} p.sessionId      the in-flight turn's session (objectives.loop_session_id)
 * @param {Function} p.sessionEventsFn  async (sessionId) => { status, events:[{seq, raw}] }
 * @param {Function} [p.interruptFn]    async () => stops the old turn's process (best effort, required if it still runs)
 * @returns {Promise<{ resumable: true } | { resumable: false, reason: string }>}
 */
export async function assessInterruptedTurn({ state, sessionId, sessionEventsFn = fetchSessionEvents, interruptFn = null }) {
  // The runner was part-way through carrying out an ACTION: unless it had only asked for approval, it may have landed.
  if (state && state.action && state.action.state === 'executing' && isReadOnlyAction(state.action.tool) && state.action.args) {
    // the turn itself had finished; the runner re-runs this idempotent read and carries on
    return { resumable: true, rerunAction: true }
  }
  if (state && state.action && state.action.state === 'executing') {
    return { resumable: false, reason: `the service restarted while the runner was performing the action '${state.action.tool}', which may or may not have run, so it was not repeated` }
  }
  if (!sessionId) return { resumable: true }

  let stored
  try {
    stored = await sessionEventsFn(sessionId)
  } catch (err) {
    return { resumable: false, reason: `the interrupted turn could not be read back to check it was safe to resume (${err.message})` }
  }
  const dangling = unsafeDanglingTool(stored.events)
  if (dangling) {
    return { resumable: false, reason: `'${dangling}' was mid-flight when the service restarted and may or may not have run, so resuming could repeat it` }
  }
  const terminal = stored.status === 'done' || stored.status === 'error'
  if (!terminal && typeof interruptFn === 'function') {
    try { await interruptFn() } catch (err) {
      return { resumable: false, reason: `the interrupted turn may still be running and could not be stopped (${err.message}); resuming now could run two copies of the conversation` }
    }
  } else if (!terminal) {
    return { resumable: false, reason: 'the interrupted turn may still be running and could not be stopped; resuming now could run two copies of the conversation' }
  }
  return { resumable: true }
}
