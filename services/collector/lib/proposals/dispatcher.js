'use strict';

/**
 * QUOXPROPOSALS P1 dispatcher: hands an approved operation to QuoxFlow.
 *
 * decide() (decision.js) is still the ONLY writer of receipts and the only thing that creates an
 * outbox row. This module only moves dispatch_outbox rows: dispatchOnce claims one and calls the
 * QuoxFlow executor with its operation_id; QuoxFlow re-reads the receipt from the collector and
 * resumes the paused run at most once per operation_id, so a repeat post is harmless.
 *
 *   POST {QUOXFLOW_URL}/api/internal/proposal-decisions  {operation_id, org_id}
 *   200 {status: applied | already_applied}   ack
 *   404 no_gate                                transient inside the grace window (the run may not
 *                                              have paused yet), terminal after it
 *   409 action_mismatch | conflict, 410        terminal
 *   anything else, or no answer                transient
 *
 * Rejects never get an outbox row: QuoxFlow's reconcile sweep pulls them from the receipts route.
 *
 * P2a: a row whose decided revision carries action.quoxplan_handoff is routed to
 * handoffExecutor.js instead (create the stream in QuoxPlan, verify it, record the outcome); it
 * shares the same failure accounting, backoff and retirement below.
 *
 * Loop triad (CLAUDE.md "Loop & Restart Hygiene"): failures are counted apart from empty ticks
 * (runTick returns both; dispatchScheduler.js keeps the tallies), a failed row waits an
 * exponential, capped backoff (next_attempt_at) before requeueFailed puts it back to pending, and
 * a row past maxAttempts or with a terminal answer is RETIRED (kept, flagged, witnessed with ids
 * only), never retried forever. failDispatch's P0 behaviour is unchanged: it still marks the row
 * failed with last_error; markFailure only adds the retry bookkeeping after it.
 */

const S = require('./store.js');
const D = require('./decision.js');

const DEFAULTS = Object.freeze({
  baseMs: 30_000, // first retry 30 s after a failure
  capMs: 30 * 60_000, // never wait more than 30 min between attempts
  maxAttempts: 12,
  graceMs: 10 * 60_000, // a 404 no_gate inside 10 min of the decision is "not paused yet"
  leaseMs: 60_000,
  batch: 20, // rows per tick at most
  timeoutMs: 10_000,
});
const ROUTE = '/api/internal/proposal-decisions';
const ACK_STATUSES = new Set(['applied', 'already_applied']);
const ACTOR = 'proposals-dispatcher';

class DispatchError extends Error {
  constructor(message, { terminal = false, status = null, code = null } = {}) {
    super(message);
    this.terminal = terminal;
    this.status = status;
    this.code = code;
  }
}

function backoffMs(attempts, { baseMs = DEFAULTS.baseMs, capMs = DEFAULTS.capMs } = {}) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(baseMs * 2 ** (n - 1), capMs);
}

/**
 * The one QuoxFlow call. Returns { status, body } for any HTTP answer; throws on no answer.
 * Base URL and service key are read at call time (QUOXFLOW_URL as in lib/agentTools.js).
 */
async function postProposalDecision({ operationId, orgId, fetchImpl, baseUrl, serviceKey, timeoutMs = DEFAULTS.timeoutMs }) {
  const f = fetchImpl || fetch;
  const base = String(baseUrl || process.env.QUOXFLOW_URL || 'http://quoxflow:3200').replace(/\/+$/, '');
  const key = serviceKey !== undefined ? serviceKey : (process.env.INTERNAL_SERVICE_KEY || '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await f(`${base}${ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Service-Key': key } : {}), 'X-Org-ID': orgId },
      body: JSON.stringify({ operation_id: operationId, org_id: orgId }),
      signal: ctrl.signal,
    });
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function codeOf(body) {
  if (!body || typeof body !== 'object') return '';
  return String(body.error || body.code || body.status || '').slice(0, 64);
}

/** Executor for dispatchOnce: resolves on an ack-able answer, throws a DispatchError otherwise. */
function createQuoxflowExecutor({ db, now, post, graceMs = DEFAULTS.graceMs }) {
  return async (job) => {
    let r;
    try {
      r = await post({ operationId: job.operation_id, orgId: job.org_id });
    } catch (err) {
      throw new DispatchError(`quoxflow unreachable: ${(err && err.message) || err}`, { terminal: false });
    }
    const code = codeOf(r.body);
    if (r.status === 200 && r.body && ACK_STATUSES.has(r.body.status)) return r.body.status;
    if (r.status === 404) {
      const row = db.prepare('SELECT created_at FROM dispatch_outbox WHERE operation_id = ?').get(job.operation_id);
      const inGrace = row && now - row.created_at < graceMs;
      throw new DispatchError(`404 ${code || 'no_gate'}${inGrace ? ' (inside grace window)' : ''}`, { terminal: !inGrace, status: 404, code });
    }
    if (r.status === 409 || r.status === 410) throw new DispatchError(`${r.status} ${code}`.trim(), { terminal: true, status: r.status, code });
    throw new DispatchError(`${r.status} ${code || 'unexpected answer'}`, { terminal: false, status: r.status, code });
  };
}

/** The `fail` hook for dispatchOnce: P0 failDispatch first, then the retry bookkeeping. */
function markFailure(opts) {
  return (db, operationId, err, { now = Date.now() } = {}) => {
    const changed = D.failDispatch(db, operationId, err, { now });
    if (!changed) return false;
    const r = db.prepare('SELECT attempts FROM dispatch_outbox WHERE operation_id = ?').get(operationId);
    db.prepare("UPDATE dispatch_outbox SET next_attempt_at = ?, terminal = ? WHERE operation_id = ? AND status = 'failed'")
      .run(now + backoffMs(r ? r.attempts : 1, opts), err && err.terminal ? 1 : 0, operationId);
    return true;
  };
}

function retire(db, row, reason, now) {
  const info = db.prepare("UPDATE dispatch_outbox SET status = 'retired', retired_at = ?, retired_reason = ?, next_attempt_at = NULL, updated_at = ? WHERE operation_id = ? AND status = 'failed'")
    .run(now, reason, now, row.operation_id);
  if (info.changes !== 1) return false;
  const rc = db.prepare('SELECT proposal_id FROM decision_receipts WHERE org_id = ? AND receipt_id = ?').get(row.org_id, row.receipt_id);
  // Ids only: WARD is append-only, so never the action, the content or the QuoxFlow error body.
  S.witness({ orgId: row.org_id, actorKind: 'service', actorId: ACTOR }, 'quox.proposals.dispatch.retired', {
    proposal_id: rc ? rc.proposal_id : null, operation_id: row.operation_id, receipt_id: row.receipt_id, attempts: row.attempts, reason,
  });
  console.warn(`[Proposals] dispatch ${row.operation_id} RETIRED after ${row.attempts} attempt(s) (${reason}); it will not be retried`);
  return true;
}

/**
 * Move failed rows on: a terminal answer or attempts at maxAttempts -> 'retired' (at once); a
 * transient failure whose backoff has passed -> 'pending'. A failed row with no next_attempt_at
 * (failed by plain failDispatch) waits backoff(attempts) from its updated_at.
 */
function requeueFailed(db, { now = Date.now(), maxAttempts = DEFAULTS.maxAttempts, baseMs = DEFAULTS.baseMs, capMs = DEFAULTS.capMs, orgIds, limit = 200 } = {}) {
  const out = { requeued: 0, retired: 0 };
  const orgs = Array.isArray(orgIds) ? orgIds.map(String) : null;
  if (orgs && orgs.length === 0) return out;
  const orgClause = orgs ? `AND org_id IN (${orgs.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT * FROM dispatch_outbox WHERE status = 'failed' ${orgClause} ORDER BY updated_at, operation_id LIMIT ?`)
    .all(...(orgs || []), limit);
  for (const row of rows) {
    if (row.terminal) { if (retire(db, row, 'terminal', now)) out.retired += 1; continue; }
    if (row.attempts >= maxAttempts) { if (retire(db, row, 'max_attempts', now)) out.retired += 1; continue; }
    const due = row.next_attempt_at != null ? row.next_attempt_at : row.updated_at + backoffMs(row.attempts, { baseMs, capMs });
    if (due > now) continue;
    const info = db.prepare("UPDATE dispatch_outbox SET status = 'pending', next_attempt_at = NULL, updated_at = ? WHERE operation_id = ? AND status = 'failed'")
      .run(now, row.operation_id);
    out.requeued += info.changes;
  }
  return out;
}

/** Orgs that have outbox work that is not finished (pending, claimed or failed). */
function dueOrgs(db) {
  return db.prepare("SELECT DISTINCT org_id FROM dispatch_outbox WHERE status IN ('pending','claimed','failed')").all().map((r) => r.org_id);
}

/**
 * One dispatcher pass. isEnabled(orgId) is the org setting (PROPOSALS_DISPATCH_ENABLED); an org
 * that has it off, or whose setting cannot be read, is left completely untouched.
 * opts.quoxplan is the QuoxPlan client for handoff rows (handoffExecutor.createQuoxplanHandoffClient).
 * Returns { orgs, claimed, acked, failed, errors, requeued, retired, progress }.
 */
async function runTick(db, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const now = o.now !== undefined ? o.now : Date.now();
  const r = { orgs: 0, claimed: 0, acked: 0, failed: 0, errors: 0, requeued: 0, retired: 0, progress: false };
  const enabled = [];
  for (const org of dueOrgs(db)) {
    let on = false;
    try { on = !!o.isEnabled(org); } catch (err) {
      r.errors += 1;
      console.warn(`[Proposals] dispatch setting unreadable for an org, treated as off: ${err && err.message}`);
    }
    if (on) enabled.push(org);
  }
  r.orgs = enabled.length;
  if (!enabled.length) return r;

  const rq = { now, maxAttempts: o.maxAttempts, baseMs: o.baseMs, capMs: o.capMs, orgIds: enabled };
  const add = (x) => { r.requeued += x.requeued; r.retired += x.retired; };
  add(requeueFailed(db, rq));

  // P2a: a row whose decided revision is a quoxplan_handoff goes to the QuoxPlan handoff executor
  // (o.quoxplan is its client); every other row takes the QuoxFlow path exactly as in P1.
  const H = require('./handoffExecutor.js');
  const quoxflow = createQuoxflowExecutor({ db, now, post: o.post, graceMs: o.graceMs });
  const handoff = H.createHandoffExecutor({ db, now, client: o.quoxplan });
  const executor = async (job) => {
    const h = H.handoffForJob(db, job);
    return h ? handoff(job, h) : quoxflow(job);
  };
  const fail = markFailure({ baseMs: o.baseMs, capMs: o.capMs });
  for (let i = 0; i < o.batch; i += 1) {
    let res;
    try {
      res = await D.dispatchOnce(db, { executor, now, leaseMs: o.leaseMs, fail, orgIds: enabled, ...(o.ack ? { ack: o.ack } : {}) });
    } catch (err) {
      // A throw here is after the executor ran (an ack that did not land, a db error): the row stays
      // claimed and its lease passing hands the SAME operation_id over again.
      r.errors += 1;
      console.warn(`[Proposals] dispatch pass stopped: ${err && err.message}`);
      break;
    }
    if (!res) break;
    r.claimed += 1;
    if (res.status === 'acked') r.acked += 1; else r.failed += 1;
  }

  add(requeueFailed(db, rq));
  r.progress = r.acked > 0 || r.requeued > 0 || r.retired > 0;
  return r;
}

module.exports = {
  DEFAULTS, ROUTE, DispatchError, backoffMs, postProposalDecision, createQuoxflowExecutor,
  markFailure, requeueFailed, dueOrgs, runTick,
};
