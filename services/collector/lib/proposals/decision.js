'use strict';

/**
 * QUOXPROPOSALS decision authority (P0). decide() is the ONLY writer of decision receipts.
 *
 * One decision per org + proposal + revision + round, taken inside one BEGIN IMMEDIATE
 * transaction: idempotency lookup, proposal load, state / revision / round / action_hash /
 * expiry checks, a fenced state UPDATE, then the receipt, the idempotency row and (approve
 * only) the dispatch outbox row. Anything that throws inside rolls the whole lot back.
 *
 * Dispatch is recovery-only in P0: a claimer leases outbox rows and hands an injected executor
 * the same operation_id on every attempt (executors dedup on it). The dispatcher never writes
 * receipts. There is no real executor yet.
 *
 * P5 status verbs (defer, delegate, modify) go through the same transaction with the same auth,
 * idempotency and fencing. They authorise nothing: no outbox row, the stored state stays pending,
 * and the proposal row only gains deferred_until, assigned_to or changes_requested_round.
 */

const S = require('./store.js');
const { VERBS, STATUS_VERBS, ALL_VERBS } = require('./ownership.js');

const { ProposalError } = S;
const DECIDER_ROLES = new Set(['owner', 'admin']);
/** QINTEL-R1: the receipt's name for a solo owner deciding a proposal an agent drafted on their behalf. */
const SOLO_OWNER_ON_BEHALF = 'solo_owner_on_behalf';

/** Deterministic: the same receipt always authorises the same operation. */
/**
 * QINTEL-R1 (VULCAN on d57265bc7): the step-up subject a solo-owner decision must carry. Binds the PIN to one proposal,
 * one revision and one verb, so a token minted for anything else (or with no subject) never passes.
 */
function proposalStepUpSubject(proposalId, revision, verb) {
  return `proposal:${proposalId}:r${revision}:${verb}`;
}

function operationIdFor(receiptId) {
  return `op_${S.sha256(`quox.proposals.dispatch:${receiptId}`).slice(0, 32)}`;
}

function isVerb(v) { return typeof v === 'string' && ALL_VERBS.includes(v); }
function isStatusVerb(v) { return typeof v === 'string' && STATUS_VERBS.includes(v); }

function authorise(ctx) {
  S.requireCtx(ctx);
  if (ctx.actorKind !== 'human' || typeof ctx.userId !== 'string' || !ctx.userId) {
    throw new ProposalError('human_required', 403, 'only a person can decide a proposal');
  }
  const role = typeof ctx.role === 'string' ? ctx.role.trim().toLowerCase() : '';
  if (!DECIDER_ROLES.has(role)) throw new ProposalError('decide_forbidden', 403, 'only an org owner or admin can decide a proposal');
  return role;
}

function intOf(v, what) {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || n < 1) throw new ProposalError('invalid_input', 400, `${what} must be a positive integer`);
  return n;
}

function validateInput(input) {
  const i = input || {};
  if (!isVerb(i.verb)) throw new ProposalError('unknown_verb', 422, `verb must be one of ${ALL_VERBS.join(', ')}`);
  if (typeof i.idem_key !== 'string' || !i.idem_key.trim() || i.idem_key.length > 200) {
    throw new ProposalError('idempotency_key_required', 400, 'an Idempotency-Key of at most 200 characters is required');
  }
  if (typeof i.proposal_id !== 'string' || !i.proposal_id) throw new ProposalError('invalid_input', 400, 'proposal_id is required');
  const revision = intOf(i.revision, 'revision');
  const round = intOf(i.round, 'round');
  if (typeof i.action_hash !== 'string' || !/^[0-9a-f]{64}$/.test(i.action_hash)) throw new ProposalError('invalid_input', 400, 'action_hash must be the sha256 shown with the proposal');
  const reasonCode = i.reason_code === undefined || i.reason_code === null || i.reason_code === '' ? null : i.reason_code;
  if (reasonCode !== null && (typeof reasonCode !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(reasonCode))) {
    throw new ProposalError('invalid_input', 400, 'reason_code must be a short code (letters, digits, _ . : -)');
  }
  const comment = i.comment === undefined || i.comment === null || i.comment === '' ? null : i.comment;
  if (comment !== null && (typeof comment !== 'string' || comment.length > 2000)) throw new ProposalError('invalid_input', 400, 'comment must be at most 2000 characters');
  // P5: verb-specific fields. Absent ones stay undefined so the request hash of approve / reject is unchanged.
  let until; let toUserId;
  if (i.verb === 'defer') {
    if (i.until === undefined || i.until === null || i.until === '') throw new ProposalError('invalid_input', 400, 'defer needs until (an ISO time in the future)');
    until = S.toMs(i.until, 'until');
  }
  if (i.verb === 'delegate') {
    if (typeof i.to_user_id !== 'string' || !i.to_user_id.trim() || i.to_user_id.length > 200) throw new ProposalError('invalid_input', 400, 'delegate needs to_user_id (an owner or admin of this org)');
    toUserId = i.to_user_id.trim();
  }
  if (i.verb === 'modify' && (comment === null || !comment.trim())) throw new ProposalError('invalid_input', 400, 'modify needs a comment saying what to change');
  return { proposal_id: i.proposal_id, verb: i.verb, revision, round, action_hash: i.action_hash, reason_code: reasonCode, comment, until, to_user_id: toUserId, idem_key: i.idem_key.trim() };
}

function currentOf(db, p) {
  const rev = S.revisionRow(db, p.org_id, p.id, p.current_revision);
  return { state: p.state, revision: p.current_revision, round: p.current_round, action_hash: rev ? rev.action_hash : null };
}

function outboxFor(db, orgId, receiptId) {
  const r = db.prepare('SELECT operation_id FROM dispatch_outbox WHERE org_id = ? AND receipt_id = ?').get(orgId, receiptId);
  return r ? r.operation_id : null;
}

/**
 * P5 delegate: the target the route verified (ctx.delegateTarget = { userId, role, active }, read from
 * the org's memberships in the caller's org). Fail closed unless it is the same user, active, an owner
 * or admin, and neither the caller nor the producer of the proposal.
 */
function assertDelegateTarget(ctx, req, first, rev) {
  const t = ctx.delegateTarget;
  const bad = (why) => new ProposalError('delegate_target_invalid', 422, `cannot delegate to ${req.to_user_id}: ${why}`);
  if (!t || typeof t !== 'object' || t.userId !== req.to_user_id) throw bad('they are not an active owner or admin of this org');
  if (t.active !== true || !DECIDER_ROLES.has(String(t.role || '').trim().toLowerCase())) throw bad('they are not an active owner or admin of this org');
  if (req.to_user_id === ctx.userId) throw bad('that is you');
  const producers = [first, rev].filter((r) => r && r.created_by_kind === 'human').map((r) => r.created_by);
  if (producers.includes(req.to_user_id)) throw bad('they wrote this proposal');
}

/**
 * Decide one proposal revision. ctx: { orgId, actorKind, userId, role, stepUp, delegateTarget?, soloOwnerDeciders?, stepUpJti?, stepUpSubject? }.
 * input: { proposal_id, verb, revision, round, action_hash, reason_code?, comment?, until? (defer),
 *          to_user_id? (delegate), idem_key }.
 * Returns { status: 201|200, receipt, operation_id|null }; throws ProposalError otherwise.
 * opts.onStateUpdated is a test seam that runs inside the transaction after the state UPDATE.
 */
function decide(db, ctx, input, { now = Date.now(), onStateUpdated } = {}) {
  const role = authorise(ctx);
  const req = validateInput(input);
  const requestHash = S.sha256(S.canonicalJson({
    proposal_id: req.proposal_id, verb: req.verb, revision: req.revision, round: req.round,
    action_hash: req.action_hash, reason_code: req.reason_code, comment: req.comment,
    until: req.until, to_user_id: req.to_user_id,
  }));

  const tx = db.transaction(() => {
    const idem = db.prepare('SELECT * FROM decision_idempotency WHERE org_id = ? AND actor_id = ? AND idem_key = ?').get(ctx.orgId, ctx.userId, req.idem_key);
    if (idem) {
      if (idem.request_hash !== requestHash) {
        throw new ProposalError('idempotency_key_reuse', 422, 'this Idempotency-Key was already used for a different decision');
      }
      const receipt = db.prepare('SELECT * FROM decision_receipts WHERE org_id = ? AND receipt_id = ?').get(ctx.orgId, idem.receipt_id);
      return { status: 200, receipt, operation_id: outboxFor(db, ctx.orgId, idem.receipt_id), replay: true };
    }

    const p = S.proposalRow(db, ctx.orgId, req.proposal_id);
    if (!p) throw new ProposalError('not_found', 404, 'no such proposal');
    if (p.state !== 'pending') throw new ProposalError('conflict', 409, `this proposal is already ${p.state}`, { current: currentOf(db, p) });
    if (req.revision !== p.current_revision || req.round !== p.current_round) {
      throw new ProposalError('stale_revision', 409, 'the proposal has changed since you read it; read it again', { current: currentOf(db, p) });
    }
    const rev = S.revisionRow(db, ctx.orgId, p.id, p.current_revision);
    if (!rev || rev.action_hash !== req.action_hash) {
      throw new ProposalError('action_changed', 409, 'the action is not the one you were shown; read it again', { current: currentOf(db, p) });
    }
    if (rev.expires_at && rev.expires_at <= now) throw new ProposalError('expired', 409, 'this proposal has expired', { current: { ...currentOf(db, p), state: 'expired' } });

    // No self-decision (same rule as the inbox): the person who wrote the revision being decided
    // can neither approve nor reject it. An agent's proposal is a different principal.
    if (rev.created_by_kind === 'human' && rev.created_by === ctx.userId) {
      throw new ProposalError('self_decision_forbidden', 403, 'you wrote this revision, so another owner or admin must decide it');
    }
    // QINTEL-Q6: an agent's revision drafted FOR a person (chat's proposals_draft) is that person's ask, so they
    // cannot decide it alone either; another owner or admin must.
    // QINTEL-R1 (owner decision 2026-11-17): the ONE exception. When the route verified, live, that this person is the
    // org's only human owner or admin (soloOwnerDeciders === 1) AND a live step-up PIN on this request (stepUp), they
    // may decide it, and the receipt names the exception. Anything less keeps the refusal.
    let exception = null;
    if (rev.on_behalf_of && rev.on_behalf_of === ctx.userId) {
      const bound = typeof ctx.stepUpJti === 'string' && ctx.stepUpJti !== ''
        && ctx.stepUpSubject === proposalStepUpSubject(p.id, req.revision, req.verb);
      if (ctx.soloOwnerDeciders !== 1 || ctx.stepUp !== true || !bound) {
        throw new ProposalError('self_decision_forbidden', 403, 'this proposal was drafted at your request, so another owner or admin must decide it');
      }
      exception = SOLO_OWNER_ON_BEHALF;
    }

    // P5: a modify on this round asked the producer for a new revision. Until it arrives (which bumps the
    // round and clears this), nothing else is decided on this revision and round. A further modify is allowed.
    if (req.verb !== 'modify' && p.changes_requested_round !== null && p.changes_requested_round !== undefined && p.changes_requested_round === p.current_round) {
      throw new ProposalError('changes_requested', 409, 'changes were requested on this revision; the producer must revise first', { current: { ...currentOf(db, p), state: 'changes_requested' } });
    }

    // P5: once delegated, only the assignee or an org owner acts on it (every verb, re-delegation too).
    if (p.assigned_to && p.assigned_to !== ctx.userId && role !== 'owner') {
      throw new ProposalError('delegated_to_other', 409, 'this proposal was delegated to another owner or admin', { assigned_to: p.assigned_to });
    }
    if (req.verb === 'defer') {
      if (req.until <= now) throw new ProposalError('invalid_input', 400, 'until must be in the future');
      if (rev.expires_at && req.until > rev.expires_at) throw new ProposalError('invalid_input', 400, 'until must not be after the proposal expires');
    }
    if (req.verb === 'delegate') assertDelegateTarget(ctx, req, S.revisionRow(db, ctx.orgId, p.id, 1), rev);

    // The fenced UPDATE: still pending, still this revision and round. Status verbs set their column only.
    const fence = "WHERE org_id = ? AND id = ? AND state = 'pending' AND current_revision = ? AND current_round = ?";
    let info;
    if (req.verb === 'defer') {
      info = db.prepare(`UPDATE proposals SET deferred_until = ?, updated_at = ? ${fence}`).run(req.until, now, ctx.orgId, p.id, req.revision, req.round);
    } else if (req.verb === 'delegate') {
      info = db.prepare(`UPDATE proposals SET assigned_to = ?, updated_at = ? ${fence}`).run(req.to_user_id, now, ctx.orgId, p.id, req.revision, req.round);
    } else if (req.verb === 'modify') {
      info = db.prepare(`UPDATE proposals SET changes_requested_round = current_round, updated_at = ? ${fence}`).run(now, ctx.orgId, p.id, req.revision, req.round);
    } else {
      const newState = req.verb === 'approve' ? 'approved' : 'rejected';
      info = db.prepare(`UPDATE proposals SET state = ?, updated_at = ? ${fence}`).run(newState, now, ctx.orgId, p.id, req.revision, req.round);
    }
    if (info.changes !== 1) throw new ProposalError('conflict', 409, 'decided by someone else, read it again', { current: currentOf(db, S.proposalRow(db, ctx.orgId, p.id)) });
    if (typeof onStateUpdated === 'function') onStateUpdated();

    const receiptId = S.newId('rcpt');
    db.prepare(`INSERT INTO decision_receipts (org_id, receipt_id, proposal_id, revision, round, verb, action_hash, decided_by, actor_type, role, step_up, reason_code, comment, decided_at, defer_until, delegate_to, exception)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'human', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(ctx.orgId, receiptId, p.id, req.revision, req.round, req.verb, rev.action_hash, ctx.userId, role, ctx.stepUp ? 1 : 0, req.reason_code, req.comment, now, req.until ?? null, req.to_user_id ?? null, exception);
    if (exception) {
      // Spend the bound step-up once. A replay of the same jti (any verb, any key) is refused and nothing is written.
      try {
        db.prepare('INSERT INTO decision_step_ups (org_id, jti, subject, receipt_id, used_by, used_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(ctx.orgId, ctx.stepUpJti, ctx.stepUpSubject, receiptId, ctx.userId, now);
      } catch (err) {
        if (err && /UNIQUE|PRIMARY KEY/.test(String(err.code || '') + String(err.message || ''))) {
          throw new ProposalError('step_up_required', 403, 'that step-up PIN confirmation was already used; confirm again with your PIN', { reason: 'token_already_used', scope: 'approve', subject: ctx.stepUpSubject });
        }
        throw err;
      }
    }
    db.prepare('INSERT INTO decision_idempotency (org_id, actor_id, idem_key, request_hash, receipt_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ctx.orgId, ctx.userId, req.idem_key, requestHash, receiptId, now);
    let operationId = null;
    if (req.verb === 'approve') {
      operationId = operationIdFor(receiptId);
      db.prepare("INSERT INTO dispatch_outbox (org_id, operation_id, receipt_id, status, attempts, created_at, updated_at) VALUES (?, ?, ?, 'pending', 0, ?, ?)")
        .run(ctx.orgId, operationId, receiptId, now, now);
    }
    const receipt = db.prepare('SELECT * FROM decision_receipts WHERE org_id = ? AND receipt_id = ?').get(ctx.orgId, receiptId);
    return { status: 201, receipt, operation_id: operationId, replay: false };
  });

  let out;
  try {
    out = tx.immediate();
  } catch (err) {
    if (err && (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_BUSY_SNAPSHOT')) {
      throw new ProposalError('busy', 503, 'another decision is being written; try again');
    }
    throw err;
  }
  if (out.status === 201) {
    const r = out.receipt;
    S.witness({ ...ctx, actorKind: 'human' }, `quox.proposals.decision.${r.verb}`, {
      proposal_id: r.proposal_id, revision: r.revision, round: r.round, receipt_id: r.receipt_id,
      operation_id: out.operation_id, verb: r.verb, action_hash: r.action_hash, step_up: r.step_up,
      ...(r.defer_until ? { defer_until: r.defer_until } : {}), ...(r.delegate_to ? { delegate_to: r.delegate_to } : {}),
      ...(r.exception ? { exception: r.exception, step_up_subject: ctx.stepUpSubject, step_up_jti: ctx.stepUpJti } : {}),
    });
  }
  return { status: out.status, receipt: out.receipt, operation_id: out.operation_id };
}

// ── dispatch (recovery only) ────────────────────────────────────────────────

/**
 * Lease one pending (or lease-expired claimed) outbox row. Returns the claimed row or null.
 * orgIds (P1, optional): only rows of these orgs; omitted means every org (the P0 behaviour).
 */
function claimDispatch(db, { now = Date.now(), leaseMs = 60_000, orgIds } = {}) {
  const orgs = Array.isArray(orgIds) ? orgIds.map(String) : null;
  if (orgs && orgs.length === 0) return null;
  const orgClause = orgs ? `AND org_id IN (${orgs.map(() => '?').join(',')})` : '';
  return db.transaction(() => {
    const row = db.prepare(`SELECT * FROM dispatch_outbox
      WHERE (status = 'pending' OR (status = 'claimed' AND claimed_until IS NOT NULL AND claimed_until <= ?)) ${orgClause}
      ORDER BY created_at, operation_id LIMIT 1`).get(now, ...(orgs || []));
    if (!row) return null;
    const info = db.prepare(`UPDATE dispatch_outbox SET status = 'claimed', attempts = attempts + 1, claimed_until = ?, updated_at = ?
      WHERE operation_id = ? AND (status = 'pending' OR (status = 'claimed' AND claimed_until <= ?))`)
      .run(now + leaseMs, now, row.operation_id, now);
    if (info.changes !== 1) return null;
    return db.prepare('SELECT * FROM dispatch_outbox WHERE operation_id = ?').get(row.operation_id);
  }).immediate();
}

function ackDispatch(db, operationId, { now = Date.now() } = {}) {
  return db.prepare("UPDATE dispatch_outbox SET status = 'acked', claimed_until = NULL, last_error = NULL, updated_at = ? WHERE operation_id = ? AND status = 'claimed'")
    .run(now, operationId).changes === 1;
}

function failDispatch(db, operationId, err, { now = Date.now() } = {}) {
  const msg = String((err && err.message) || err || 'failed').slice(0, 500);
  return db.prepare("UPDATE dispatch_outbox SET status = 'failed', claimed_until = NULL, last_error = ?, updated_at = ? WHERE operation_id = ? AND status = 'claimed'")
    .run(msg, now, operationId).changes === 1;
}

/**
 * Claim one row and hand it to the injected executor with its operation_id. A throw from the
 * executor marks the row failed; a crash after the executor but before the ack leaves the row
 * claimed, so the next claim after the lease passes the SAME operation_id again.
 */
async function dispatchOnce(db, { executor, now = Date.now(), leaseMs = 60_000, ack = ackDispatch, fail = failDispatch, orgIds } = {}) {
  if (typeof executor !== 'function') throw new Error('dispatchOnce needs an executor');
  const job = claimDispatch(db, { now, leaseMs, orgIds });
  if (!job) return null;
  try {
    await executor({ operation_id: job.operation_id, org_id: job.org_id, receipt_id: job.receipt_id, attempt: job.attempts });
  } catch (err) {
    fail(db, job.operation_id, err, { now });
    return { operation_id: job.operation_id, status: 'failed' };
  }
  ack(db, job.operation_id, { now });
  return { operation_id: job.operation_id, status: 'acked' };
}

module.exports = { DECIDER_ROLES, SOLO_OWNER_ON_BEHALF, proposalStepUpSubject, operationIdFor, isVerb, isStatusVerb, decide, claimDispatch, ackDispatch, failDispatch, dispatchOnce };
