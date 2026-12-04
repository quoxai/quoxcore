/**
 * ApprovalsQ watcher (QVOICE-OUTBOUND #521 P2): escalates a STALE HITL
 * approval by placing a phone call so a HUMAN decides.
 *
 * HARD RULE: this module never approves, denies or otherwise resolves an
 * approval. It detects due items, asks the voice bridge to phone a person,
 * and tracks escalation state in approvalsq_escalations. The decision is made
 * by the human, on the call (PIN-gated) or in the dashboard.
 *
 * Loop hygiene (the mandatory triad, modeled on feedScheduler.js):
 *  (a) FAILURE ACCOUNTING: an auth-fetch error or a bridge POST error is
 *      counted in `errors` (plus fetchFailed / placeFailed) and logged as a
 *      failure. It is never folded into "0 due items".
 *  (b) BACKOFF: an org whose dependency failed is skipped for
 *      min(consecutiveFailures, FAILURE_COOLDOWN_CAP_TICKS) ticks, success
 *      resets the streak. A tick that made no progress at all (no call placed,
 *      nothing reconciled) stretches the next interval, capped.
 *  (c) RETIREMENT: resolved / exhausted / cancelled rows are never
 *      re-attempted; calls per approval are bounded by policy.max_retries.
 *
 * Decision cards (QUOX-VOICE-OUTBOUND P6 S3): an open `quox ask` card filed
 * with --call (payload.call_me === true) is due under the same policy rules.
 * Before its call the watcher mints a single-use phone-answer ticket from auth
 * (decision key); the ticket travels to the bridge in the POST body only and is
 * never logged. A card auth refuses for the phone (high risk, bulk-held,
 * closed) gets no call and its row is retired as not callable, never retried.
 * Gate: the org's call-me policy field `questions` (default false; `quox
 * approvals call-me on --questions`). While it is not true the watcher never
 * reads that org's question cards, mints tickets or calls about them (approval
 * behaviour exactly as before). Leave it off until the voice bridge understands
 * kind=question (QUOX-VOICE-OUTBOUND P6 S4); before that the bridge would treat
 * a question card's call as an approval call.
 *
 * Kill switch: QUOX_APPROVALSQ_WATCHER (default OFF). While unset or falsy
 * startApprovalsqWatcher() creates no timers and returns null.
 *
 * Deployment note: the voice bridge listens on the HOST loopback (:3112). The
 * collector runs in a container, so 127.0.0.1 inside it is NOT the host. Set
 * QUOX_TELEPHONY_BRIDGE_URL (docker-compose defaults it to
 * http://host.docker.internal:3112, which needs the host-gateway extra_hosts
 * mapping) so the container can reach the bridge.
 */

'use strict';

const crypto = require('crypto');
const { normalizePolicy, isDue, isCallMeQuestion } = require('./approvalsqPolicy.js');

const DEFAULT_WARMUP_MS = 90 * 1000;
const DEFAULT_INTERVAL_MS = 60 * 1000;
const FAILURE_COOLDOWN_CAP_TICKS = 4;
const ZERO_PROGRESS_BACKOFF_CAP_TICKS = 4;
const HTTP_TIMEOUT_MS = 10 * 1000;
const OPEN_ITEMS_LIMIT = 200;
const POLICY_PLUGIN_ID = 'quox-voice';
const POLICY_KEY = 'approvalsq.policy';
// auth's voice/question/ticket refusals that mean "the phone may never answer this card" (S1 phoneAnswerableCard).
const TICKET_REFUSALS = new Set(['high_risk_not_by_phone', 'held_not_by_phone', 'not_open', 'not_a_decision', 'decide_on_proposal']);

function cooldownTicks(failureStreak) {
  return Math.min(Math.max(failureStreak, 0), FAILURE_COOLDOWN_CAP_TICKS);
}

function isTruthyEnv(v) {
  return ['1', 'true', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());
}

function parseItemPayload(p) {
  if (p && typeof p === 'object') return p;
  try { return JSON.parse(p || '{}'); } catch { return {}; }
}

function createApprovalsqWatcher(deps = {}) {
  const nowFn = deps.nowFn || (() => new Date());
  const log = deps.log || ((m) => console.log(`[ApprovalsQ] ${m}`));
  const store = deps.store;
  const callbackBase = String(deps.callbackBase || '').replace(/\/+$/, '');

  // Per-org failure streaks and remaining cooldown ticks. Keyed by org id.
  const failureStreak = new Map();
  const cooldownLeft = new Map();
  let zeroProgressStreak = 0;
  let zeroProgressSkip = 0;
  let running = false;
  // Heartbeat for `quox approvals call-me status`: when the last scheduled
  // tick finished, and whether that tick finished without a crash.
  let lastTickAt = null;
  let lastTickOk = null;

  function noteFailure(orgId) {
    const n = (failureStreak.get(orgId) || 0) + 1;
    failureStreak.set(orgId, n);
    cooldownLeft.set(orgId, cooldownTicks(n));
  }

  function noteSuccess(orgId) {
    failureStreak.delete(orgId);
    cooldownLeft.delete(orgId);
  }

  async function reconcile(orgId, openIds, summary) {
    for (const row of store.listActive(orgId)) {
      if (openIds.has(row.approval_id)) continue;
      let next = 'cancelled';
      if (typeof deps.fetchApprovalById === 'function') {
        let item;
        try {
          item = await deps.fetchApprovalById(orgId, row.approval_id);
        } catch (e) {
          summary.errors++;
          summary.fetchFailed++;
          log(`reconcile lookup FAILED org=${orgId} approval=${row.approval_id}: ${String(e && e.message || e).slice(0, 120)}`);
          continue; // unknown state: leave the row alone, retry next tick
        }
        // Item still pending (e.g. fell off the list page): leave it be.
        if (item && ['open', 'in_progress', 'waiting'].includes(item.status)) continue;
        if (item && item.status === 'resolved') next = 'resolved';
      }
      store.update(row.id, { state: next });
      summary.reconciled++;
    }
  }

  async function placeCall(orgId, policy, item, row, summary) {
    const now = nowFn();
    let current = row;
    if (!current) {
      store.insert({ id: crypto.randomUUID(), org_id: orgId, approval_id: item.id, item_id: item.id });
      current = store.getRow(orgId, item.id);
    }
    const attempts = (current.attempts || 0) + 1;
    const spendAttempt = (lastOutcome) => store.update(current.id, {
      state: 'calling',
      attempts,
      last_attempt_at: now.toISOString(),
      next_attempt_at: new Date(now.getTime() + policy.gap_minutes * 60000).toISOString(),
      last_outcome: lastOutcome,
    });

    // A decision card is answered on the call through a single-use ticket, minted fresh for every call.
    let ticket = null;
    if (item.kind === 'question') {
      try {
        if (typeof deps.mintQuestionTicket !== 'function') throw new Error('no ticket adapter');
        ticket = await deps.mintQuestionTicket(orgId, item.id);
      } catch (e) {
        // A failed mint spends an attempt (bounded by max_retries, spaced by the gap) and places no call.
        summary.due++;
        spendAttempt('error');
        summary.errors++;
        summary.ticketFailed++;
        log(`ticket mint FAILED org=${orgId} item=${item.id} attempt=${attempts}: ${String(e && e.message || e).slice(0, 120)}`);
        return false;
      }
      if (ticket && ticket.refused) {
        // auth will not let the phone answer this card (high risk, bulk-held, closed): never call, never retry.
        store.update(current.id, { state: 'exhausted', last_outcome: 'not_callable', last_attempt_at: now.toISOString() });
        summary.notCallable++;
        log(`not callable org=${orgId} item=${item.id}: ${String(ticket.refused).replace(/[^a-z_]/gi, '').slice(0, 40)}`);
        return true;
      }
      if (!ticket || !ticket.ticket_id || !ticket.ticket_secret) {
        summary.due++;
        spendAttempt('error');
        summary.errors++;
        summary.ticketFailed++;
        log(`ticket mint FAILED org=${orgId} item=${item.id} attempt=${attempts}: no ticket in the response`);
        return false;
      }
    }

    // Count the attempt BEFORE the network call so a crash mid-POST still
    // bounds the number of calls placed for this approval.
    spendAttempt(null);
    summary.due++;
    try {
      const res = await deps.placeApprovalCall({
        approval_id: item.id,
        org_id: orgId,
        escalation_id: current.id,
        callback_url: `${callbackBase}/api/v1/approvalsq/escalations/${current.id}/outcome`,
        to: policy.destination_number || undefined,
        ...(ticket ? { kind: 'question', ticket_id: ticket.ticket_id, ticket_secret: ticket.ticket_secret } : {}),
      });
      const sid = res && res.call_sid;
      if (sid) store.update(current.id, { last_call_sid: String(sid).slice(0, 128) });
      summary.placed++;
      return true;
    } catch (e) {
      store.update(current.id, { last_outcome: 'error' });
      summary.errors++;
      summary.placeFailed++;
      log(`bridge call FAILED org=${orgId} approval=${item.id} attempt=${attempts}: ${String(e && e.message || e).slice(0, 120)}`);
      return false;
    }
  }

  async function processOrg(orgId, summary) {
    let policy;
    try {
      policy = normalizePolicy(await deps.readPolicy(orgId));
    } catch (e) {
      summary.errors++;
      summary.policyFailed++;
      noteFailure(orgId);
      log(`policy read FAILED org=${orgId}: ${String(e && e.message || e).slice(0, 120)}`);
      return;
    }
    if (!policy.enabled) return;
    summary.orgsEnabled++;

    let items;
    try {
      items = await deps.fetchOpenApprovals(orgId);
      if (!Array.isArray(items)) throw new Error('open approvals response was not a list');
      if (policy.questions === true && typeof deps.fetchOpenQuestions === 'function') {
        const questions = await deps.fetchOpenQuestions(orgId);
        if (!Array.isArray(questions)) throw new Error('open questions response was not a list');
        // Only the cards marked --call are ever the watcher's business (and so the only ones reconcile sees).
        items = items.concat(questions.filter(isCallMeQuestion));
      }
    } catch (e) {
      summary.errors++;
      summary.fetchFailed++;
      noteFailure(orgId);
      log(`auth fetch FAILED org=${orgId}: ${String(e && e.message || e).slice(0, 120)}`);
      return;
    }

    const now = nowFn();
    const openIds = new Set(items.map((i) => i.id));
    await reconcile(orgId, openIds, summary);

    let orgPlaceFailed = false;
    for (const item of items) {
      summary.checked++;
      if (policy.questions !== true && item.kind === 'question') continue; // org has cards from sessions off
      const row = store.getRow(orgId, item.id);
      if (row && ['resolved', 'exhausted', 'cancelled'].includes(row.state)) continue; // RETIREMENT
      let evalRow = row;
      if (row && row.state === 'calling') {
        if (row.next_attempt_at && Date.parse(row.next_attempt_at) > now.getTime()) continue; // still in the gap
        const noMoreCalls =
          (row.attempts || 0) >= policy.max_retries ||
          row.last_outcome === 'answered' ||
          (row.last_outcome === 'voicemail' && policy.voicemail_policy === 'leave');
        if (noMoreCalls) {
          // Leave the HITL item pending: the human still has it in the dashboard.
          store.update(row.id, { state: 'exhausted' });
          summary.exhausted++;
          continue;
        }
        evalRow = { ...row, state: 'pending' }; // retry candidate, re-check the policy
      }
      const verdict = isDue(item, policy, evalRow, now);
      if (!verdict.due) continue;
      const ok = await placeCall(orgId, policy, item, row, summary);
      if (!ok) orgPlaceFailed = true;
    }
    if (orgPlaceFailed) noteFailure(orgId);
    else noteSuccess(orgId);
  }

  /** One pass over every org. Per-org errors never block other orgs. */
  async function tick() {
    const summary = {
      orgs: 0, orgsEnabled: 0, skippedCooldown: 0, checked: 0, due: 0, placed: 0,
      reconciled: 0, exhausted: 0, notCallable: 0, errors: 0, fetchFailed: 0, placeFailed: 0, policyFailed: 0, ticketFailed: 0,
    };
    let orgIds;
    try {
      orgIds = await deps.listOrgIdsFn();
    } catch (e) {
      summary.errors++;
      log(`org list FAILED: ${String(e && e.message || e).slice(0, 120)}`);
      return summary;
    }
    for (const orgId of orgIds || []) {
      summary.orgs++;
      const left = cooldownLeft.get(orgId) || 0;
      if (left > 0) {
        cooldownLeft.set(orgId, left - 1);
        summary.skippedCooldown++;
        continue;
      }
      try {
        await processOrg(orgId, summary);
      } catch (e) {
        summary.errors++;
        noteFailure(orgId);
        log(`org tick FAILED org=${orgId}: ${String(e && e.message || e).slice(0, 120)}`);
      }
    }
    if (summary.errors > 0) {
      log(`tick ERRORS=${summary.errors} (fetch=${summary.fetchFailed} bridge=${summary.placeFailed} policy=${summary.policyFailed} ticket=${summary.ticketFailed}) placed=${summary.placed} due=${summary.due}`);
    } else if (summary.placed > 0 || summary.reconciled > 0 || summary.exhausted > 0 || summary.notCallable > 0) {
      log(`tick ok placed=${summary.placed} reconciled=${summary.reconciled} exhausted=${summary.exhausted} not_callable=${summary.notCallable}`);
    }
    return summary;
  }

  /** Interval entry point: adds the guard against overlap and the tick-level zero-progress backoff. */
  async function scheduledTick() {
    if (running) return null;
    if (zeroProgressSkip > 0) {
      zeroProgressSkip--;
      return null;
    }
    running = true;
    try {
      const s = await tick();
      lastTickAt = nowFn().toISOString();
      lastTickOk = s.errors === 0;
      const progress = s.placed + s.reconciled + s.exhausted + s.notCallable > 0;
      if (progress) {
        zeroProgressStreak = 0;
      } else {
        zeroProgressStreak++;
        zeroProgressSkip = Math.min(zeroProgressStreak, ZERO_PROGRESS_BACKOFF_CAP_TICKS);
      }
      return s;
    } catch (e) {
      log(`tick CRASHED: ${String(e && e.message || e).slice(0, 120)}`);
      lastTickAt = nowFn().toISOString();
      lastTickOk = false;
      return null;
    } finally {
      running = false;
    }
  }

  return { tick, scheduledTick, heartbeat: () => ({ last_tick_at: lastTickAt, last_tick_ok: lastTickOk }) };
}

let active = null;

/**
 * Starts the recurring watcher. Returns null (and creates NO timers) unless
 * QUOX_APPROVALSQ_WATCHER is truthy.
 */
function startApprovalsqWatcher(deps = {}) {
  const env = deps.env || process.env;
  if (!isTruthyEnv(env.QUOX_APPROVALSQ_WATCHER)) return null;
  if (active) return active.handle;
  const setIntervalFn = deps.setIntervalFn || setInterval;
  const setTimeoutFn = deps.setTimeoutFn || setTimeout;
  const clearIntervalFn = deps.clearIntervalFn || clearInterval;
  const clearTimeoutFn = deps.clearTimeoutFn || clearTimeout;
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const intervalMs = num(env.QUOX_APPROVALSQ_INTERVAL_MS, DEFAULT_INTERVAL_MS);
  const warmupMs = num(env.QUOX_APPROVALSQ_WARMUP_MS, DEFAULT_WARMUP_MS);
  const w = createApprovalsqWatcher(deps);
  const warmup = setTimeoutFn(() => { w.scheduledTick(); }, warmupMs);
  if (warmup && warmup.unref) warmup.unref();
  const interval = setIntervalFn(() => { w.scheduledTick(); }, intervalMs);
  if (interval && interval.unref) interval.unref();
  active = { handle: w, interval, warmup, clearIntervalFn, clearTimeoutFn };
  console.log(`[ApprovalsQ] watcher started interval=${intervalMs}ms warmup=${warmupMs}ms`);
  return w;
}

/**
 * Honest liveness for the call-me status verb. `running` is false when the
 * watcher was never started (QUOX_APPROVALSQ_WATCHER unset), in which case no
 * call will ever be placed whatever the policy says.
 */
function getApprovalsqWatcherStatus(deps = {}) {
  const env = deps.env || process.env;
  const nowMs = (deps.nowFn ? deps.nowFn() : new Date()).getTime();
  const intervalMs = Number(env.QUOX_APPROVALSQ_INTERVAL_MS) > 0 ? Number(env.QUOX_APPROVALSQ_INTERVAL_MS) : DEFAULT_INTERVAL_MS;
  if (!active) return { running: false, reason: isTruthyEnv(env.QUOX_APPROVALSQ_WATCHER) ? 'not_started' : 'env_flag_off', interval_ms: intervalMs, last_tick_at: null, last_tick_ok: null, stale: null };
  const hb = active.handle.heartbeat();
  // Zero-progress backoff can skip up to 4 ticks, so allow 6 intervals plus warmup.
  const last = hb.last_tick_at ? Date.parse(hb.last_tick_at) : null;
  const stale = last === null ? null : (nowMs - last) > intervalMs * 6;
  return { running: true, reason: null, interval_ms: intervalMs, ...hb, stale };
}

function stopApprovalsqWatcher() {
  if (!active) return;
  active.clearIntervalFn(active.interval);
  active.clearTimeoutFn(active.warmup);
  active = null;
}

// ---------------------------------------------------------------------------
// Real-network adapters (injected by server.js; tests use fakes instead).
// ---------------------------------------------------------------------------

async function httpJson(url, init, fetchFn = fetch) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { ...init, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function createDefaultAdapters({ env = process.env, fetchFn = fetch } = {}) {
  const authBase = (env.AUTH_SERVICE_URL || 'http://auth:3101').replace(/\/+$/, '');
  const bridgeBase = (env.QUOX_TELEPHONY_BRIDGE_URL || 'http://host.docker.internal:3112').replace(/\/+$/, '');
  const serviceHeaders = () => ({ 'x-service-key': env.INTERNAL_SERVICE_KEY || '' });
  // VULCAN #447: the voice/question/* routes are decision routes; send DECISION_SERVICE_KEY when held, else INTERNAL.
  const decisionHeaders = () => ({ 'x-service-key': env.DECISION_SERVICE_KEY || env.INTERNAL_SERVICE_KEY || '' });
  return {
    async fetchOpenApprovals(orgId) {
      const q = `kind=approval&status=open&limit=${OPEN_ITEMS_LIMIT}&scope=service`;
      const body = await httpJson(`${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items?${q}`, { headers: serviceHeaders() }, fetchFn);
      return Array.isArray(body && body.items) ? body.items : null;
    },
    async fetchOpenQuestions(orgId) {
      const q = `kind=question&status=open&limit=${OPEN_ITEMS_LIMIT}&scope=service`;
      const body = await httpJson(`${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items?${q}`, { headers: serviceHeaders() }, fetchFn);
      return Array.isArray(body && body.items) ? body.items : null;
    },
    /**
     * Mint a single-use phone-answer ticket for one decision card. Returns { ticket_id, ticket_secret },
     * or { refused: <code> } when auth will never let the phone answer this card. Anything else throws
     * (counted as a failure and retried within max_retries). The secret is never logged.
     */
    async mintQuestionTicket(orgId, itemId) {
      const url = `${authBase}/api/internal/voice/question/ticket`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
      let res;
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: { ...decisionHeaders(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ org_id: orgId, item_id: itemId }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          let code = null;
          try { const b = await res.json(); code = b && typeof b.error === 'string' ? b.error : null; } catch { code = null; }
          if ([403, 404, 409].includes(res.status) && TICKET_REFUSALS.has(code)) return { refused: code };
          throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
        }
        const body = await res.json();
        if (!body || typeof body.ticket_id !== 'string' || !body.ticket_id || typeof body.ticket_secret !== 'string' || !body.ticket_secret) {
          throw new Error('ticket response carried no ticket');
        }
        return { ticket_id: body.ticket_id, ticket_secret: body.ticket_secret };
      } finally {
        clearTimeout(t);
      }
    },
    async fetchApprovalById(orgId, itemId) {
      try {
        const body = await httpJson(`${authBase}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items/${encodeURIComponent(itemId)}`, { headers: serviceHeaders() }, fetchFn);
        return body && body.item ? body.item : null;
      } catch (e) {
        if (/HTTP 404/.test(String(e && e.message))) return null; // genuinely gone
        throw e;
      }
    },
    async placeApprovalCall({ approval_id, org_id, escalation_id, callback_url, to, kind, ticket_id, ticket_secret }) {
      const secret = env.TELEPHONY_TRIGGER_SECRET || '';
      if (!secret) throw new Error('TELEPHONY_TRIGGER_SECRET not set');
      // The bridge route reads these as query parameters (FastAPI scalars).
      const qs = new URLSearchParams({ approval_id, org_id, escalation_id, callback_url });
      if (to) qs.set('to', to);
      if (kind === 'question') {
        // A decision card: the ticket rides in the JSON body ONLY (never the URL, which proxies and logs keep).
        qs.set('kind', 'question');
        return httpJson(`${bridgeBase}/telephony/approval-call?${qs.toString()}`, {
          method: 'POST',
          headers: { 'X-Quox-Trigger': secret, 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'question', ticket_id, ticket_secret }),
        }, fetchFn);
      }
      return httpJson(`${bridgeBase}/telephony/approval-call?${qs.toString()}`, {
        method: 'POST',
        headers: { 'X-Quox-Trigger': secret },
      }, fetchFn);
    },
  };
}

module.exports = {
  createApprovalsqWatcher,
  startApprovalsqWatcher,
  stopApprovalsqWatcher,
  getApprovalsqWatcherStatus,
  createDefaultAdapters,
  cooldownTicks,
  FAILURE_COOLDOWN_CAP_TICKS,
  POLICY_PLUGIN_ID,
  POLICY_KEY,
};
