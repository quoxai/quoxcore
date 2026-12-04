// quox#896: an objective checkpoint waiting for a human never reached the
// Approvals inbox, so LUCID said "nothing needs you" and chat said "nothing
// pending" while one waited. HITL is the primary sink: every pending
// checkpoint now raises ONE Approvals item (payload.source
// 'objective_checkpoint'), recorded on the checkpoint row so it is never
// raised twice, and closed when the checkpoint is decided elsewhere.
//
// The item deliberately carries NO tasks_objective_id: that field routes an
// inbox respond into the objective resume bridge, which is not this
// checkpoint's decision path.
//
// Scheduler triad (reconcileCheckpointInbox + startCheckpointInboxReconciler):
// failures are counted apart from "nothing to do", ticks with failures and no
// progress back off, and a checkpoint that failed MAX_RAISE_ATTEMPTS raises is
// retired (logged once) instead of being retried forever.

import { describeCheckpoint } from './checkpointDescribe.js'
import { resolveDevServer } from './fleetLoopSpawner.js'

export const MAX_RAISE_ATTEMPTS = 5
const authUrl = () => process.env.AUTH_SERVICE_URL || 'http://auth:3101'
const serviceKey = () => process.env.INTERNAL_SERVICE_KEY || ''
// VULCAN #447 slice 1: the inbox internal resolve route is a DECISION route;
// send DECISION_SERVICE_KEY when this process holds it, else INTERNAL.
const decisionServiceKey = () => process.env.DECISION_SERVICE_KEY || serviceKey()

function loadCheckpoint(db, checkpointId) {
  return db.prepare(`
    SELECT c.id, c.objective_id, c.task_id, c.checkpoint_type, c.status, c.title, c.description,
           c.inbox_item_id, c.inbox_closed_at, c.inbox_raise_attempts, c.spawn_host_id,
           o.org_id, o.user_id, o.title AS objective_title, o.execution_mode AS objective_execution_mode,
           o.metadata AS objective_metadata, o.orchestrator_agent_id,
           t.title AS task_title, t.metadata AS task_metadata
    FROM checkpoints c INNER JOIN objectives o ON o.id = c.objective_id
    LEFT JOIN tasks t ON t.id = c.task_id
    WHERE c.id = ?
  `).get(checkpointId)
}

async function postInbox(fetchImpl, orgId, body) {
  const res = await fetchImpl(`${authUrl()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox`, {
    method: 'POST',
    // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: auth keeps checkpoint_type + host_id (the QLoop spawn
    // grant binding) only on cards a trusted service files; tasks names itself here.
    headers: { 'Content-Type': 'application/json', 'x-service-name': 'tasks', ...(serviceKey() ? { 'x-service-key': serviceKey() } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  let json = null
  try { json = await res.json() } catch { /* empty body */ }
  return { ok: res.ok, status: res.status, json }
}

/** Raise the Approvals item for one pending checkpoint. Idempotent. */
export async function raiseCheckpointInboxItem(db, checkpointId, { fetchImpl = fetch, resolveSpawnHost } = {}) {
  const cp = loadCheckpoint(db, checkpointId)
  if (!cp) return { ok: false, error: 'checkpoint_not_found' }
  if (cp.inbox_item_id) return { ok: true, skipped: 'already_raised', itemId: cp.inbox_item_id }
  if (cp.status !== 'pending') return { ok: true, skipped: 'not_pending' }

  // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: auth mints the loop spawn's Bastion grant
  // only on the host this card names, so a loop's before_start card picks the host
  // NOW (same org-scoped dev-server choice the spawner made), shows it, and records
  // it on the checkpoint so the spawn runs there. No eligible dev server (core-local,
  // no Bastion, no grant) or a failed lookup: the card names no host.
  let spawnHostId = null
  if (cp.checkpoint_type === 'before_start' && cp.objective_execution_mode === 'loop') {
    spawnHostId = cp.spawn_host_id || null
    if (!spawnHostId) {
      try {
        spawnHostId = await (resolveSpawnHost ? resolveSpawnHost(cp.org_id) : resolveDevServer(fetchImpl, cp.org_id))
      } catch (e) {
        console.warn(`[checkpointInbox] spawn host lookup failed for checkpoint ${cp.id} (card names no host): ${e?.message || e}`)
        spawnHostId = null
      }
      if (typeof spawnHostId !== 'string' || !spawnHostId) spawnHostId = null
      if (spawnHostId) db.prepare('UPDATE checkpoints SET spawn_host_id = ? WHERE id = ?').run(spawnHostId, cp.id)
    }
  }

  const kindLabel = String(cp.checkpoint_type || 'checkpoint').replace(/_/g, ' ')
  const d = describeCheckpoint(cp)
  const body = {
    kind: 'approval',
    priority: 'high',
    // The short checkpoint id keeps two checkpoints on one objective from
    // collapsing into one under the inbox's 30-minute title dedup.
    title: `Objective checkpoint (${kindLabel}): ${cp.objective_title} [${cp.id.slice(-6)}]`,
    body_md: `${cp.description || cp.title || 'This objective is waiting for a human decision.'}\n\nObjective: ${cp.objective_title} (\`${cp.objective_id}\`)\nCheckpoint: ${kindLabel} (\`${cp.id}\`)${spawnHostId ? `\nRuns on host: \`${spawnHostId}\`` : ''}\nAsked by: ${d.asked_by}${d.conversation_id ? `, from conversation \`${d.conversation_id}\`` : ' (no chat conversation recorded)'}\n\nDecide here, or with \`${cp.checkpoint_type === 'plan_approval' ? `quox objective approve ${cp.objective_id}` : `quox objective approve-checkpoint ${cp.objective_id} ${cp.id}`}\`.`,
    payload: {
      what: d.what,
      asked_by: d.asked_by,
      ...(d.conversation_id ? { conversation_id: d.conversation_id } : {}),
      source: 'objective_checkpoint',
      objective_id: cp.objective_id,
      checkpoint_id: cp.id,
      checkpoint_type: cp.checkpoint_type,
      ...(spawnHostId ? { host_id: spawnHostId } : {}),
      task_id: cp.task_id || undefined,
      actions: ['approve', 'deny'],
    },
    assignee_user_id: cp.user_id || undefined,
  }

  let r
  try {
    r = await postInbox(fetchImpl, cp.org_id, body)
    // An agent-owned objective's user_id is not an org member: fall back to
    // the org's owners/admins rather than losing the item.
    if (!r.ok && r.status === 400 && body.assignee_user_id) {
      delete body.assignee_user_id
      r = await postInbox(fetchImpl, cp.org_id, body)
    }
  } catch (e) {
    r = { ok: false, status: 0, error: e?.message || String(e) }
  }

  const itemId = r.ok ? (r.json?.item?.id || r.json?.existing_item_id || null) : null
  if (!itemId) {
    db.prepare('UPDATE checkpoints SET inbox_raise_attempts = inbox_raise_attempts + 1 WHERE id = ?').run(cp.id)
    return { ok: false, status: r.status, error: r.error || r.json?.error || `HTTP ${r.status}` }
  }
  db.prepare('UPDATE checkpoints SET inbox_item_id = ? WHERE id = ? AND inbox_item_id IS NULL').run(itemId, cp.id)
  return { ok: true, itemId }
}

/**
 * VULCAN #447 slice 2 (FND_01M72ZJTRVBP4JT5FRVKR8TYAV): the person's OWN credentials from a request
 * tasks authenticated as them (their JWT or session cookie, plus any step-up token). Null for a
 * service-key request or one carrying no user credential: there is no person to prove.
 */
export function userAuthFromRequest(req) {
  if (!req || req.viaServiceKey) return null
  const h = req.headers || {}
  const authorization = typeof h.authorization === 'string' && h.authorization.startsWith('Bearer ') ? h.authorization : null
  const cookie = !authorization && typeof h.cookie === 'string' && h.cookie ? h.cookie : null
  if (!authorization && !cookie) return null
  const stepUpToken = typeof h['x-step-up-token'] === 'string' && h['x-step-up-token'] ? h['x-step-up-token'] : null
  return { authorization, cookie, stepUpToken }
}

/**
 * Ask auth, ON THE PERSON'S credentials (never the service key), for a single-use human decision
 * token bound to this card, org, user and decision. -> token string, or null when auth refuses.
 */
async function obtainHumanDecisionToken(fetchImpl, cp, action, userAuth) {
  try {
    const res = await fetchImpl(`${authUrl()}/api/orgs/${encodeURIComponent(cp.org_id)}/inbox/${encodeURIComponent(cp.inbox_item_id)}/human-decision-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(userAuth.authorization ? { Authorization: userAuth.authorization } : { Cookie: userAuth.cookie }),
        ...(userAuth.stepUpToken ? { 'x-step-up-token': userAuth.stepUpToken } : {}),
      },
      body: JSON.stringify({ decision: action }),
      signal: AbortSignal.timeout(10000),
    })
    let json = null
    try { json = await res.json() } catch { /* empty body */ }
    if (!res.ok || typeof json?.token !== 'string') {
      console.warn(`[CheckpointInbox] human decision token refused for ${cp.id}: HTTP ${res.status} ${json?.error || ''} (the close is relayed unproven)`)
      return null
    }
    return json.token
  } catch (e) {
    console.warn(`[CheckpointInbox] human decision token error for ${cp.id}: ${e?.message || e} (the close is relayed unproven)`)
    return null
  }
}

/**
 * Close the mirror item after the checkpoint was decided. Idempotent. A human close given the
 * person's credentials (userAuth, see userAuthFromRequest) forwards an auth-minted proof of the
 * decision in x-human-decision; without one auth records the claim as unproven.
 */
export async function closeCheckpointInboxItem(db, checkpointId, { action = 'approve', actorType = 'service', actorId = 'tasks:checkpoint-inbox', reason, userAuth = null, fetchImpl = fetch } = {}) {
  const cp = loadCheckpoint(db, checkpointId)
  if (!cp || !cp.inbox_item_id) return { ok: true, skipped: 'no_item' }
  if (cp.inbox_closed_at) return { ok: true, skipped: 'already_closed' }
  const humanDecision = actorType === 'human' && userAuth ? await obtainHumanDecisionToken(fetchImpl, cp, action, userAuth) : null
  try {
    const res = await fetchImpl(`${authUrl()}/api/internal/orgs/${encodeURIComponent(cp.org_id)}/inbox/${encodeURIComponent(cp.inbox_item_id)}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(decisionServiceKey() ? { 'x-service-key': decisionServiceKey() } : {}),
        'x-actor-type': actorType,
        'x-actor-id': actorId,
        ...(humanDecision ? { 'x-human-decision': humanDecision } : {}),
      },
      body: JSON.stringify({ action, reason: reason || `Checkpoint ${cp.status} in the objective` }),
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return { ok: false, status: res.status }
  } catch (e) {
    return { ok: false, status: 0, error: e?.message || String(e) }
  }
  db.prepare("UPDATE checkpoints SET inbox_closed_at = datetime('now') WHERE id = ?").run(cp.id)
  return { ok: true }
}

export const ENDED_OBJECTIVE_STATUSES = ['cancelled', 'failed', 'aborted']

/**
 * An objective that ended (cancelled, failed) has nothing left to approve. Mark every still-pending checkpoint of it
 * withdrawn (status 'rejected', reviewed_by 'system', with the reason) and close its Approvals card, so the inbox never
 * shows a card whose approval can only fail. Idempotent. -> { withdrawn, closed, failed }
 */
export async function withdrawObjectiveCheckpoints(db, objectiveId, { reason = 'objective ended', fetchImpl = fetch } = {}) {
  const pending = db.prepare(`SELECT id FROM checkpoints WHERE objective_id = ? AND status = 'pending'`).all(objectiveId)
  const out = { withdrawn: 0, closed: 0, failed: 0 }
  for (const row of pending) {
    const r = db.prepare(`
      UPDATE checkpoints SET status = 'rejected', reviewed_by = 'system:objective-ended', reviewed_at = datetime('now'), review_notes = ?
      WHERE id = ? AND status = 'pending'
    `).run(String(reason).slice(0, 500), row.id)
    if (r.changes === 0) continue
    out.withdrawn += 1
    const c = await closeCheckpointInboxItem(db, row.id, { action: 'deny', actorType: 'service', actorId: 'tasks:objective-ended', reason, fetchImpl })
    if (c.ok) { if (!c.skipped) out.closed += 1 } else out.failed += 1 // an unclosed card is retried by the reconciler (status != pending, not closed)
  }
  return out
}

/** One bounded pass: raise missing items, close decided ones. */
export async function reconcileCheckpointInbox(db, { fetchImpl = fetch, limit = 50, log = () => {} } = {}) {
  const out = { raised: 0, closed: 0, failed: 0, retired: 0, withdrawn: 0 }
  // Objectives that ended by any path (failures happen in many places) must not keep a card a human can still approve.
  const ended = db.prepare(`
    SELECT DISTINCT o.id, o.status FROM checkpoints c INNER JOIN objectives o ON o.id = c.objective_id
    WHERE c.status = 'pending' AND o.status IN (${ENDED_OBJECTIVE_STATUSES.map(() => '?').join(',')}) LIMIT ?
  `).all(...ENDED_OBJECTIVE_STATUSES, limit)
  for (const o of ended) {
    const w = await withdrawObjectiveCheckpoints(db, o.id, { reason: `objective ${o.status}`, fetchImpl })
    out.withdrawn += w.withdrawn
    out.failed += w.failed
  }
  const toRaise = db.prepare(`
    SELECT id, inbox_raise_attempts FROM checkpoints
    WHERE status = 'pending' AND inbox_item_id IS NULL
    ORDER BY created_at ASC LIMIT ?
  `).all(limit)
  for (const row of toRaise) {
    if (row.inbox_raise_attempts >= MAX_RAISE_ATTEMPTS) { out.retired += 1; continue }
    const r = await raiseCheckpointInboxItem(db, row.id, { fetchImpl })
    if (r.ok && !r.skipped) out.raised += 1
    else if (!r.ok) {
      out.failed += 1
      if (row.inbox_raise_attempts + 1 >= MAX_RAISE_ATTEMPTS) log(`[CheckpointInbox] retiring ${row.id} after ${MAX_RAISE_ATTEMPTS} failed raises (last: ${r.error || r.status})`)
    }
  }
  const toClose = db.prepare(`
    SELECT id, status FROM checkpoints
    WHERE status != 'pending' AND inbox_item_id IS NOT NULL AND inbox_closed_at IS NULL
    ORDER BY created_at ASC LIMIT ?
  `).all(limit)
  for (const row of toClose) {
    const action = row.status === 'approved' ? 'approve' : 'deny'
    const r = await closeCheckpointInboxItem(db, row.id, { action, fetchImpl })
    if (r.ok && !r.skipped) out.closed += 1
    else if (!r.ok) out.failed += 1
  }
  return out
}

/** Boot backfill + periodic reconcile with failure accounting and backoff. */
export function startCheckpointInboxReconciler(getDb, { baseMs = 10 * 60 * 1000, maxMs = 2 * 60 * 60 * 1000, firstDelayMs = 30 * 1000 } = {}) {
  let delay = baseMs
  let timer = null
  let stopped = false
  const tick = async () => {
    if (stopped) return
    let r
    try {
      r = await reconcileCheckpointInbox(getDb(), { log: (m) => console.log(m) })
    } catch (e) {
      r = { raised: 0, closed: 0, failed: 1, retired: 0, error: e?.message }
    }
    const progress = r.raised + r.closed + (r.withdrawn || 0)
    if (r.failed > 0 && progress === 0) delay = Math.min(delay * 2, maxMs)
    else delay = baseMs
    if (progress || r.failed || r.error) {
      console.log(`[CheckpointInbox] tick raised=${r.raised} closed=${r.closed} withdrawn=${r.withdrawn || 0} failed=${r.failed} retired=${r.retired}${r.error ? ` error=${r.error}` : ''} next=${Math.round(delay / 1000)}s`)
    }
    if (!stopped) { timer = setTimeout(tick, delay); timer.unref?.() }
  }
  timer = setTimeout(tick, firstDelayMs)
  timer.unref?.()
  return () => { stopped = true; if (timer) clearTimeout(timer) }
}
