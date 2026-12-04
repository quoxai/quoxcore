/**
 * fleetLoopSpawner.js — DEVSUITE-DEVMODE fleet spawn seam, tasks half:
 * the REAL implementation of loopDispatch.js's loopSpawner seam.
 *
 *   tasks (this) → collector POST /api/v1/dev-sessions/spawn
 *                → Bastion ssh → quoxagent /api/v1/dev/invoke
 *                → dev.sessions.structured-start (signed, profile-gated)
 *   events: agent EventForwarder → collector store
 *                → GET /api/v1/dev-sessions/:id/events?since_seq= (polled here)
 *
 * Design decisions (QuoxPlan DEVSUITE-DEVMODE #2665): the read side is a
 * since_seq poll, not SSE — resumable by construction, bounded reads, and
 * loop turns arrive seconds apart so poll latency is immaterial.
 *
 * Host selection: the first registered dev server advertising an ENABLED
 * dev.sessions capability (org-scoped list). No dev server → throw loud;
 * a loop objective with nowhere to run must fail visibly, never sit
 * phantom-running (same posture the old NOT-WIRED default had).
 */

import { getLoopProvider } from './loopProviders.js'
import { checkCoreLocalAllowed } from './coreLocalGuard.js'
import { canExecuteResource, recordResourceFailure, recordResourceSuccess, CircuitBreakerOpenError } from './resourceBreaker.js'

const COLLECTOR_URL = process.env.COLLECTOR_URL || 'http://collector:9848'
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || ''
const POLL_INTERVAL_MS = 2000

function authHeaders(extra = {}) {
  return {
    'Content-Type': 'application/json',
    ...(INTERNAL_SERVICE_KEY ? { 'X-Service-Key': INTERNAL_SERVICE_KEY } : {}),
    ...extra,
  }
}

/**
 * Pick the dev server that can host a structured loop session. Not
 * individually breaker-gated — see the QM-7 comment on
 * createFleetLoopSpawner below for why the breaker wraps the whole spawn
 * operation (this lookup + the spawn POST) as one unit instead.
 */
async function resolveDevServer(fetchFn, orgId) {
  // ORG-SCOPE (2026-08-15): the collector filters on ?org_id= (the X-Org-Id
  // header was never read by that route). Without this, the first org to
  // enroll an alphabetically-early host captured every org's loop spawns.
  const resp = await fetchFn(`${COLLECTOR_URL}/api/v1/dev-servers?org_id=${encodeURIComponent(orgId)}`, {
    headers: authHeaders({ 'X-Org-Id': orgId }),
    signal: AbortSignal.timeout(10000),
  })
  if (resp.status === 403) {
    // QLOOP (2026-10-25): the collector 403s this list with "Dev Servers is not
    // licensed for this organisation" when the org holds no dev-servers seat.
    // That is a fleet-host entitlement, not a loop one: QLoop itself is
    // licensed, and a core-local spawn (host-less) needs no dev server. Treat
    // it exactly like "no registered dev server" instead of failing an
    // already-approved loop. Any other 403 reason stays a hard, plain error.
    let body = null
    try { body = await resp.json() } catch { /* body optional */ }
    if (body && /not licensed/i.test(String(body.error || ''))) return null
    throw new Error('This workspace is not permitted to look up its dev servers, so the loop could not be placed. Ask a workspace owner or admin to check your access, then start it again.')
  }
  if (!resp.ok) {
    throw new Error(`The loop could not start: could not look up this workspace's dev servers (collector answered ${resp.status}). Nothing ran. Try again shortly; if it keeps happening, check \`quox dev doctor\`.`)
  }
  const data = await resp.json()
  const servers = Array.isArray(data) ? data : (data.dev_servers || data.servers || [])
  const eligible = servers.find(s =>
    Array.isArray(s.enabled_capabilities) && s.enabled_capabilities.includes('dev.sessions'))
  if (!eligible) {
    // QLoop moved into QuoxCORE on 2026-08-19, so this error is now the first
    // thing a CORE customer meets when they start a loop — not a dev-suite
    // operator who knows what a capability profile is. Say the actual state
    // plainly, including the part that is our shortfall rather than theirs:
    // loop execution is fleet-only TODAY, and core-local execution is not
    // built yet. The engine's spawner seam is injectable, so this is missing
    // wiring, not a design limit.
    // CORE-LOCAL (QuoxPlan #2873, built 2026-08-20): no eligible dev server
    // no longer dead-ends a core customer. Returning null makes the spawn
    // request go host-less, and the collector runs the loop in-process
    // (authenticated claude/codex live in its container) with identical
    // event/evidence/interrupt behavior. A fleet host, when one exists,
    // still wins: it is the governed, capability-profiled path.
    return null
  }
  return eligible.host_id
}

/**
 * Async generator polling the collector's event read API. Yields the
 * PARSED stream-json event objects (loopDispatch's normalizeLoopEvent
 * vocabulary). Ends when the session reports a terminal status AND all
 * stored events have been drained, or when the hard deadline passes
 * (forwarder batches are honest-lossy — if the terminal `done` batch was
 * lost, ending the iteration lets the consumer's no-result rule mark the
 * objective failed rather than polling forever).
 */
// POLL-RETRY (2026-08-15): one aborted or failed event poll must never kill a
// healthy live loop — obj 01M01EFJN8 (30 real events, mid-work) was
// marked failed by a single 'operation was aborted due to timeout' poll.
// LOOP-DURABLE (2026-10-26, ladder round 2): five quick misses (a deploy blip
// on a loaded box) still killed 20-turn loops. The poll now backs off (capped)
// and keeps going through an outage for a bounded window; only an outage that
// outlasts it fails the loop, and then as an INFRASTRUCTURE failure (named,
// retryable), never as a task failure. Any success resets the outage clock.
export const POLL_OUTAGE_WINDOW_MS = 5 * 60 * 1000
const POLL_BACKOFF_CAP_MS = 15000

function pollOutageError(consecutiveFailures, outageMs, lastMessage) {
  const mins = Math.max(1, Math.round(outageMs / 60000))
  const err = new Error(`fleetLoopSpawner: event poll failed ${consecutiveFailures} consecutive times over ${mins} min, last: ${lastMessage}. This is an infrastructure outage (the service that stores the loop's events was unreachable for more than ${Math.round(POLL_OUTAGE_WINDOW_MS / 60000)} minutes), not a failure of the task itself: the loop is retryable.`)
  err.infrastructure = true
  err.retryable = true
  return err
}

async function* pollEvents(fetchFn, sessionId, { maxDurationMs, sleep }) {
  const deadline = Date.now() + (maxDurationMs > 0 ? maxDurationMs : 30 * 60 * 1000) + 60000
  let since = 0
  let consecutiveFailures = 0
  let outageStartedAt = 0
  let outageSleptMs = 0

  while (Date.now() < deadline) {
    let page
    try {
      const resp = await fetchFn(
        `${COLLECTOR_URL}/api/v1/dev-sessions/${encodeURIComponent(sessionId)}/events?since_seq=${since}&limit=200`,
        { headers: authHeaders(), signal: AbortSignal.timeout(10000) },
      )
      if (!resp.ok) {
        throw new Error(`event read returned ${resp.status}`)
      }
      page = await resp.json()
    } catch (err) {
      if (consecutiveFailures === 0) { outageStartedAt = Date.now(); outageSleptMs = 0 }
      consecutiveFailures += 1
      // wall clock or the backoff we have actually waited, whichever is larger (a fake sleep in tests still counts)
      const outageMs = Math.max(Date.now() - outageStartedAt, outageSleptMs)
      if (outageMs >= POLL_OUTAGE_WINDOW_MS) throw pollOutageError(consecutiveFailures, outageMs, err.message)
      // Capped exponential backoff, then keep polling: the loop on the host is unaffected by our read-side blip and
      // its events remain resumable by since_seq.
      const delay = Math.min(POLL_INTERVAL_MS * 2 ** (consecutiveFailures - 1), POLL_BACKOFF_CAP_MS)
      outageSleptMs += delay
      await sleep(delay)
      continue
    }
    consecutiveFailures = 0
    for (const e of page.events || []) {
      since = Math.max(since, e.seq)
      let parsed
      try {
        parsed = JSON.parse(e.raw)
      } catch {
        continue // an unparseable stored event is skipped, same as the agent-side scanner
      }
      if (parsed && typeof parsed === 'object') yield parsed
    }
    const terminal = page.status === 'done' || page.status === 'error'
    if (terminal && (page.events || []).length === 0) return
    if ((page.events || []).length === 0) await sleep(POLL_INTERVAL_MS)
  }
}

/**
 * Build a loopSpawner (see loopDispatch.js SEAM CONTRACT). fetchFn/sleep
 * injectable for tests.
 */
function createFleetLoopSpawner({ fetchFn, sleep = (ms) => new Promise(r => setTimeout(r, ms)) } = {}) {
  return async function fleetLoopSpawner({ objective, backend, payload, args, capabilityScope, toolAccess, maxDurationMs, maxTurns, orgId, approvalItemId, approvedHostId }) {
    // Resolve fetch at CALL time (not a module-load default), so a
    // globalThis.fetch swap in tests takes effect and no stale reference
    // is held.
    const doFetch = fetchFn || globalThis.fetch

    // QM-7: the whole spawn attempt (dev-servers lookup + the spawn POST,
    // whether it lands on a fleet host over Bastion ssh or falls back
    // CORE-LOCAL inside the collector's own container) is gated as ONE
    // 'ssh' breaker operation — this module's own header names the pair
    // "the real fleet spawn substrate", one seam. A single
    // canExecuteResource check up front and a single record*() at the end
    // is deliberate: recording the lookup and the spawn as two SEPARATE
    // outcomes was tried and reverted, because a lookup that keeps
    // succeeding kept calling recordResourceSuccess and zeroing the
    // failure count a failing spawn had just incremented, one step
    // earlier in the very same attempt — the breaker could never
    // accumulate past 1 failure and would never trip. A refusal here is
    // NOT itself recorded as a failure, or a refused retry would keep
    // pushing lastFailure forward and the reset window would never elapse.
    if (!canExecuteResource('ssh')) {
      throw new CircuitBreakerOpenError('ssh')
    }

    try {
      // api-kind backends (openai) never run on a fleet host: the collector
      // runs them in-process, so skip the dev-server lookup (host-less spawn).
      // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: an approved before_start card named the host
      // (auth mints the spawn grant only there), so run on it rather than re-picking.
      const hostId = getLoopProvider(backend)?.kind === 'api'
        ? null
        : ((typeof approvedHostId === 'string' && approvedHostId) ? approvedHostId : await resolveDevServer(doFetch, orgId))

      // SECURITY containment (2026-10-26): no fleet host means core-local (in the collector container); only
      // allowlisted orgs may. Last line of defence behind the create/start refusals.
      const cl = hostId ? { allowed: true } : await checkCoreLocalAllowed({ orgId, backend, fetchFn: doFetch, hostId })
      if (!cl.allowed) {
        const refused = new Error(cl.message)
        refused.code = 'CORE_LOCAL_REFUSED'
        throw refused
      }

      const resp = await doFetch(`${COLLECTOR_URL}/api/v1/dev-sessions/spawn`, {
        method: 'POST',
        headers: authHeaders({ 'X-Org-Id': orgId }),
        body: JSON.stringify({
          // host_id omitted (core-local) when no eligible dev server exists.
          org_id: orgId,
          // Lets the collector mint a Bastion grant anchored to the approved
          // before_start item and bound to this objective.
          objective_id: objective?.id,
          approval_item_id: approvalItemId || null,
          // QLOOP (2026-10-26): ONE durable workspace per loop, shared by its turns and restarts (the collector's
          // core-local runner; a fleet host ignores it). A user-named key lets a follow-up loop reach the same files.
          workspace_key: objective?.loop_workspace_key || objective?.id || null,
          host_id: hostId,
          backend,
          payload,
          args,
          // The signed scope and its governed tool grant travel WITH the spawn:
          // the collector stamps the session id onto tool_access and the agent
          // starts the session already scoped. Dropping them here (as this
          // destructure once did) left capability_scope enforced nowhere.
          capability_scope: capabilityScope,
          tool_access: toolAccess,
          max_duration_ms: maxDurationMs,
          max_turns: maxTurns,
        }),
        signal: AbortSignal.timeout(60000),
      })
      if (!resp.ok) {
        let detail = ''
        try { detail = JSON.stringify(await resp.json()) } catch { /* body optional */ }
        throw new Error(`fleetLoopSpawner: spawn returned ${resp.status} ${detail}`.trim())
      }
      const spawned = await resp.json()
      if (!spawned.session_id) {
        throw new Error('fleetLoopSpawner: spawn response had no session_id')
      }
      recordResourceSuccess('ssh')

      return {
        sessionId: spawned.session_id,
        // QLOOP-LIVE: where it runs, for the loop.started event (null host = the collector's own core-local runner)
        host: hostId || 'core-local',
        workspace: spawned.workspace || null,
        events: pollEvents(doFetch, spawned.session_id, { maxDurationMs, sleep }),
      }
    } catch (err) {
      // A policy refusal is not a substrate failure: never count it toward tripping the ssh breaker.
      if (err?.code !== 'CORE_LOCAL_REFUSED') recordResourceFailure('ssh')
      throw err
    }
  }
}

export { createFleetLoopSpawner, resolveDevServer, POLL_INTERVAL_MS }
