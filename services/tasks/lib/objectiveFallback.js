/**
 * on_failure engine (owner, 2026-10-26): "if something goes wrong, save the draft".
 *
 * An objective created from an ask that carried a fallback clause stores metadata.on_failure (lib/fallbackClauses.js).
 * When the run ends with a failed or skipped step, checkObjectiveCompletion asks this module for the fallback BEFORE it
 * finalises. The fallback is ordinary steps (metadata.fallback = true) assigned by tool capability, so it runs on the
 * agent that actually holds the tool (notesq_create -> the NotesQ agent), carries the work so far in its prompt, and
 * reports where it saved. It is scheduled once per objective; a fallback that itself fails is not retried.
 */
import { ulid } from 'ulid'
import { getDatabase } from '../db/index.js'
import { emitProgress } from './progress.js'
import { fetchAgentCapabilities, applyToolAwareAssignment } from './agentCapabilities.js'
import { taskResultText } from './taskResultText.js'

const MAX_RESULT_CHARS = 8000
const SAFE_KINDS = new Set(['save_draft', 'notify']) // keeping work / telling the owner: not an outward act, so never gated

function parseJson(s, fallback) { try { return s ? JSON.parse(s) : fallback } catch { return fallback } }
export function taskMeta(task) { return typeof task?.metadata === 'string' ? parseJson(task.metadata, {}) : (task?.metadata || {}) }
export const isFallbackTask = (task) => taskMeta(task).fallback === true
export const isSafeFallbackTask = (task) => { const m = taskMeta(task); return m.fallback === true && SAFE_KINDS.has(m.fallback_kind) }

const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}\n[...cut]` : t }

function workSoFar(tasks) {
  return tasks.filter(t => t.status === 'completed' && taskResultText(t.result).trim())
    .map(t => `### ${t.title}\n${clip(taskResultText(t.result), MAX_RESULT_CHARS)}`).join('\n\n')
}
function whatWentWrong(tasks) {
  return tasks.filter(t => t.status === 'failed' || t.status === 'skipped')
    .map(t => `- step "${t.title}" ${t.status}: ${clip(taskResultText(t.result || 'no reason recorded').replace(/\s+/g, ' '), 300)}`).join('\n')
}

function buildPrompt(action, objective, tasks, assigned) {
  const head = `FALLBACK for the objective "${objective.title}". The run did not go to plan:\n${whatWentWrong(tasks)}\n\nThe user asked for this fallback: "${action.text}". Do it now.`
  const work = workSoFar(tasks)
  if (action.kind === 'save_draft') {
    const can = assigned.covers
    return `${head}\n\nSave everything produced so far as ONE NotesQ note: ${can ? 'call notesq_create' : 'notesq_create is not available to you, so paste the full draft in your answer instead'} with a clear title starting "Draft:", the tag "${action.tag || 'drafts'}", and the FULL text below as the body (never a summary). Then answer with exactly where it is saved (note title and id) and why the run stopped. If you cannot save it, paste the full draft in your answer.\n\nWork produced so far:\n${work}`
  }
  if (action.kind === 'notify') {
    return `${head}\n\nTell the human plainly: what went wrong, what was finished, and where it is. One short message; use send_notification if you hold it, otherwise put it in your answer.\n\nWork produced so far:\n${work || '(nothing was produced)'}`
  }
  return `${head}\n\nWork produced so far:\n${work || '(nothing was produced)'}`
}

/**
 * -> { scheduled: n, wasStaged }. Never throws: a broken fallback must not stop an objective finalising.
 * Call only when the run has ended (every step terminal) with something failed or skipped.
 */
export async function scheduleFallback(objective, tasks, { capabilities = null } = {}) {
  try {
    const db = getDatabase()
    const onFailure = parseJson(objective.metadata, {}).on_failure
    if (!onFailure || !Array.isArray(onFailure.actions) || !onFailure.actions.length) return { scheduled: 0 }
    if (tasks.some(isFallbackTask)) return { scheduled: 0, reason: 'already_scheduled' }
    if (!tasks.some(t => t.status === 'failed' || t.status === 'skipped')) return { scheduled: 0 }
    const hasWork = tasks.some(t => t.status === 'completed' && taskResultText(t.result).trim())
    const caps = capabilities || await fetchAgentCapabilities()
    const actions = onFailure.actions.filter(a => a && (a.kind !== 'save_draft' || hasWork))
    if (!actions.length) return { scheduled: 0, reason: 'nothing_to_save' }

    const insert = db.prepare(`
      INSERT INTO tasks (id, objective_id, org_id, title, agent_id, prompt, sequence_num, depends_on, priority, metadata, system_prompt, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 50, ?, ?, datetime('now'))
    `)
    let seq = tasks.reduce((m, t) => Math.max(m, Number(t.sequence_num) || 0), -1) + 1
    const made = []
    for (const action of actions) {
      const probe = { title: `Fallback: ${action.text}`.slice(0, 120), agent_id: 'quox', required_tools: Array.isArray(action.required_tools) ? action.required_tools : [] }
      applyToolAwareAssignment([probe], { agentTools: caps.agentTools, toolAgents: caps.toolAgents, fallbackAgent: 'quox' })
      const holders = (caps.agentTools?.[probe.agent_id] || [])
      const covers = probe.required_tools.every(t => holders.includes(t))
      const id = ulid()
      insert.run(id, objective.id, objective.org_id, probe.title, probe.agent_id, buildPrompt(action, objective, tasks, { covers }), seq++,
        JSON.stringify({ fallback: true, fallback_kind: action.kind, required_tools: probe.required_tools, ...(probe.metadata?.routing ? { routing: probe.metadata.routing } : {}) }),
        objective.system_prompt || null)
      made.push({ id, agent_id: probe.agent_id, title: probe.title })
    }
    db.prepare('UPDATE objectives SET task_count = task_count + ? WHERE id = ?').run(made.length, objective.id)
    db.prepare("INSERT INTO task_logs (id, objective_id, level, event, message, created_at) VALUES (?, ?, 'warn', 'fallback_scheduled', ?, datetime('now'))")
      .run(ulid(), objective.id, `on_failure: ${made.map(m => `${m.title} -> ${m.agent_id}`).join('; ')}`.slice(0, 500))
    emitProgress(objective.id, { type: 'fallback_scheduled', message: `Something went wrong; running the fallback you asked for (${onFailure.clauses?.join('; ') || 'on_failure'})`, tasks: made })
    return { scheduled: made.length, tasks: made }
  } catch (err) {
    console.warn(`[ObjectiveFallback] ${objective?.id}: could not schedule the fallback (${err.message}); the run finalises as it is`)
    return { scheduled: 0, error: err.message }
  }
}
