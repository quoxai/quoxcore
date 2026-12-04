// APPROVALS (owner rule 2026-10-25: "approval cards must name the target"): the one place that turns a pending
// checkpoint into the card's WHAT / target / who / conversation lines. Every checkpoint type the service can file
// has a describer in CHECKPOINT_DESCRIBERS (test/approvalKindsDescribed.test.js enumerates the types and fails on a
// new one without it). An unknown type still falls back to a card that names the objective by title and id.
import { isIrreversibleTool } from './riskTools.js'

const clip = (v, n) => {
  const s = String(v == null ? '' : v).replace(/[\r\n`]+/g, ' ').replace(/\s+/g, ' ').trim()
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}
const parse = (s) => { try { return JSON.parse(s) ?? {} } catch { return {} } }
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

function objectiveRef(cp) {
  const title = clip(cp.objective_title || '', 80)
  return { title, target: `${cp.objective_execution_mode === 'loop' ? 'loop' : 'objective'} '${title || 'untitled'}' (${cp.objective_id})` }
}
const isLoop = (cp) => cp.objective_execution_mode === 'loop'

/** What a loop gate's description says: the part after the lead-in, for the summary. */
const loopActionOf = (description) => {
  const m = String(description || '').match(/^Loop action needs your approval:\s*([A-Za-z0-9_.]+) to (.*?)\.\s*Approve to let the loop run it/s)
  return m ? { tool: m[1], what: clip(m[2], 200) } : null
}

export const CHECKPOINT_DESCRIBERS = {
  plan_approval: (cp, { title }) => ({
    action: 'approve plan',
    summary: `approve the plan for objective '${title}' and let it start running; reject it to re-plan`,
  }),
  before_start: (cp, { title }) => (isLoop(cp)
    ? { action: 'start loop', summary: `start the loop '${title}'; it runs turn by turn once approved and can be halted at any time` }
    : { action: 'start objective', summary: `start objective '${title}' (nothing runs until you approve)` }),
  before_task: (cp, { title }) => {
    const meta = parse(cp.task_metadata)
    const tools = (Array.isArray(meta.required_tools) ? meta.required_tools : []).filter(isIrreversibleTool)
    const step = clip(cp.task_title || cp.title || 'a step', 100)
    return {
      action: 'run step',
      summary: `run step '${step}'${tools.length ? ` (uses ${tools.join(', ')})` : ''} of objective '${title}'; it is outward or irreversible and will not run until you approve`,
    }
  },
  after_task: (cp, { title }) => ({
    action: 'continue objective',
    summary: `let objective '${title}' continue to its next step after reviewing what has run so far: ${clip(cp.description, 160)}`,
  }),
  loop_risk_action: (cp, { title }) => {
    const a = loopActionOf(cp.description)
    return a
      ? { action: `run loop action ${a.tool}`, summary: `let the loop '${title}' ${a.what} (${a.tool}); denying it stops the loop` }
      : { action: 'run loop action', summary: `let the loop '${title}' run a risky action: ${clip(cp.description, 160)}; denying it stops the loop` }
  },
  loop_budget_threshold: (cp, { title }) => ({
    action: 'keep loop running',
    summary: `let the loop '${title}' keep running past its budget threshold: ${clip(cp.description, 160)}`,
  }),
  loop_interval: (cp, { title }) => ({
    action: 'keep loop running',
    summary: `let the loop '${title}' carry on after its interval review: ${clip(cp.description, 160)}`,
  }),
}

/**
 * @param {object} cp a checkpoint row joined with its objective (objective_title, objective_execution_mode, metadata,
 *   orchestrator_agent_id, user_id) and, for task gates, its task (task_title, task_metadata)
 * @returns {{what:{action,target,summary}, asked_by:string, conversation_id:string|null}}
 */
export function describeCheckpoint(cp) {
  const ref = objectiveRef(cp)
  const kind = String(cp.checkpoint_type || 'checkpoint')
  const fn = CHECKPOINT_DESCRIBERS[kind]
  const body = fn
    ? fn(cp, ref)
    : { action: `review ${kind.replace(/_/g, ' ')}`, summary: `review the ${kind} gate of objective '${ref.title}': ${clip(cp.description || cp.title, 160)}` }
  const meta = parse(cp.objective_metadata)
  const conversation_id = meta?.chat?.conversation_id || null
  const asked_by = cp.orchestrator_agent_id || cp.user_id || 'unknown'
  return {
    what: { action: body.action, target: ref.target, summary: clip(body.summary, 280) },
    asked_by: String(asked_by),
    conversation_id,
  }
}
