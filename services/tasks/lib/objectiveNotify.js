/**
 * OBJECTIVES (2026-10-25): tell the creator when an objective ends, so the
 * human hears back without polling. One line, QuoxGlyph grammar:
 *   ◎ OBJECTIVE │ <title> │ <state>, n/m steps
 *
 * Delivery (best effort, never throws):
 *   - an owner inbox info item (assignee = the creating user), for every
 *     non-schedule DAG objective (schedules already notify on completion);
 *   - a slot line when the creator set metadata.notify.slot.
 * Idempotent through a task_logs 'objective_notified' row, written only after
 * a delivery succeeded, so a failed delivery is retried by the next caller.
 *
 * Not delivered here: a chat conversation. There is no conversation-post seam
 * in the tasks service; the inbox item is the durable "you will hear back".
 */
import { ulid } from 'ulid'
import { getDatabase } from '../db/index.js'
import { fetchErrorText } from './failureReason.js'
import { taskResultText } from './taskResultText.js'

const TERMINAL = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled', 'aborted'])
const authUrl = () => process.env.AUTH_URL || process.env.AUTH_SERVICE_URL || 'http://auth:3101'
const collectorUrl = () => process.env.COLLECTOR_URL || 'http://collector:9848'
const serviceKey = () => process.env.INTERNAL_SERVICE_KEY || ''

export function objectiveFinishedLine(objective, tasks) {
  const done = tasks.filter(t => t.status === 'completed').length
  const title = String(objective.title || objective.id).replace(/\s+/g, ' ').slice(0, 80)
  return `◎ OBJECTIVE │ ${title} │ ${objective.status}, ${done}/${tasks.length} steps`
}

/** The objective's own report: the completed step titled like a report (last one wins), else the last completed step. Cut to 1500. */
export function objectiveReportText(tasks) {
  const done = (tasks || []).filter(t => t.status === 'completed' && taskResultText(t.result).trim())
    .sort((a, b) => (Number(a.sequence_num) || 0) - (Number(b.sequence_num) || 0))
  const pick = [...done].reverse().find(t => /report/i.test(String(t.title || ''))) || done[done.length - 1]
  const text = pick ? taskResultText(pick.result).trim() : ''
  return text.length > 1500 ? `${text.slice(0, 1499)}…` : text
}

function parseMeta(m) { try { return m ? JSON.parse(m) : {} } catch { return {} } }

export async function notifyObjectiveFinished(objectiveId) {
  const db = getDatabase()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  if (!objective || !TERMINAL.has(objective.status)) return { notified: false, reason: 'not_terminal' }
  if (db.prepare("SELECT 1 FROM task_logs WHERE objective_id = ? AND event = 'objective_notified' LIMIT 1").get(objectiveId)) {
    return { notified: false, reason: 'already_notified' }
  }
  const tasks = db.prepare('SELECT title, status, result, sequence_num FROM tasks WHERE objective_id = ?').all(objectiveId)
  const line = objectiveFinishedLine(objective, tasks)
  const report = objectiveReportText(tasks)
  const meta = parseMeta(objective.metadata)
  const slot = typeof meta?.notify?.slot === 'string' ? meta.notify.slot : null
  const headers = { 'Content-Type': 'application/json', ...(serviceKey() ? { 'x-service-key': serviceKey() } : {}) }
  let delivered = 0
  const errors = []

  if (objective.triggered_by !== 'schedule' && objective.execution_mode !== 'loop') {
    try {
      const res = await fetch(`${authUrl()}/api/internal/orgs/${encodeURIComponent(objective.org_id)}/inbox`, {
        method: 'POST', headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          kind: 'info', title: `Objective ${objective.status}: ${String(objective.title).slice(0, 80)}`,
          body_md: `${line}${report ? `\n\n${report}` : ''}${objective.error_message ? `\n\n${objective.error_message}` : ''}\n\nObjective: \`${objective.id}\``,
          payload: { source: 'objective_finished', objective_id: objective.id, status: objective.status },
          assignee_user_id: objective.user_id || undefined,
        }),
      })
      if (res.ok) delivered += 1; else errors.push(`inbox HTTP ${res.status}`)
    } catch (e) { errors.push(`inbox ${fetchErrorText(e)}`) }
  }
  if (slot) {
    try {
      const res = await fetch(`${collectorUrl()}/api/v1/slots/${encodeURIComponent(slot)}/say`, {
        method: 'POST', headers: { ...headers, 'x-org-id': objective.org_id }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ text: line, from: 'objectives' }),
      })
      if (res.ok) delivered += 1; else errors.push(`slot HTTP ${res.status}`)
    } catch (e) { errors.push(`slot ${fetchErrorText(e)}`) }
  }
  if (delivered === 0) {
    if (errors.length) console.warn(`[ObjectiveNotify] ${objectiveId}: ${errors.join('; ')} (not marked notified)`)
    return { notified: false, reason: errors.length ? 'delivery_failed' : 'no_target', errors }
  }
  db.prepare("INSERT INTO task_logs (id, objective_id, level, event, message, created_at) VALUES (?, ?, 'info', 'objective_notified', ?, datetime('now'))")
    .run(ulid(), objectiveId, line)
  return { notified: true, line }
}
