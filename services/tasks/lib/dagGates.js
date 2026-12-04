/**
 * DAG gates (OBJECTIVES, 2026-10-25).
 *
 * QuoxFlow runs a whole objective as ONE workflow, so before this module a DAG
 * objective could not honour checkpoint_after_each_task (only loop mode read
 * it) and a publish / send / delete / deploy step ran ungated. The fix keeps
 * QuoxFlow as the engine and runs a gated objective in STAGES instead:
 *
 *   stage = the tasks that are ready now (plus, when the objective is not in
 *           every-task checkpoint mode, their ungated descendants)
 *   between stages the objective waits `paused` behind a pending checkpoint
 *   that lands in `quox objective checkpoints` and the owner inbox.
 *
 * Checkpoint types filed here:
 *   plan_approval  a decomposed plan awaiting `quox objective approve`
 *   after_task     checkpoint_after_each_task: held between stages
 *   before_task    an irreversible/outward tool is about to run (task_id set)
 *
 * Objectives with neither the flag nor an irreversible tool never stage: they
 * dispatch the whole DAG in one workflow, exactly as before.
 */

import { ulid } from 'ulid'
import { getDatabase } from '../db/index.js'
import { emitProgress } from './progress.js'
import { isIrreversibleTool, irreversibleLeadingVerb } from './riskTools.js'
import { raiseCheckpointInboxItem, closeCheckpointInboxItem } from './checkpointInbox.js'
import { createTaskEnvelope, TASK_INTENTS } from './envelopes.js'
import { notifyObjectiveFinished } from './objectiveNotify.js'
import { isFallbackTask, isSafeFallbackTask } from './objectiveFallback.js'

export const GATE_TYPES = ['before_task', 'after_task']

function parseJson(s, fallback) {
  try { return JSON.parse(s) ?? fallback } catch { return fallback }
}

/** Why a task is outward/irreversible: declared tools (metadata.required_tools) and its leading title verb. */
export function taskIrreversibleTools(task) {
  if (isSafeFallbackTask(task)) return [] // saving the draft / telling the owner is the safety net, never gated like an outward step
  const meta = typeof task.metadata === 'string' ? parseJson(task.metadata, {}) : (task.metadata || {})
  const tools = Array.isArray(meta.required_tools) ? meta.required_tools : []
  const found = tools.filter(isIrreversibleTool)
  const verb = irreversibleLeadingVerb(task.title)
  if (verb) found.push(`step "${verb}"`)
  return found
}

export function objectiveNeedsStaging(objective, tasks) {
  if (!objective || objective.execution_mode === 'loop') return false
  if (objective.checkpoint_after_each_task) return true
  return tasks.some(t => t.status === 'pending' && (isFallbackTask(t) || taskIrreversibleTools(t).length > 0))
}

function approvedGateTaskIds(db, objectiveId) {
  return new Set(db.prepare(
    "SELECT task_id FROM checkpoints WHERE objective_id = ? AND checkpoint_type = 'before_task' AND status = 'approved' AND task_id IS NOT NULL"
  ).all(objectiveId).map(r => r.task_id))
}

/**
 * Decide the next stage. Pure over the rows: runnable = tasks to send to
 * QuoxFlow now, needGate = ready irreversible tasks still lacking approval.
 */
export function planNextStage(db, objective, tasks) {
  const approved = approvedGateTaskIds(db, objective.id)
  const completed = new Set(tasks.filter(t => t.status === 'completed').map(t => t.id))
  const depsOf = (t) => parseJson(t.depends_on, [])
  const gated = (t) => taskIrreversibleTools(t).length > 0 && !approved.has(t.id)
  const ready = tasks.filter(t => t.status === 'pending' && depsOf(t).every(d => completed.has(d)))
  const needGate = ready.filter(gated)
  const stage = ready.filter(t => !gated(t))
  if (!objective.checkpoint_after_each_task) {
    const inStage = new Set(stage.map(t => t.id))
    let grew = true
    while (grew) {
      grew = false
      for (const t of tasks) {
        if (t.status !== 'pending' || inStage.has(t.id) || gated(t)) continue
        if (depsOf(t).every(d => completed.has(d) || inStage.has(d))) { inStage.add(t.id); stage.push(t); grew = true }
      }
    }
  }
  stage.sort((a, b) => a.sequence_num - b.sequence_num)
  return { runnable: stage, needGate }
}

function insertCheckpoint(db, { objectiveId, taskId = null, type, title, description }) {
  const id = ulid()
  db.prepare(`
    INSERT INTO checkpoints (id, objective_id, task_id, checkpoint_type, status, title, description, created_at)
    VALUES (?, ?, ?, ?, 'pending', ?, ?, datetime('now'))
  `).run(id, objectiveId, taskId, type, title, description)
  return id
}

async function raiseBounded(db, cpId, fetchImpl) {
  try {
    const r = await Promise.race([
      raiseCheckpointInboxItem(db, cpId, fetchImpl ? { fetchImpl } : {}),
      new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'raise_timeout' }), 8000)),
    ])
    if (!r?.ok) console.warn(`[DagGates] inbox raise failed for ${cpId}: ${r?.error || r?.status} (reconciler retries)`)
  } catch (e) {
    console.warn(`[DagGates] inbox raise error for ${cpId}: ${e.message} (reconciler retries)`)
  }
}

function announceCheckpoint(objective, cpId, type, message) {
  emitProgress(objective.id, { type: 'checkpoint_created', checkpoint_id: cpId, checkpoint_type: type })
  try {
    createTaskEnvelope({
      type: 'event', from: 'service.tasks', to: 'human.user',
      intent: TASK_INTENTS.CHECKPOINT_CREATED,
      payload: { checkpoint_id: cpId, checkpoint_type: type, task_id: null, objective_title: objective.title, message },
      corrId: objective.corr_id, objectiveId: objective.id,
    })
  } catch (e) { console.warn(`[DagGates] checkpoint envelope failed: ${e.message}`) }
}

function listTitles(tasks) { return tasks.map(t => `"${t.title}"`).join(', ') }

/**
 * Park the objective behind checkpoints: one before_task per ready
 * irreversible task still lacking approval, plus an after_task when the
 * objective is in every-task mode and something has already run.
 */
export async function holdForGates(objectiveId, { needGate, afterTask, fetchImpl } = {}) {
  const db = getDatabase()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  const tasks = db.prepare('SELECT * FROM tasks WHERE objective_id = ? ORDER BY sequence_num ASC').all(objectiveId)
  const created = []
  const hasPending = (taskId) => db.prepare(
    "SELECT 1 FROM checkpoints WHERE objective_id = ? AND status = 'pending' AND checkpoint_type = 'before_task' AND task_id = ?"
  ).get(objectiveId, taskId)
  for (const t of needGate || []) {
    if (hasPending(t.id)) continue
    const tools = taskIrreversibleTools(t)
    created.push({ type: 'before_task', id: insertCheckpoint(db, {
      objectiveId, taskId: t.id, type: 'before_task',
      title: `Approve before "${t.title}" runs`,
      description: `Step "${t.title}" is outward or irreversible (${tools.join(', ')}). It will not run until you approve.\n\nObjective: ${objective.title}`,
    }) })
  }
  if (afterTask && !db.prepare("SELECT 1 FROM checkpoints WHERE objective_id = ? AND status = 'pending' AND checkpoint_type = 'after_task'").get(objectiveId)) {
    const done = tasks.filter(t => t.status === 'completed')
    const next = tasks.filter(t => t.status === 'pending')
    created.push({ type: 'after_task', id: insertCheckpoint(db, {
      objectiveId, type: 'after_task',
      title: 'Review before the next step',
      description: `Completed so far: ${listTitles(done) || 'nothing'}. Next: ${listTitles(next)}. Approve to continue.\n\nObjective: ${objective.title}`,
    }) })
  }
  db.prepare("UPDATE objectives SET status = 'paused' WHERE id = ?").run(objectiveId)
  for (const c of created) {
    announceCheckpoint(objective, c.id, c.type, 'Objective paused for review')
    await raiseBounded(db, c.id, fetchImpl)
  }
  emitProgress(objectiveId, { type: 'objective_paused_for_checkpoint', checkpoints: created.map(c => c.id) })
  return { gated: true, checkpoints: created.map(c => c.id) }
}

/** Runs when a stage's poll ends: gate, auto-advance, or finalise. */
export async function afterStageSettled(objectiveId, options = {}) {
  const db = getDatabase()
  let objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  if (!objective || objective.status !== 'running') return { action: 'none' }
  let tasks = db.prepare('SELECT * FROM tasks WHERE objective_id = ? ORDER BY sequence_num ASC').all(objectiveId)
  if (!objectiveNeedsStaging(objective, tasks) && !tasks.some(t => t.status === 'pending')) return { action: 'none' }
  if (tasks.some(t => t.status === 'running')) return { action: 'none' } // a stage is still in flight

  const { checkObjectiveCompletion } = await import('./dagUtils.js')
  if (await checkObjectiveCompletion(objectiveId)) return { action: 'completed' }
  objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  if (objective.status !== 'running') return { action: 'none' }
  tasks = db.prepare('SELECT * FROM tasks WHERE objective_id = ? ORDER BY sequence_num ASC').all(objectiveId)
  if (!tasks.some(t => t.status === 'pending')) return { action: 'none' }

  const plan = planNextStage(db, objective, tasks)
  // the on_failure fallback runs straight away: a review stop before the safety net would defeat it
  const fallbackOnly = plan.runnable.length > 0 && plan.runnable.every(isSafeFallbackTask)
  const afterTask = !!objective.checkpoint_after_each_task && tasks.some(t => t.status === 'completed') && !fallbackOnly
  if (plan.needGate.length || afterTask) {
    const held = await holdForGates(objectiveId, { needGate: plan.needGate, afterTask, fetchImpl: options.fetchImpl })
    return { action: 'gated', ...held }
  }
  if (plan.runnable.length === 0) {
    const msg = `No runnable step remains: ${listTitles(tasks.filter(t => t.status === 'pending'))} are waiting on steps that cannot complete`
    db.prepare("UPDATE objectives SET status = 'failed', completed_at = datetime('now'), error_message = ? WHERE id = ?").run(msg.slice(0, 2000), objectiveId)
    emitProgress(objectiveId, { type: 'objective_failed', message: msg })
    notifyObjectiveFinished(objectiveId).catch(() => {})
    return { action: 'failed', error: msg }
  }
  const { dispatchObjective } = await import('./objectiveDispatch.js')
  const r = await dispatchObjective(objectiveId, options)
  return { action: 'advanced', ...r }
}

/** After a gate is approved: if nothing else is pending, run the next stage. */
export async function resumeStagedObjective(objectiveId, options = {}) {
  const db = getDatabase()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  if (!objective) return { resumed: false, reason: 'not_found' }
  if (objective.status !== 'paused') return { resumed: false, reason: `status_${objective.status}`, objective_status: objective.status }
  const waiting = db.prepare(
    "SELECT COUNT(*) n FROM checkpoints WHERE objective_id = ? AND status = 'pending' AND checkpoint_type IN ('before_task','after_task')"
  ).get(objectiveId).n
  if (waiting > 0) return { resumed: false, reason: 'waiting_on_checkpoints', waiting, objective_status: 'paused' }

  db.prepare("UPDATE objectives SET status = 'running' WHERE id = ?").run(objectiveId)
  const tasks = db.prepare('SELECT * FROM tasks WHERE objective_id = ? ORDER BY sequence_num ASC').all(objectiveId)
  const plan = planNextStage(db, objective, tasks)
  if (plan.runnable.length === 0) {
    const { checkObjectiveCompletion } = await import('./dagUtils.js')
    const done = await checkObjectiveCompletion(objectiveId)
    const now = db.prepare('SELECT status FROM objectives WHERE id = ?').get(objectiveId)
    if (!done && now.status === 'running') {
      // completion scheduled the on_failure fallback (a rejected gate can end the plan here): run it now
      const again = planNextStage(db, objective, db.prepare('SELECT * FROM tasks WHERE objective_id = ? ORDER BY sequence_num ASC').all(objectiveId))
      if (again.runnable.length > 0) {
        const { dispatchObjective } = await import('./objectiveDispatch.js')
        const r2 = await dispatchObjective(objectiveId, options)
        return { resumed: true, objective_status: db.prepare('SELECT status FROM objectives WHERE id = ?').get(objectiveId).status, ...r2 }
      }
    }
    return { resumed: true, finished: !!done, objective_status: now.status }
  }
  const { dispatchObjective } = await import('./objectiveDispatch.js')
  const r = await dispatchObjective(objectiveId, options)
  const now = db.prepare('SELECT status FROM objectives WHERE id = ?').get(objectiveId)
  return { resumed: true, objective_status: now.status, ...r }
}

/** A rejected gate: an outward step is skipped with the reason, or the run stops. */
export async function rejectGateCheckpoint(objectiveId, checkpointId, { reviewer = 'a reviewer', notes = null, options = {} } = {}) {
  const db = getDatabase()
  const cp = db.prepare('SELECT * FROM checkpoints WHERE id = ? AND objective_id = ?').get(checkpointId, objectiveId)
  if (!cp) return { handled: false }
  const why = `checkpoint ${checkpointId} rejected by ${reviewer}${notes ? `: ${String(notes).slice(0, 200)}` : ''}`
  if (cp.checkpoint_type === 'before_task' && cp.task_id) {
    db.prepare("UPDATE tasks SET status = 'skipped', result = ?, completed_at = datetime('now') WHERE id = ? AND status = 'pending'")
      .run(`Skipped: ${why} (outward step not approved)`, cp.task_id)
    emitProgress(objectiveId, { type: 'task_skipped', task_id: cp.task_id, reason: why })
    return { handled: true, ...(await resumeStagedObjective(objectiveId, options)) }
  }
  if (cp.checkpoint_type === 'after_task') {
    db.prepare("UPDATE tasks SET status = 'cancelled', result = ?, completed_at = datetime('now') WHERE objective_id = ? AND status = 'pending'")
      .run(`Cancelled: ${why}`, objectiveId)
    db.prepare("UPDATE objectives SET status = 'cancelled', completed_at = datetime('now'), error_message = ? WHERE id = ?")
      .run(`Stopped: ${why}`.slice(0, 2000), objectiveId)
    emitProgress(objectiveId, { type: 'objective_failed', message: `Stopped: ${why}` })
    notifyObjectiveFinished(objectiveId).catch(() => {})
    return { handled: true, objective_status: 'cancelled' }
  }
  return { handled: false }
}

// ---------------- plan approval card ----------------

/** A decomposed plan is waiting on a human: file the card (checkpoint + inbox). */
export async function filePlanApprovalCheckpoint(objectiveId, { fetchImpl } = {}) {
  const db = getDatabase()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  if (!objective) return { ok: false, error: 'objective_not_found' }
  if (objective.status !== 'decomposed') return { ok: false, skipped: 'not_decomposed' }
  const existing = db.prepare(
    "SELECT id FROM checkpoints WHERE objective_id = ? AND checkpoint_type = 'plan_approval' AND status = 'pending'"
  ).get(objectiveId)
  if (existing) {
    await raiseBounded(db, existing.id, fetchImpl) // no-op when the card already exists
    return { ok: true, skipped: 'exists', checkpointId: existing.id }
  }
  const tasks = db.prepare('SELECT title, agent_id FROM tasks WHERE objective_id = ? ORDER BY sequence_num ASC').all(objectiveId)
  const steps = tasks.map((t, i) => `${i + 1}. ${t.title}${t.agent_id ? ` (${t.agent_id})` : ' (NO AGENT ASSIGNED)'}`).join('\n')
  const cpId = insertCheckpoint(db, {
    objectiveId, type: 'plan_approval',
    title: `Approve plan: ${objective.title}`.slice(0, 200),
    description: `Goal: "${objective.title}"\n\nPlan (${tasks.length} step${tasks.length === 1 ? '' : 's'}):\n${steps}\n\nApprove to start execution, or reject to re-plan.`,
  })
  announceCheckpoint(objective, cpId, 'plan_approval', 'Plan awaiting approval')
  await raiseBounded(db, cpId, fetchImpl)
  return { ok: true, checkpointId: cpId }
}

/** The plan was decided another way (approve-plan, scheduler): close the card. */
export function settlePlanCheckpoints(objectiveId, status = 'approved', { reviewer = 'dispatch' } = {}) {
  const db = getDatabase()
  const rows = db.prepare(
    "SELECT id FROM checkpoints WHERE objective_id = ? AND checkpoint_type = 'plan_approval' AND status = 'pending'"
  ).all(objectiveId)
  for (const r of rows) {
    db.prepare("UPDATE checkpoints SET status = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?").run(status, reviewer, r.id)
    closeCheckpointInboxItem(db, r.id, { action: status === 'approved' ? 'approve' : 'deny' })
      .catch(e => console.warn(`[DagGates] plan card close failed for ${r.id}: ${e.message} (reconciler retries)`))
  }
  return rows.length
}

// ---------------- retry ----------------

/** Reset failed/skipped steps so the objective can run again (re-approved as a plan). */
export async function retryObjective(objectiveId, options = {}) {
  const db = getDatabase()
  const objective = db.prepare('SELECT * FROM objectives WHERE id = ?').get(objectiveId)
  if (!objective) return { reset: 0, error: 'not_found' }
  if (!['failed', 'completed_with_errors'].includes(objective.status)) {
    return { reset: 0, error: `Can only retry failed or partially completed objectives (current: ${objective.status})` }
  }
  const info = db.prepare(`
    UPDATE tasks SET status = 'pending', result = NULL, completed_at = NULL, duration_ms = NULL,
      retry_count = COALESCE(retry_count, 0) + 1
    WHERE objective_id = ? AND status IN ('failed', 'skipped', 'cancelled', 'running')
  `).run(objectiveId)
  db.prepare(`
    UPDATE objectives SET status = 'decomposed', completed_at = NULL, error_message = NULL,
      tasks_failed = 0, quoxflow_execution_id = NULL, quoxflow_workflow_id = NULL
    WHERE id = ?
  `).run(objectiveId)
  emitProgress(objectiveId, { type: 'objective_retry', reset: info.changes })
  await filePlanApprovalCheckpoint(objectiveId, options).catch(() => {})
  return { reset: info.changes }
}
