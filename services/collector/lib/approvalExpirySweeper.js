'use strict';

/**
 * approvalExpirySweeper.js — APPROVAL-SPAM 3/6 (owner yes, 2026-10-03).
 *
 * "Do it now" execution approvals (a shell command, a restart, a VM action)
 * that nobody decided within the hour are meaningless later, yet they piled up:
 * 20 stale cards in the owner's inbox and ~1000 orphaned pending rows (a
 * Discord bridge poller blocked on approval every minute for 12 hours). This
 * sweeper expires them and closes their human-facing card through the governed
 * auth route.
 *
 * 2026-10-10: it now closes EVERY tool's card at APPROVAL_MAX_AGE_MS, the same
 * age at which toolResume.js refuses to run it. It used to skip "meant to wait"
 * tools (x_post, email_send, notesq_update), but the resume path refused those
 * after an hour anyway, so their cards sat approvable and a late Approve did
 * nothing while the card said approved. A card must never outlive its ability
 * to run. If drafts should wait longer, raise the shared lifetime for them in
 * approvalTtl.js so both sides move together.
 *
 * Loop hygiene (CLAUDE.md): bounded batch per tick; card-close failures are
 * counted distinctly from expiries; the row is expired first (CAS), so it is
 * durably retired and never picked again even if closing the card failed. An
 * expired approval cannot be resumed (claimForResume only claims 'pending').
 *
 * MCP-14 (FND_01M6V4Q5YK7HHVWDD1WY1KXKSY): the same tick also retires rows stuck in
 * 'resuming' (a crash between the resume claim and finalize left them there forever).
 * Past STUCK_RESUMING_MS since the claim they move to 'error' with result reason
 * 'stuck_resuming' and outcome_unknown (the action may have run). Bounded batch, CAS
 * on status + age (a resume that finishes meanwhile wins), sweep failures counted
 * distinctly from an empty sweep, and a swept row is terminal so never picked again.
 */

const { APPROVAL_MAX_AGE_MS, approvalMaxAgeFor } = require('./approvalTtl.js');

const DEFAULT_TTL_MS = APPROVAL_MAX_AGE_MS;
const BATCH = 200;
// Well past any resume execution wait, so a slow-but-live run is never swept from under itself.
const STUCK_RESUMING_MS = 30 * 60 * 1000;

/**
 * 2026-11-09 (boot-jobs-guard): bootMs/settleMs keep every tick inside the post-boot settle a
 * no-op (the first run used to fire 2 min after every boot). When the store offers
 * scanSweepCandidates, candidates come from one chunked, yielding rowid walk that resumes from
 * the lowest live row it saw, with a full re-walk every fullWalkEvery ticks (belt and braces).
 */
function createApprovalExpirySweeper({
  store, cancelCard, now = () => Date.now(), ttlMs = DEFAULT_TTL_MS, log = console.log,
  bootMs = null, settleMs = 0, chunk = 500, yieldFn = null, fullWalkEvery = 12,
  stuckResumingMs = STUCK_RESUMING_MS,
} = {}) {
  if (!store || typeof cancelCard !== 'function') throw new Error('approvalExpirySweeper: store and cancelCard are required');
  let floorRowid = 0;
  let ticksSinceFullWalk = null; // null = no walk yet: the first walk is always full

  async function closeCard(r) {
    if (!r.org_id) { store.setExpiryCloseState(r.approval_id, true); return true; }
    let ok = false;
    try {
      ok = (await cancelCard(r.org_id, r.approval_id, `expired: no decision within ${Math.round(ttlMs / 60000)} minutes`)) !== false;
    } catch { ok = false; }
    // A failed close parks the row in a non-resumable retry state instead of
    // leaving a card nobody can act on (live 2026-10-03: the first sweep ran
    // while auth was restarting and every close failed).
    store.setExpiryCloseState(r.approval_id, ok);
    return ok;
  }

  async function candidates() {
    if (typeof store.scanSweepCandidates !== 'function') {
      return { retries: store.listCloseRetries({ limit: BATCH }), stale: () => store.listStalePending({ olderThan: now() - ttlMs, limit: BATCH }) };
    }
    const full = ticksSinceFullWalk == null || ticksSinceFullWalk >= fullWalkEvery;
    const scan = await store.scanSweepCandidates({
      olderThan: now() - ttlMs, fromRowid: full ? 0 : floorRowid, chunk, limit: BATCH,
      // A fresh paced yield per walk: one kept across ticks would count the idle gap as work.
      yieldFn: typeof yieldFn === 'function' ? yieldFn : require('./bootYield.js').createPacedYield(),
    });
    floorRowid = scan.floorRowid;
    ticksSinceFullWalk = full ? 1 : ticksSinceFullWalk + 1;
    return { retries: scan.closeRetries, stale: () => scan.stale };
  }

  async function tick() {
    if (bootMs != null && now() - bootMs < settleMs) {
      return { expired: 0, cardFailures: 0, cardsRetried: 0, scanned: 0, skipped: 'boot_settle' };
    }
    let cardsRetried = 0; let cardFailures = 0;
    const c = await candidates();
    for (const r of c.retries) {
      if (await closeCard(r)) cardsRetried += 1; else cardFailures += 1;
    }
    const rows = c.stale();
    let expired = 0;
    for (const r of rows) {
      // QORTEX-VNEXT P7: a long-lived tool (approvalMaxAgeFor) is not stale until ITS own age; only ever longer
      // than ttlMs, never shorter, so the default sweep is unchanged for every other tool.
      if (r.created_at && now() - Number(r.created_at) <= Math.max(ttlMs, approvalMaxAgeFor(r.tool_name))) continue;
      if (!store.expirePending(r.approval_id)) continue; // someone decided it meanwhile
      expired += 1;
      if (!(await closeCard(r))) cardFailures += 1;
    }
    const stuckBefore = now() - stuckResumingMs;
    let stuckResumingSwept = 0; let stuckResumingFailures = 0;
    for (const r of store.listStuckResuming({ olderThan: stuckBefore, limit: BATCH })) {
      try {
        if (store.failStuckResuming(r.approval_id, { olderThan: stuckBefore, stuckMs: now() - Number(r.updated_at) })) stuckResumingSwept += 1;
      } catch { stuckResumingFailures += 1; }
    }
    if (expired || cardFailures || cardsRetried || stuckResumingSwept || stuckResumingFailures) {
      log(`[ApprovalExpiry] expired ${expired}; card closes retried ok ${cardsRetried}; card-close failures ${cardFailures}; stuck resuming swept ${stuckResumingSwept}; stuck resuming sweep failures ${stuckResumingFailures}`);
    }
    return { expired, cardFailures, cardsRetried, scanned: rows.length, stuckResumingSwept, stuckResumingFailures };
  }

  return { tick };
}

module.exports = { createApprovalExpirySweeper, DEFAULT_TTL_MS, STUCK_RESUMING_MS };
