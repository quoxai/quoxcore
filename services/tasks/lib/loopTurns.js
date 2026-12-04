/**
 * loopTurns.js — QLOOP runner semantics (2026-10-26): a loop LOOPS.
 *
 * A `claude -p` invocation ends when the model's reply ends, so one invocation is one TURN, not the whole loop.
 * For a loop that carries a done criterion (objectives.loop_until) the runner drives the turns itself:
 *
 *   turn ends with `DONE: <evidence>`  -> the goal is met: the loop is done (the evidence becomes a milestone).
 *   anything else (`NEXT: ...` or not) -> the runner starts the next turn in the SAME conversation (--resume),
 *                                         after the cadence wait if the loop has one, until DONE, the turn limit
 *                                         (max_iterations) or the time limit (max_duration_ms).
 *   turn dies with no result           -> retried ONCE; a second death fails the loop and names the cause.
 *
 * The model is never asked to sleep: cadence (objectives.loop_every_seconds) is a runner wait, its next turn time is
 * persisted in objectives.loop_state, and resumeLoopObjective (loopDispatch.js) picks a waiting loop up after a restart.
 *
 * This module is the runner brain and has no I/O of its own beyond the objectives row: spawning a turn is injected
 * (`spawnTurn`), so the same driver serves the core-local runner and the fleet runner, which both sit behind the one
 * loopSpawner seam.
 *
 * It yields the SAME event vocabulary the single-shot path consumes (assistant / user / ... / one final `result`),
 * plus four runner events the consumer understands: qloop_iteration, qloop_observe, qloop_limit, and a final
 * seam_error naming the cause when a turn could not be completed.
 */

import { actionRulesText, actionsInScope, isReadOnlyAction, parseAction } from './loopActions.js'
import { parseSince } from './loopMail.js'

export const MIN_EVERY_SECONDS = 30
export const MAX_EVERY_SECONDS = 3600
/** Cap on model messages inside ONE turn (a turn is one step; the loop's own cap is max_iterations turns). */
export const PER_TURN_MESSAGE_CAP = 40
const WAIT_SLICE_MS = 1000
/** A crashed turn is retried once, after this beat: a box that is overloaded right now (a timeout, not a bug) gets a moment. */
export const RETRY_DELAY_MS = 10_000
/** A turn that could not START (infrastructure) is retried this many times, the beat doubling each time (10s, 20s, 40s). */
export const INFRA_MAX_RETRIES = 3

const TERMINAL = new Set(['failed', 'completed', 'completed_with_errors', 'cancelled', 'aborted'])

export function validateEverySeconds(v) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return { ok: false, error: `every_seconds must be a whole number of seconds between ${MIN_EVERY_SECONDS} and ${MAX_EVERY_SECONDS}` }
  if (v < MIN_EVERY_SECONDS || v > MAX_EVERY_SECONDS) return { ok: false, error: `every_seconds must be between ${MIN_EVERY_SECONDS} and ${MAX_EVERY_SECONDS} seconds (got ${v})` }
  return { ok: true, value: v }
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const MAX_DONE_CHECKS = 5

/** A named workspace is one safe path segment, org-scoped on the collector (never a path the caller chooses). */
export function validateWorkspaceKey(v) {
  if (typeof v !== 'string' || !KEY_RE.test(v)) return { ok: false, error: 'workspace must be 1-64 characters: letters, digits, dot, dash or underscore, starting with a letter or digit' }
  return { ok: true, value: v }
}

/**
 * Runner-verified done checks. Same rules the collector applies when it runs them (collector/lib/loopWorkspace.js),
 * so a bad one is refused at create instead of failing every turn. -> { ok, list } | { ok:false, error }
 */
export function validateDoneCheck(v) {
  const list = Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : null)
  if (!list || list.length === 0) return { ok: false, error: 'done_check must be a check or a list of checks' }
  if (list.length > MAX_DONE_CHECKS) return { ok: false, error: `done_check allows at most ${MAX_DONE_CHECKS} checks` }
  for (const c of list) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) return { ok: false, error: 'each done_check must be an object' }
    if (c.kind === 'file_exists') {
      if (typeof c.path !== 'string' || !c.path.trim() || c.path.length > 300) return { ok: false, error: 'done_check file_exists needs a path (relative to the loop workspace)' }
      if (c.path.startsWith('/') || /^[A-Za-z]:/.test(c.path) || c.path.split(/[\\/]/).includes('..')) return { ok: false, error: 'done_check path must be relative and stay inside the loop workspace' }
    } else if (c.kind === 'command_ok') {
      if (typeof c.command !== 'string' || !c.command.trim() || c.command.length > 500) return { ok: false, error: 'done_check command_ok needs a command (max 500 characters)' }
    } else if (c.kind === 'mail_arrived') {
      // QLOOP mail watch: the runner reads the synced mailbox itself (loopMail.js). Needs something to look for.
      const text = (k) => typeof c[k] === 'string' && c[k].trim() && c[k].length <= 200
      // `from` may be a list of senders (1-5): the check is met by mail from ANY of them
      const fromList = Array.isArray(c.from) && c.from.length >= 1 && c.from.length <= 5 && c.from.every(f => typeof f === 'string' && f.trim() && f.length <= 200)
      if (!text('from') && !fromList && !text('subject')) return { ok: false, error: 'done_check mail_arrived needs a from or a subject to look for (max 200 characters)' }
      if (c.account !== undefined && c.account !== null && !text('account')) return { ok: false, error: 'done_check mail_arrived account must be a mailbox address or id' }
      if (c.since !== undefined && c.since !== null && !Number.isFinite(parseSince(c.since))) return { ok: false, error: 'done_check mail_arrived since must be a date (ISO time); leave it out to mean "after the loop started"' }
    } else {
      return { ok: false, error: 'done_check kind must be file_exists, command_ok or mail_arrived' }
    }
  }
  return { ok: true, list: list.map(c => (c.kind === 'file_exists' ? { kind: c.kind, path: c.path }
    : c.kind === 'mail_arrived' ? { kind: c.kind, ...(c.from ? { from: Array.isArray(c.from) ? c.from.map(f => f.trim()) : c.from } : {}), ...(c.subject ? { subject: c.subject } : {}), ...(c.account ? { account: c.account } : {}), ...(c.since ? { since: c.since } : {}) }
      : { kind: c.kind, command: c.command })) }
}

/** The loop protocol, appended to the loop's system prompt. */
export function loopProtocolText(until, everySeconds, scope = null) {
  return [
    `You are running as a QLoop: a loop of turns, one step per turn. Done criterion: ${until}`,
    'Work ONE step per turn, then end your reply. The runner calls you again for the next turn and you keep this conversation.',
    'When the done criterion is met, end your reply with a final line `DONE: <the evidence that it is met>`. Otherwise end with a final line `NEXT: <what you will do next turn>`.',
    'Never claim DONE unless the criterion is met and you can state the evidence.',
    'If you cannot meet the goal (a tool you need is missing, access is denied, it cannot be done), end your reply with a final line `GAVE UP: <why>` instead of DONE. Never write DONE for a goal that was not met.',
    "Your working directory is the loop's workspace: files you create there persist across turns and restarts. Use relative paths.",
    everySeconds
      ? `The runner waits ${everySeconds} seconds between turns. Never sleep, wait or poll inside a turn: ending your reply is how you wait.`
      : 'Never sleep, wait or poll inside a turn: end your reply and the runner continues.',
    // LOOP-DURABLE: runner-mediated actions (empty unless the scope grants one)
    actionRulesText(scope),
  ].filter(Boolean).join('\n')
}

/** `DONE: evidence` on its own line (the LAST such line wins) -> evidence string, else null. */
export function parseDone(text) {
  const t = String(text || '')
  let found = null
  const re = /^[ \t>*_`#-]*DONE:[ \t]*(.*)$/gim
  let m
  while ((m = re.exec(t)) !== null) found = (m[1] || '').replace(/[*_`]+\s*$/, '').trim() || 'done'
  return found
}

/** `GAVE UP: why` on its own line (the LAST such line wins) -> why string, else null. */
export function parseGaveUp(text) {
  const t = String(text || '')
  let found = null
  const re = /^[ \t>*_`#-]*GAVE[ _]UP:[ \t]*(.*)$/gim
  let m
  while ((m = re.exec(t)) !== null) found = (m[1] || '').replace(/[*_`]+\s*$/, '').trim() || 'no reason given'
  return found
}

// A DONE line that plainly says the goal was not met is a give-up, not a success (live false green 2026-10-26:
// "DONE: Not met. No inbox tools were available, so the mailbox was never checked").
const UNMET_START = /^[\s"'*_`(\[-]*(?:i\s+(?:was\s+|am\s+)?)?(not met|not done|not achieved|couldn'?t|could not|unable|never checked|no\b[^.;:]{0,40}\btools?\b)/i
const UNMET_ANY = /\b(goal|criterion|criteria)\s+(was\s+|is\s+|were\s+)?not\s+met\b|\bnot met\b|\bnever checked\b|\bno\b[^.;:]{0,40}\btools?\s+(were|was|are|is)\s+(available|accessible)\b/i
export function doneSaysUnmet(evidence) {
  const e = String(evidence || '')
  return UNMET_START.test(e) || UNMET_ANY.test(e)
}

export function parseNext(text) {
  const t = String(text || '')
  let found = null
  const re = /^[ \t>*_`#-]*NEXT:[ \t]*(.*)$/gim
  let m
  while ((m = re.exec(t)) !== null) found = (m[1] || '').replace(/[*_`]+\s*$/, '').trim()
  return found
}

function fmtSecs(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  return s >= 120 ? `${Math.round(s / 60)} min` : `${s}s`
}

/** The user message for one turn. */
export const DEFAULT_MAX_DURATION_MS = 7200000
export const MAIL_WATCH_MAX_MS = 72 * 3600 * 1000
/** The longest time box a loop may ask for: 72h for a MAIL-ONLY watch (the runner polls with no model turns), 2h for any other loop. */
export function maxDurationCapMs(doneCheck) {
  let list = doneCheck
  if (typeof list === 'string') { try { list = JSON.parse(list) } catch { list = null } }
  const mailOnly = Array.isArray(list) && list.length > 0 && list.every(c => c && c.kind === 'mail_arrived')
  return mailOnly ? MAIL_WATCH_MAX_MS : DEFAULT_MAX_DURATION_MS
}

export function buildTurnPrompt({ iteration, maxTurns, usedMs, maxDurationMs, lastByTurns, lastByTime, everySeconds, retryCause = null, rejected = null, first = false, body = '', restarted = false, actionNote = null }) {
  const lines = []
  if (first && body) lines.push(body, '')
  lines.push(`Turn ${iteration} of at most ${maxTurns}. Time used ${fmtSecs(usedMs)} of ${fmtSecs(maxDurationMs)}.`)
  if (rejected) lines.push(`Your DONE was not accepted. The runner checked for itself: ${rejected}. The criterion is not met yet; keep going.`)
  if (actionNote) lines.push(actionNote)
  if (restarted) lines.push('The service restarted while you were working on this turn, and your conversation was resumed. Carry on from exactly where you stopped and finish this step. Do not repeat steps that already completed: check the workspace first.')
  else if (retryCause) lines.push(`Your previous attempt at this turn was cut off (${retryCause}). Redo that step and carry on.`)
  else if (!first) lines.push('Continue: do the next step toward the done criterion.')
  if (lastByTime) {
    lines.push(`This is the last turn: the time budget leaves no room for another${everySeconds ? ` (turns are ${everySeconds}s apart)` : ''}. After doing this step, report a short summary of the whole run as your answer and end with a final line \`DONE: <summary>\`.`)
  } else if (lastByTurns) {
    lines.push('This is the last turn allowed. If the done criterion is still not met after this step, say plainly what remains and end with `NEXT:`.')
  }
  return lines.join('\n')
}

export function parseLoopState(raw) {
  if (!raw) return null
  try {
    const st = typeof raw === 'string' ? JSON.parse(raw) : raw
    return st && typeof st === 'object' ? st : null
  } catch { return null }
}

function lastTextOf(event, prev) {
  if (event?.type !== 'assistant') return prev
  const c = event?.message?.content
  if (!Array.isArray(c)) return prev
  const texts = c.filter(b => b?.type === 'text' && b.text).map(b => b.text)
  return texts.length ? texts.join('\n') : prev
}

/**
 * The turn driver.
 *
 * @param {object} p
 * @param {object} p.db
 * @param {object} p.objective        the consumer's objective object; loop_session_id is kept pointing at the live turn
 * @param {{sessionId:string, events:AsyncIterable}|null} p.initial   the first turn, already spawned (null: resume a waiting loop)
 * @param {Function} p.spawnTurn      async ({ iteration, payloadText, resumeId, maxDurationMs, retry }) => { sessionId, events }
 * @param {Function} [p.nowFn]
 * @param {Function} [p.sleepFn]
 * @param {Function} [p.verifyDone]   async (checks) => { met, results:[{met,reason}] }: the runner's own check of the loop's done_check
 * @param {string} [p.firstBody]      the objective text, re-sent if turn 1 must be retried before a conversation id exists
 * @param {object}   [p.control]      shared with the consumer: { noRetry, waitedMs }
 * @param {Function} [p.runAction]    async generator (action) => events, last one qloop_action_result: runner-mediated ACTIONs (loopActions.js)
 * @param {boolean}  [p.interruptedTurn]  resume a loop whose turn was cut off by a restart (the caller already judged it safe)
 */
export async function* runLoopTurns({ db, objective, initial, spawnTurn, nowFn = () => Date.now(), sleepFn, control = {}, firstBody = '', verifyDone = null, runAction = null, interruptedTurn = false }) {
  const sleep = sleepFn || ((ms) => new Promise(r => setTimeout(r, ms)))
  const every = objective.loop_every_seconds > 0 ? objective.loop_every_seconds * 1000 : 0
  const maxTurns = Math.max(1, objective.max_iterations || 5)
  const maxDurationMs = objective.max_duration_ms > 0 ? objective.max_duration_ms : 30 * 60 * 1000
  control.waitedMs = control.waitedMs || 0

  let st = parseLoopState(objective.loop_state)
  if (!st || st.v !== 1) st = { v: 1, phase: 'running', iteration: 1, claude_session_id: null, started_ms: nowFn(), next_turn_at: null }
  const deadline = () => st.started_ms + maxDurationMs
  const persist = () => {
    // iteration_count = loop turns COMPLETED (the roster row's "N turns"): the turn in progress is not counted yet
    const completed = Math.max(0, (Number(st.iteration) || 0) - (st.phase === 'running' ? 1 : 0))
    try { db.prepare('UPDATE objectives SET loop_state = ?, iteration_count = ? WHERE id = ?').run(JSON.stringify(st), completed, objective.id) } catch (err) {
      console.error(`[LoopTurns] could not persist loop_state for ${objective.id}:`, err.message)
    }
  }
  const ended = () => {
    try { return TERMINAL.has(db.prepare('SELECT status FROM objectives WHERE id = ?').get(objective.id)?.status) } catch { return false }
  }
  const use = (spawned) => {
    objective.loop_session_id = spawned.sessionId
    try { db.prepare('UPDATE objectives SET loop_session_id = ? WHERE id = ?').run(spawned.sessionId, objective.id) } catch { /* the consumer's copy is what interrupts use */ }
    return spawned
  }
  const timing = (iteration, turnStart) => ({
    lastByTurns: iteration >= maxTurns,
    lastByTime: !!every && turnStart + every >= deadline(),
    usedMs: Math.max(0, turnStart - st.started_ms),
  })
  const promptFor = (iteration, turnStart, extra = {}) => buildTurnPrompt({
    iteration, maxTurns, maxDurationMs, everySeconds: objective.loop_every_seconds || 0, ...timing(iteration, turnStart), ...extra,
  })
  const claudeMessage = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })

  const doneChecks = (() => { const v = objective.loop_done_check ? validateDoneCheck(parseLoopState(objective.loop_done_check) || null) : null; return v && v.ok ? v.list : null })()
  // QLOOP mail watch: a loop whose done check is a mail arrival. The runner polls the mailbox itself between turns (a model
  // turn per tick would burn the turn cap in minutes), and when the mail is verified it gives the model ONE final turn to
  // send the owner a notice naming sender, subject and time (if the scope grants send_notification).
  const mailOnly = !!(doneChecks && doneChecks.length && doneChecks.every(c => c.kind === 'mail_arrived'))
  const wantsNotice = (() => {
    let scope = objective.capability_scope
    if (typeof scope === 'string') { try { scope = JSON.parse(scope) } catch { scope = null } }
    return !!(mailOnly && actionsInScope(scope).includes('send_notification'))
  })()
  const noticePrompt = (reason) => {
    const more = stillWatchingNote()
    return more ? `${noticeBody(reason).replace('the runner finishes the loop once the notice is sent', 'the runner carries on with the watch after the notice')}${more}` : noticeBody(reason)
  }
  // SEVERAL SENDERS: the other senders still unseen when this notice is written (the arrival being noticed is not yet marked seen)
  const stillWatchingNote = () => {
    const remaining = mailSenders ? mailSenders.filter(f => !st.mail_seen[f] && f !== st.mail_sender) : []
    if (!remaining.length) return ''
    return ` The watch is NOT over: the runner is still watching for ${remaining.join(' and ')} and keeps running until ${remaining.length > 1 ? 'they arrive' : 'it arrives'} or the time box ends. In your reply and the notice, say only that this one arrived and that ${remaining.join(' and ')} ${remaining.length > 1 ? 'are' : 'is'} still being watched. Do not say or imply the loop is stopping, finished or ending, and do not ask the owner to recreate or restart it.`
  }
  const noticeBody = (reason) => `The runner checked the mailbox itself and the mail you were waiting for HAS arrived (${reason}). Final step: tell the owner. End your reply with exactly one final line \`ACTION: send_notification {"channel":"inbox","recipient":"me","title":"<short title>","message":"<the sender, the subject and the time received>"}\`. That is a notice in the owner's own Quox inbox, not an email to anyone. Do not write DONE; the runner finishes the loop once the notice is sent.`
  // SEVERAL SENDERS: one mail_arrived check whose `from` is a list. Each sender, on its first verified arrival, gets one notice
  // turn and the loop keeps watching; it is done when every sender has arrived (or the time box ends). Which senders have
  // arrived lives in loop state (st.mail_seen), so a restart does not re-notify or forget.
  const mailSenders = mailOnly && doneChecks.length === 1 && Array.isArray(doneChecks[0].from) && doneChecks[0].from.length > 1 ? doneChecks[0].from : null
  if (mailSenders && !st.mail_seen) st.mail_seen = {}
  /** Per sender "arrived 19:55 UTC" / "not yet", for the end reason of a watch that ran out of time. */
  const mailSenderSummary = () => !mailSenders ? null : mailSenders.map(f => {
    const seen = st.mail_seen[f]
    if (!seen) return { from: f, arrived: false }
    const at = typeof seen === 'string' ? /received (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(seen) : null
    return { from: f, arrived: true, at: at ? at[1] : null }
  })
  const allSeen = () => !!mailSenders && mailSenders.every(f => st.mail_seen[f])
  const markSeen = () => { if (mailSenders && st.mail_sender) { st.mail_seen[st.mail_sender] = st.mail_found || true; st.mail_sender = null; st.mail_found = null; persist() } }
  /** -> { met, reason } ; a verifier that cannot answer is "not verified", never "verified" */
  const verify = async () => {
    if (mailSenders) {
      const pending = mailSenders.filter(f => !st.mail_seen[f])
      if (pending.length === 0) return { met: true, reason: 'every named sender has arrived', all: true }
      const notes = []
      for (const f of pending) {
        try {
          const r = await verifyDone([{ ...doneChecks[0], from: f }], { startedMs: st.started_ms })
          const results = (r && r.results) || []
          if (r && r.met) return { met: true, sender: f, reason: results.map(x => x.reason).join('; ') || `mail from ${f} arrived` }
          notes.push(results.filter(x => !x.met).map(x => x.reason).join('; ') || `no mail from ${f} yet`)
        } catch (err) { notes.push(`could not be verified: ${err.message}`) }
      }
      return { met: false, reason: notes.join('; ') }
    }
    try {
      const r = await verifyDone(doneChecks, { startedMs: st.started_ms })
      const results = (r && r.results) || []
      if (r && r.met) return { met: true, reason: results.map(x => x.reason).join('; ') || 'the done check passed' }
      return { met: false, reason: results.filter(x => !x.met).map(x => x.reason).join('; ') || 'the done check did not pass' }
    } catch (err) {
      return { met: false, reason: `could not be verified: ${err.message}` }
    }
  }
  let rejectNote = null
  let actionNote = null
  let restartResume = false

  let current = initial ? use(initial) : null
  let turnStart = nowFn()
  let retries = 0
  let retryCause = null

  // RESUME after a restart: the loop was waiting for its next turn.
  if (!current) {
    if (st.phase === 'running' && interruptedTurn) {
      // LOOP-DURABLE: the turn was cut off by a restart: same turn number, same conversation (--resume)
      restartResume = true
      // the turn had finished and the runner was mid-way through a READ-ONLY action: re-run it (idempotent) and carry on
      if (st.action && st.action.state === 'executing' && isReadOnlyAction(st.action.tool) && st.action.args) {
        const line = `ACTION: ${st.action.tool} ${JSON.stringify(st.action.args)}`
        restartResume = false
        current = { events: [
          { type: 'assistant', message: { id: 'qloop-rerun', content: [{ type: 'text', text: line }] } },
          { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 0, output_tokens: 0 } },
        ] }
        st.action = null
      }
    } else if (st.phase !== 'waiting') {
      yield { type: 'seam_error', message: `Loop could not be resumed: it was not waiting between turns (phase ${st.phase}), so the turn that was running when the service restarted cannot be picked up. Recreate the loop to run it again.` }
      return
    } else {
      const ok = await waitUntil(st.next_turn_at)
      if (!ok) return
      st.iteration += 1
    }
    // fall through to the spawn below
  } else {
    st.phase = 'running'
    persist()
  }

  async function waitUntil(ts) {
    for (;;) {
      if (ended() || control.noRetry) return false
      const rem = ts - nowFn()
      if (rem <= 0) return true
      const slice = Math.min(rem, WAIT_SLICE_MS)
      await sleep(slice)
      control.waitedMs += slice
    }
  }

  async function spawnCurrent(extra = {}) {
    turnStart = nowFn()
    const remaining = Math.max(1000, deadline() - turnStart)
    // no conversation to resume (turn 1 died before it reported one): start over with the whole brief
    const fresh = !st.claude_session_id
    const text = promptFor(st.iteration, turnStart, { ...(fresh ? { ...extra, first: true, body: firstBody } : extra), rejected: rejectNote, actionNote, restarted: restartResume })
    rejectNote = null
    actionNote = null
    restartResume = false
    return use(await spawnTurn({
      iteration: st.iteration,
      payloadText: claudeMessage(text),
      resumeId: st.claude_session_id,
      maxDurationMs: remaining,
      retry: !!extra.retryCause,
    }))
  }

  for (;;) {
    if (!current) {
      // start (or retry) a turn
      st.phase = 'running'
      st.next_turn_at = null
      persist()
      try {
        current = await spawnCurrent(retryCause ? { retryCause } : {})
      } catch (err) {
        // a turn that could not even START is the platform's trouble (collector busy / restarting), not the task's:
        // flagged so it gets the longer retry budget and is reported as infrastructure
        current = { events: [{ type: 'seam_error', infrastructure: true, message: `the turn could not be started: ${err.message}` }] }
      }
    }
    yield { type: 'qloop_iteration', iteration: st.iteration, max: maxTurns }

    let resultEv = null
    let heldSeam = null
    let lastText = ''
    for await (const ev of current.events) {
      if (ev && ev.type === 'system' && ev.subtype === 'init' && ev.session_id && ev.session_id !== st.claude_session_id) {
        st.claude_session_id = ev.session_id
        persist()
      }
      if (ev && ev.type === 'seam_error') { heldSeam = ev; continue }
      if (ev && ev.type === 'result') { resultEv = ev; continue }
      lastText = lastTextOf(ev, lastText)
      yield ev
    }
    current = null

    if (ended()) return // a human halted it, or the consumer finished it

    const good = resultEv && !resultEv.is_error
    if (good) {
      retries = 0
      retryCause = null
      // LOOP-DURABLE: a turn that ends with an ACTION is carried out by the runner first; DONE is judged on a later turn,
      // after the model has seen what the action did.
      const action = runAction ? parseAction(lastText) : null
      let res = null
      if (action) {
        for await (const ev of runAction(action)) {
          if (ev.type === 'qloop_action_state') { st.action = { tool: action.tool, state: ev.state, args: action.args }; persist(); continue }
          if (ev.type === 'qloop_action_result') { res = ev; continue }
          yield ev
        }
        st.action = null
        persist()
        if (res && res.waitedMs > 0) {
          // a human's time on an approval is not the loop's working time
          st.started_ms += res.waitedMs
          control.waitedMs += res.waitedMs
          persist()
        }
        if (ended()) return // denied or halted while the approval was open
        actionNote = res
          ? `Result of your ACTION ${action.tool}: ${res.ok ? 'SUCCEEDED' : 'FAILED'}. ${res.text}`
          : `Result of your ACTION ${action.tool}: FAILED. The runner returned nothing.`
      }
      const doneClaim = action ? null : parseDone(lastText)
      const gaveUp = action ? null : (parseGaveUp(lastText) || (doneClaim && doneSaysUnmet(doneClaim) ? doneClaim : null))
      const claimed = gaveUp ? null : doneClaim
      let evidence = null
      let handoff = false
      if (action) {
        // no DONE this turn, except the final notice of a mail watch: the mail is verified, the model has now sent (or
        // failed to send) the notice, and the loop's work is done either way (the evidence says which)
        if (st.mail_found && action.tool === 'send_notification') {
          const outcome = `${st.mail_found}; ${res && res.ok ? 'the notice was sent to your inbox' : `the notice did NOT go out (${res ? res.text : 'the runner returned nothing'})`}`
          if (mailSenders) {
            markSeen()
            if (allSeen()) evidence = `${Object.values(st.mail_seen).join(' | ')}; every named sender has arrived`
            else yield { type: 'qloop_observe', kind: 'milestone', text: `${outcome}. Still watching for ${mailSenders.filter(f => !st.mail_seen[f]).join(', ')}.` }
          } else evidence = outcome
        }
      } else if (doneChecks && verifyDone) {
        // The runner's own check has the last word: a claim without the evidence is not accepted, and the evidence
        // without a claim is enough (the check IS the definition of done).
        const v = await verify()
        if (v.met && mailSenders && !wantsNotice && !v.all) {
          st.mail_sender = v.sender; st.mail_found = v.reason; markSeen()
          if (allSeen()) evidence = `${claimed || 'the done check passed'} (verified: every named sender has arrived)`
        } else if (v.met && wantsNotice && !st.mail_found && !v.all && st.iteration < maxTurns) {
          st.mail_found = v.reason
          if (mailSenders) st.mail_sender = v.sender
          persist()
          yield { type: 'qloop_observe', kind: 'milestone', text: `${v.reason}. Sending the notice.` }
          actionNote = noticePrompt(v.reason)
          handoff = true
        } else if (v.met) evidence = `${claimed || 'the done check passed'} (verified: ${v.reason})`
        else if (claimed) {
          rejectNote = v.reason
          yield { type: 'qloop_observe', kind: 'error', text: `DONE claim not accepted: ${v.reason}` }
        }
      } else if (claimed) evidence = claimed
      if (evidence) {
        st.phase = 'done'
        persist()
        yield { type: 'qloop_observe', kind: 'milestone', text: `DONE: ${evidence}` }
        yield resultEv
        return
      }
      if (gaveUp) {
        st.phase = 'ended'
        persist()
        yield { type: 'qloop_limit', reason: 'gave_up', why: gaveUp, iteration: st.iteration }
        return
      }
      if (handoff) { st.iteration += 1; continue }
      // QLOOP mail watch: no model turn is spent waiting for the mail; the runner reads the mailbox every cadence.
      if (mailOnly && verifyDone && every && !st.mail_found) {
        let pollAt = Math.max(nowFn(), turnStart + every)
        let announced = false
        for (;;) {
          if (pollAt >= deadline()) {
            st.phase = 'ended'
            persist()
            yield { type: 'qloop_limit', reason: 'time', timebox: false, noMail: true, mailSenders: mailSenderSummary(), iteration: st.iteration }
            return
          }
          st.phase = 'waiting'
          st.next_turn_at = pollAt
          persist()
          if (!announced) {
            announced = true
            yield { type: 'qloop_observe', kind: 'interval', text: `watching the mailbox, checking every ${Math.round(every / 1000)}s without using a model turn` }
          }
          yield { type: 'qloop_waiting', waiting: true }
          const okWait = await waitUntil(pollAt)
          yield { type: 'qloop_waiting', waiting: false }
          if (!okWait) return
          const pv = await verify()
          if (pv.met && mailSenders && !wantsNotice) {
            // no notice in scope: just record the arrival and keep watching for the rest
            st.mail_sender = pv.sender; st.mail_found = pv.reason; markSeen()
            if (allSeen()) { st.phase = 'done'; persist(); yield { type: 'qloop_observe', kind: 'milestone', text: 'DONE: every named sender has arrived (verified)' }; yield resultEv; return }
          } else if (pv.met) {
            st.mail_found = pv.reason
            if (mailSenders) st.mail_sender = pv.sender
            if (wantsNotice && st.iteration < maxTurns) {
              persist()
              yield { type: 'qloop_observe', kind: 'milestone', text: `${pv.reason}. Sending the notice.` }
              actionNote = noticePrompt(pv.reason)
              handoff = true
            } else {
              st.phase = 'done'
              persist()
              yield { type: 'qloop_observe', kind: 'milestone', text: `DONE: ${pv.reason} (verified)` }
              yield resultEv
              return
            }
            break
          }
          pollAt += every
        }
        if (handoff) { st.iteration += 1; continue }
      }
      if (st.iteration >= maxTurns) {
        st.phase = 'ended'
        persist()
        yield { type: 'qloop_limit', reason: 'turns', iteration: st.iteration }
        return
      }
      const now = nowFn()
      const startNext = every ? Math.max(now, turnStart + every) : now
      if (startNext >= deadline()) {
        st.phase = 'ended'
        persist()
        yield { type: 'qloop_limit', reason: 'time', timebox: !!every, iteration: st.iteration }
        return
      }
      if (every && startNext > now) {
        st.phase = 'waiting'
        st.next_turn_at = startNext
        persist()
        const next = parseNext(lastText)
        yield { type: 'qloop_observe', kind: 'interval', text: `next check in ${Math.round((startNext - now) / 1000)}s (turn ${st.iteration + 1} of ${maxTurns})${next ? `: ${next}` : ''}` }
        yield { type: 'qloop_waiting', waiting: true }
        const ok = await waitUntil(startNext)
        yield { type: 'qloop_waiting', waiting: false }
        if (!ok) return
      }
      st.iteration += 1
      continue
    }

    // — the turn did not finish —
    const cause = (heldSeam && heldSeam.message)
      || (resultEv && resultEv.is_error ? `the model reported an error: ${String(resultEv.result || resultEv.subtype || 'unknown').slice(0, 300)}` : null)
    if (nowFn() >= deadline() - WAIT_SLICE_MS) {
      st.phase = 'ended'
      persist()
      yield { type: 'qloop_limit', reason: 'time', timebox: !!every, iteration: st.iteration }
      return
    }
    if (control.noRetry) {
      if (heldSeam) yield heldSeam
      return
    }
    // LOOP-DURABLE: a turn that could not even start is infrastructure (the collector busy or restarting): it gets a longer
    // retry budget with a growing beat. Any other death keeps the single retry.
    const infra = !!(heldSeam && heldSeam.infrastructure)
    const maxRetries = infra ? INFRA_MAX_RETRIES : 1
    if (retries < maxRetries) {
      const delay = RETRY_DELAY_MS * 2 ** retries
      retries += 1
      retryCause = cause || 'no exit status or error text was reported'
      yield { type: 'qloop_observe', kind: 'error', text: `turn ${st.iteration} stopped: ${retryCause}. Retrying it ${infra ? `(${retries} of ${maxRetries}) ` : 'once '}in ${delay / 1000}s.` }
      if (!(await waitUntil(nowFn() + delay))) return
      continue
    }
    st.phase = 'failed'
    persist()
    yield {
      type: 'seam_error',
      infrastructure: infra,
      message: `Loop session ended without a result event on turn ${st.iteration} of ${maxTurns}: ${cause || 'no exit status or error text was reported by the host'} (retried ${maxRetries === 1 ? 'once' : `${maxRetries} times`})`,
    }
    return
  }
}
