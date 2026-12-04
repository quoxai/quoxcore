'use strict';

/**
 * AQ-9E-14: the network edges that make an InboxQ proposal ONE record in the
 * shared Approvals queue (auth inbox_items) and in `quox mail proposals`.
 * Pure policy (what to mint, what a callback must prove, the CAS) lives in
 * api.js; this module only talks to auth. server.js wires the mint and close
 * into api.js with configureApprovalsQueue; unit tests stub every function here.
 *
 *  - mintProposalApprovalItem: the kind 'approval' card (lib/inboxMint.js).
 *  - fetchAuthInboxItem: the REAL stored item, re-read by id AND org, for the
 *    decided callback to verify (never trust the callback body).
 *  - closeApprovalItemViaAuth: InboxQ decided first, so close the card through
 *    auth's internal resolve. A person's decision is proven with an
 *    x-human-decision token auth mints on that person's own credentials; when
 *    auth will not mint one (e.g. no step-up PIN on this request), the close is
 *    recorded as what it is, this service, never as an unproven human.
 */

const { mintInboxItem } = require('../inboxMint.js');
const { scopedServiceKey } = require('../internalServiceHeaders.js');

function authBase() {
  return process.env.AUTH_SERVICE_URL
    || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
}

/** -> the minted item id. Throws on a failed or deduplicated mint (the caller keeps the proposal and audits). */
async function mintProposalApprovalItem(fields, { mint = mintInboxItem } = {}) {
  const r = await mint({
    orgId: fields.orgId,
    title: fields.title,
    bodyMd: fields.bodyMd,
    kind: 'approval',
    priority: fields.priority || 'normal',
    payload: fields.payload,
    assigneeUserId: fields.assigneeUserId || undefined,
  });
  if (!r || !r.ok) throw new Error((r && r.error) || 'inbox mint failed');
  // A dedup answer names ANOTHER card; linking this proposal to it would let one decision act on two records.
  if (r.deduplicated) throw new Error('inbox mint was deduplicated onto an existing card');
  if (!r.itemId) throw new Error('inbox mint returned no item id');
  return r.itemId;
}

/**
 * AQ-9E-14: an info card to the person whose Approvals decision on an InboxQ proposal did not
 * apply (refused or lost a race), so a card reading Approved never hides that nothing happened.
 * -> the item id, or throws (the caller audits).
 */
async function mintDecisionNotAppliedNotice({ orgId, userId, proposalId, approvalItemId, decision, reason, hint }, { mint = mintInboxItem } = {}) {
  const verb = decision === 'deny' ? 'denial' : 'approval';
  const r = await mint({
    orgId,
    title: `InboxQ proposal ${proposalId}: your ${verb} did not apply`,
    bodyMd: `Your ${verb} of InboxQ proposal ${proposalId} in Approvals did not take effect: ${reason}.\n\n${hint}`,
    kind: 'info',
    priority: 'normal',
    payload: { source: 'inboxq', proposalId, approvalItemId: approvalItemId || null, reason },
    assigneeUserId: userId,
  });
  if (!r || !r.ok) throw new Error((r && r.error) || 'inbox mint failed');
  return r.itemId || null;
}

/** -> the stored item or null (404). Throws on transport / non-2xx so the caller refuses rather than guesses. */
async function fetchAuthInboxItem({ orgId, itemId }, { fetchImpl = fetch } = {}) {
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!serviceKey) throw new Error('INTERNAL_SERVICE_KEY not configured');
  const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items/${encodeURIComponent(itemId)}`, {
    headers: { 'x-service-key': serviceKey },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`inbox lookup returned ${res.status}`);
  const data = await res.json().catch(() => null);
  return (data && data.item) || null;
}

/** The person's own credentials from a request the collector authenticated as them. Null for a service caller. */
function userAuthFromRequest(req) {
  if (!req || req.service) return null;
  const h = req.headers || {};
  const authorization = typeof h.authorization === 'string' && h.authorization.startsWith('Bearer ') ? h.authorization : null;
  const cookie = !authorization && typeof h.cookie === 'string' && h.cookie ? h.cookie : null;
  if (!authorization && !cookie) return null;
  const stepUpToken = typeof h['x-step-up-token'] === 'string' && h['x-step-up-token'] ? h['x-step-up-token'] : null;
  return { authorization, cookie, stepUpToken };
}

async function obtainHumanDecisionToken({ orgId, itemId, decision, userAuth }, fetchImpl) {
  try {
    const res = await fetchImpl(`${authBase()}/api/orgs/${encodeURIComponent(orgId)}/inbox/${encodeURIComponent(itemId)}/human-decision-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(userAuth.authorization ? { Authorization: userAuth.authorization } : { Cookie: userAuth.cookie }),
        ...(userAuth.stepUpToken ? { 'x-step-up-token': userAuth.stepUpToken } : {}),
      },
      body: JSON.stringify({ decision }),
      signal: AbortSignal.timeout(10000),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || typeof (json && json.token) !== 'string') return null;
    return json.token;
  } catch {
    return null;
  }
}

/**
 * Close the Approvals card after InboxQ's CAS decided the proposal. Never throws.
 * -> { ok, status, proof: 'human_token'|'service' }
 */
async function closeApprovalItemViaAuth({ orgId, itemId, decision, userId, userAuth = null }, { fetchImpl = fetch } = {}) {
  const token = userAuth && userId ? await obtainHumanDecisionToken({ orgId, itemId, decision, userAuth }, fetchImpl) : null;
  const human = Boolean(token);
  try {
    const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/${encodeURIComponent(itemId)}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-service-key': scopedServiceKey('decision'),
        'x-actor-type': human ? 'human' : 'service',
        'x-actor-id': human ? userId : 'collector:inboxq',
        ...(human ? { 'x-human-decision': token } : {}),
      },
      body: JSON.stringify({ action: decision, reason: `Decided in InboxQ (quox mail resolve)${userId ? ` by user ${String(userId).slice(0, 64)}` : ''}` }),
      signal: AbortSignal.timeout(10000),
    });
    return { ok: res.ok, status: res.status, proof: human ? 'human_token' : 'service' };
  } catch (e) {
    return { ok: false, status: 0, proof: human ? 'human_token' : 'service', error: (e && e.message) || String(e) };
  }
}

/**
 * AQ-9E (VULCAN bar 3): close an InboxQ proposal's card as WITHDRAWN after the collector's CAS
 * withdrew the proposal. Not a decision: auth's service-key route records no resolver and no
 * decision proof, and only closes an inboxq card bound to this proposal id. Never throws.
 * withdrawnBy / actorKind are what this service verified, sent for the record only.
 * -> { ok, status }
 */
async function withdrawApprovalItemViaAuth({ orgId, itemId, proposalId, reason = null, withdrawnBy = null, actorKind = null }, { fetchImpl = fetch } = {}) {
  try {
    const serviceKey = process.env.INTERNAL_SERVICE_KEY;
    if (!serviceKey) return { ok: false, status: 0, error: 'INTERNAL_SERVICE_KEY not configured' };
    const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/${encodeURIComponent(itemId)}/withdraw-inboxq`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-service-key': serviceKey },
      body: JSON.stringify({ proposal_id: proposalId, reason, withdrawn_by: withdrawnBy, actor_kind: actorKind }),
      signal: AbortSignal.timeout(10000),
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, status: 0, error: (e && e.message) || String(e) };
  }
}

module.exports = {
  withdrawApprovalItemViaAuth,
  mintProposalApprovalItem,
  mintDecisionNotAppliedNotice,
  fetchAuthInboxItem,
  closeApprovalItemViaAuth,
  userAuthFromRequest,
};
