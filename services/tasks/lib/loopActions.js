/**
 * loopActions.js: RUNNER-MEDIATED ACTIONs (LOOP-DURABLE, 2026-10-26, ladder round 2 finding B).
 *
 * A core-local loop runs `claude -p` inside the collector container with no MCP, so it cannot call a governed Quox tool
 * ("post it to my inbox" never reached an approval; the model just said the tool was unavailable). Instead the model
 * ends a turn with one line
 *
 *     ACTION: <quox tool name> <json args>
 *
 * and the RUNNER does it, under the same governance a chat tool call has:
 *
 *   1. validate    the tool must be on the allow-list below AND be named by the loop's capability_scope
 *   2. approve     outward / irreversible actions raise a loop.approval checkpoint; the loop PAUSES until a human
 *                  approves (a deny stops the loop, exactly like any live gate)
 *   3. execute     through the collector's governed tool path (POST /api/internal/tools/execute: the same executeTool
 *                  choke, hat gate, receipts and approvals chat uses), never a side door
 *   4. feed back   the outcome goes into the next turn's prompt (loopTurns.js)
 *
 * The allow-list starts small on purpose. Adding a tool here is a governance decision, not a convenience.
 */

import { createLoopCheckpoint, LOOP_CHECKPOINT_TYPES } from './loopCheckpoints.js'
import { entryName } from './loopProviders.js'
import { mailSearch } from './loopMail.js'

const COLLECTOR_URL = process.env.COLLECTOR_URL || 'http://collector:9848'
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || ''

/**
 * approval: true = outward or irreversible, a human must approve each run.
 * summary:  one line the approver reads, built from the model's args.
 */
export const ACTION_POLICY = {
  send_notification: {
    approval: true,
    describe: 'send a notification',
    approvalNote: 'external channels need approval; a notice to your own inbox does not',
    summary: (a) => `send a notification${a.channel ? ` via ${a.channel}` : ''}${a.recipient ? ` to ${a.recipient}` : ''}: ${clip(a.title || a.message, 120)}`,
    example: '{"channel":"inbox","recipient":"me","title":"...","message":"..."}',
  },
  create_inbox_item: {
    approval: true,
    describe: 'post an item to the inbox',
    summary: (a) => `post an inbox item: ${clip(a.title, 120)}${a.description ? ` (${clip(a.description, 80)})` : ''}`,
    example: '{"title":"...","kind":"info","description":"..."}',
  },
  // QLOOP mail watch (2026-10-26): a READ of the org's synced mail through the collector's governed InboxQ tools. It
  // returns sender, subject, received time and a short snippet only (loopMail.js), so it needs no approval card.
  mail_search: {
    approval: false,
    readOnly: true, // idempotent: safe for the runner to re-run after a restart
    describe: 'search the synced mailbox (read-only: sender, subject, time, short snippet)',
    summary: (a) => `search mail${a.from ? ` from ${clip(Array.isArray(a.from) ? a.from.join(' or ') : a.from, 60)}` : ''}${a.subject ? ` about ${clip(a.subject, 60)}` : ''}`,
    example: '{"from":"Jacob UpCloud","since":"2026-10-26T14:00:00Z","limit":5}',
  },
  notesq_create: {
    approval: false,
    describe: 'save a note',
    summary: (a) => `save a note: ${clip(a.title, 120)}`,
    example: '{"title":"...","markdown":"..."}',
  },
}

const ALIASES = {
  'notes create': 'notesq_create',
  'notes_create': 'notesq_create',
  'notes.create': 'notesq_create',
  'note create': 'notesq_create',
}

/** A read-only action is idempotent: re-running it after a restart cannot repeat a side effect. */
export function isReadOnlyAction(tool) {
  return !!(ACTION_POLICY[tool] && ACTION_POLICY[tool].readOnly)
}

export const ALLOWED_ACTIONS = Object.keys(ACTION_POLICY)

const SELF_RECIPIENTS = new Set(['', 'me', 'myself', 'self', 'owner'])

/**
 * Does THIS call need a human? ACTION_POLICY.approval is the default; one exception follows the collector's own rule
 * (agentTools.js send_notification: the internal `inbox` channel returns before the approval gate, only egress channels
 * are gated): a notice to the loop owner's OWN inbox is not outward, so it is not gated. An external channel (email,
 * slack, telegram), or an inbox notice addressed to anyone else, still raises the approval card.
 */
export function actionNeedsApproval(action, objective) {
  const policy = ACTION_POLICY[action && action.tool]
  if (!policy) return true
  if (action.tool === 'send_notification') {
    const a = action.args || {}
    if (String(a.channel || '').toLowerCase() !== 'inbox') return true
    const rcpt = String(a.recipient == null ? '' : a.recipient).trim().toLowerCase()
    const owner = objective && objective.user_id ? String(objective.user_id).toLowerCase() : null
    return !(SELF_RECIPIENTS.has(rcpt) || (owner && rcpt === owner))
  }
  return policy.approval
}

function clip(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

/** The scope entry's bare tool name: `mcp__quox__send_notification` and `send_notification` are the same grant. */
function bareName(entry) {
  const n = entryName(entry)
  return n.startsWith('mcp__quox__') ? n.slice('mcp__quox__'.length) : n
}

/** The allow-listed actions this scope grants, in allow-list order. */
export function actionsInScope(scope) {
  if (!Array.isArray(scope)) return []
  const names = new Set(scope.map(bareName))
  return ALLOWED_ACTIONS.filter(a => names.has(a))
}

/** The run-rules paragraph for a loop's system prompt: only the actions it may use; '' when none. */
export function actionRulesText(scope) {
  const acts = actionsInScope(scope)
  if (acts.length === 0) return ''
  return [
    'You have no direct Quox tools. To do one of the following, end your reply with a final line `ACTION: <tool> <json args>` and the runner performs it for you (a person may be asked to approve it first), then tells you the result at the start of your next turn:',
    ...acts.map(a => `ACTION: ${a} ${ACTION_POLICY[a].example}  (${ACTION_POLICY[a].describe}${ACTION_POLICY[a].approvalNote ? `, ${ACTION_POLICY[a].approvalNote}` : (ACTION_POLICY[a].approval ? ', needs approval' : '')})`),
    'One ACTION per turn, as the last line. Do not claim an action is done until the runner has reported its result. Do not combine an ACTION with a DONE line in the same reply.',
  ].join('\n')
}

/**
 * The last `ACTION: <tool> <json>` line of a reply.
 * -> null | { tool, args, raw } | { tool, error, raw }   (error: the model can fix it next turn)
 */
export function parseAction(text) {
  const t = String(text || '')
  const re = /^[ \t>*_`#-]*ACTION:[ \t]*([A-Za-z_][A-Za-z0-9_. ]*?)[ \t]*(\{.*)?$/gm
  let m
  let found = null
  while ((m = re.exec(t)) !== null) found = m
  if (!found) return null
  const rawName = found[1].trim().replace(/\s+/g, ' ')
  const tool = ALIASES[rawName.toLowerCase()] || rawName
  const rawArgs = (found[2] || '').replace(/[`*_]+\s*$/, '').trim()
  const raw = `${rawName} ${rawArgs}`.trim()
  if (!rawArgs) return { tool, args: {}, raw }
  try {
    const args = JSON.parse(rawArgs)
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { tool, error: 'the ACTION arguments must be a JSON object', raw }
    return { tool, args, raw }
  } catch (err) {
    return { tool, error: `the ACTION arguments are not valid JSON (${err.message}); put the whole JSON object on the one ACTION line`, raw }
  }
}

/** -> { ok:true, policy } | { ok:false, error } */
export function validateAction(action, scope) {
  if (!action || !action.tool) return { ok: false, error: 'no ACTION tool named' }
  if (!ACTION_POLICY[action.tool]) {
    return { ok: false, error: `'${action.tool}' is not an action the runner can perform. The runner can perform only: ${ALLOWED_ACTIONS.join(', ')}.` }
  }
  if (!actionsInScope(scope).includes(action.tool)) {
    return { ok: false, error: `'${action.tool}' is outside this loop's capability_scope (${(scope || []).join(', ') || 'empty'}), so it was not run and no approval was raised.` }
  }
  return { ok: true, policy: ACTION_POLICY[action.tool] }
}

/**
 * Build the runner for one loop. The returned async generator takes one parsed action and yields:
 *   { type:'qloop_action_state', state }                     progress for the durable loop_state (not shown)
 *   { type:'qloop_approval', checkpointId, what }            the loop.approval card
 *   { type:'qloop_waiting', waiting }                        the pause is by design, not a stall
 *   { type:'qloop_observe', kind, text }                     one line for the watcher
 *   { type:'qloop_action_result', tool, ok, text, waitedMs } always last
 *
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.objective
 * @param {string[]} p.capabilityScope
 * @param {Function} [p.fetchFn]
 * @param {Function} [p.sleepFn]
 * @param {Function} [p.nowFn]
 * @param {number} [p.pollMs]          how often the approval is re-read
 * @param {number} [p.approvalTimeoutMs]  how long a human gets before the action is given up (the loop carries on, told so)
 * @param {Function} [p.endedFn]       () => true once a human ended the loop (a deny, a halt): stop waiting
 */
export function createActionRunner({
  db, objective, capabilityScope, fetchFn, sleepFn, nowFn = () => Date.now(),
  pollMs = 2000, approvalTimeoutMs = 60 * 60 * 1000, endedFn = () => false,
}) {
  const sleep = sleepFn || ((ms) => new Promise(r => setTimeout(r, ms)))
  const doFetch = () => fetchFn || globalThis.fetch

  async function execute(action) {
    if (action.tool === 'mail_search') {
      const r = await mailSearch({ args: action.args, orgId: objective.org_id, agentId: objective.orchestrator_agent_id || 'quox', fetchFn: doFetch() })
      return { ok: r.ok, text: r.ok ? r.text : `failed: ${r.text}` }
    }
    // "me" is not a user id: a notice to the owner's own inbox is addressed to the loop's own user
    const args = action.tool === 'send_notification' && String(action.args.channel || '').toLowerCase() === 'inbox'
      && SELF_RECIPIENTS.has(String(action.args.recipient == null ? '' : action.args.recipient).trim().toLowerCase()) && objective.user_id
      ? { ...action.args, recipient: objective.user_id } : action.args
    const resp = await doFetch()(`${COLLECTOR_URL}/api/internal/tools/execute`, {
      method: 'POST',
      signal: AbortSignal.timeout(30000),
      headers: {
        'Content-Type': 'application/json',
        'X-Quox-Source': 'task-service',
        ...(INTERNAL_SERVICE_KEY ? { 'x-service-key': INTERNAL_SERVICE_KEY } : {}),
      },
      body: JSON.stringify({
        tool: action.tool,
        input: { ...args, org_id: objective.org_id },
        // the tenant a trusted service caller acts in (collector toolExecuteOrgScope.js): without it ctx.orgId is unset and
        // create_inbox_item answers "No organization context"
        org_id: objective.org_id,
        agent_id: objective.orchestrator_agent_id || 'quox',
      }),
    })
    if (!resp.ok) return { ok: false, text: `the governed tool path answered HTTP ${resp.status}; nothing was confirmed` }
    let body = null
    try { body = await resp.json() } catch { body = null }
    if (!body || typeof body !== 'object') return { ok: false, text: 'the governed tool path returned no result; do not assume it ran' }
    if (body.success === false || body.error) return { ok: false, text: `failed: ${clip(body.error || body.message || 'the tool reported failure', 300)}` }
    if (body.status === 'held' || body.approval_id || body.approvalId) {
      return { ok: false, text: `held for a human decision (approval ${body.approval_id || body.approvalId || 'pending'}): it has NOT run yet` }
    }
    return { ok: true, text: `succeeded${body.id ? ` (id ${body.id})` : ''}${body.link ? ` ${body.link}` : ''}${body.result ? `: ${clip(typeof body.result === 'string' ? body.result : JSON.stringify(body.result), 200)}` : ''}` }
  }

  return async function* runAction(action) {
    const verdict = validateAction(action, capabilityScope)
    if (!verdict.ok) {
      yield { type: 'qloop_observe', kind: 'error', text: `ACTION refused: ${verdict.error}` }
      yield { type: 'qloop_action_result', tool: action.tool, ok: false, text: `refused: ${verdict.error}`, waitedMs: 0 }
      return
    }
    if (action.error) {
      yield { type: 'qloop_observe', kind: 'error', text: `ACTION not run: ${action.error}` }
      yield { type: 'qloop_action_result', tool: action.tool, ok: false, text: `not run: ${action.error}`, waitedMs: 0 }
      return
    }

    const what = verdict.policy.summary(action.args)
    let waitedMs = 0

    if (actionNeedsApproval(action, objective)) {
      yield { type: 'qloop_action_state', state: 'awaiting_approval' }
      const description = `Loop action needs your approval: ${action.tool} to ${what}. Approve to let the loop run it, deny to stop the loop.`
      const t0 = nowFn()
      // another gate may be pending (checkpoints do not stack): wait for it to clear, then raise ours
      let checkpointId = createLoopCheckpoint(db, objective, LOOP_CHECKPOINT_TYPES.RISK, description)
      while (!checkpointId) {
        if (endedFn() || nowFn() - t0 >= approvalTimeoutMs) break
        await sleep(pollMs)
        checkpointId = createLoopCheckpoint(db, objective, LOOP_CHECKPOINT_TYPES.RISK, description)
      }
      if (!checkpointId) {
        yield { type: 'qloop_action_result', tool: action.tool, ok: false, text: 'could not raise the approval (another review is still open); it was not run', waitedMs: nowFn() - t0 }
        return
      }
      yield { type: 'qloop_approval', checkpointId, what: `${action.tool}: ${what}` }
      yield { type: 'qloop_waiting', waiting: true }
      let status = 'pending'
      for (;;) {
        try { status = db.prepare('SELECT status FROM checkpoints WHERE id = ?').get(checkpointId)?.status || 'pending' } catch { status = 'pending' }
        if (status !== 'pending') break
        if (endedFn()) break
        if (nowFn() - t0 >= approvalTimeoutMs) break
        await sleep(pollMs)
      }
      waitedMs = nowFn() - t0
      yield { type: 'qloop_waiting', waiting: false }
      if (status === 'pending') {
        const text = endedFn() ? 'the loop was ended while the approval was open; it was not run' : 'nobody approved it in time; it was NOT run'
        yield { type: 'qloop_observe', kind: 'approval', text: `${action.tool} not approved: ${text}` }
        yield { type: 'qloop_action_result', tool: action.tool, ok: false, text, waitedMs }
        return
      }
      if (status !== 'approved') {
        yield { type: 'qloop_observe', kind: 'approval', text: `${action.tool} was denied` }
        yield { type: 'qloop_action_result', tool: action.tool, ok: false, denied: true, text: 'a person DENIED it; it was not run', waitedMs }
        return
      }
      yield { type: 'qloop_observe', kind: 'approval', text: `${action.tool} approved, running it` }
    }

    yield { type: 'qloop_action_state', state: 'executing' }
    let out
    try { out = await execute(action) } catch (err) {
      // unknown whether it landed: say so, never "failed cleanly"
      out = { ok: false, text: `could not be confirmed (${err.message}); it may or may not have run` }
    }
    yield { type: 'qloop_observe', kind: out.ok ? 'milestone' : 'error', text: `ACTION ${action.tool} ${out.ok ? 'done' : 'did not complete'}: ${out.text}` }
    yield { type: 'qloop_action_result', tool: action.tool, ok: out.ok, text: out.text, waitedMs }
  }
}
