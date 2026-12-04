/**
 * Qlarity ask-to-grant origin flow. Instead of dead-ending on a 403
 * (egress_denied: not_in_allowlist), an agent FILES an owner approval to add
 * the origin to the org's Qlarity allowlist. Shape mirrors the QuoxPlan
 * completion HITL pattern (lib/quoxplanTools.js pushQuoxplanApproval +
 * server.js /api/internal/quoxplan/approvals/decide).
 *
 * HARD RULE: the filer only FILES. addOrigin is called ONLY from
 * decideQlarityGrant, which server.js exposes behind req.service (the Inbox
 * callback after a HUMAN approves). An agent can never self-grant.
 *
 * Dedup: the auth inbox route dedups an identical title+kind created within
 * 30 minutes (services/auth/routes/inbox.js) and answers
 * { deduplicated: true, existing_item_id }. The title embeds the normalised
 * origin, so repeat asks for one origin collapse server-side. Limitation: the
 * window is 30 minutes, so a still-pending ask older than that can be filed
 * again. No client-side pending-list GET is done.
 */
'use strict';

const { mintInboxItem } = require('./inboxMint.js');
const { normaliseOrigin } = require('./qlarityAllowlistStore.js');

const CALLBACK_URL = '/api/internal/qlarity/approvals/decide';
const GRANT_ACTION = 'qlarity_grant_origin';

async function requestQlarityOriginGrant({ orgId, origin, actor, reason } = {}) {
  const n = normaliseOrigin(origin);
  if (!n.ok) return { ok: false, error: 'bad_origin', message: n.reason };
  if (!orgId) return { ok: false, error: 'orgId is required' };
  const norm = n.origin;
  const r = await mintInboxItem({
    orgId,
    title: `Grant Qlarity browser access to ${norm}?`,
    bodyMd: `An agent${actor ? ` (\`${actor}\`)` : ''} asked to inspect ${norm} with the governed browser, but it is not on this org's Qlarity allowlist. Approve to add it.${reason ? ` Reason: ${reason}` : ''}`,
    kind: 'approval',
    priority: 'high',
    payload: {
      source: 'qlarity',
      what: {
        action: 'grant Qlarity browser access',
        target: norm,
        summary: `add ${norm} to the Qlarity egress allowlist for this org`,
      },
      action: GRANT_ACTION,
      action_params: { origin: norm, org_id: orgId },
      callback_url: CALLBACK_URL,
    },
  });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, itemId: r.itemId, ...(r.deduplicated ? { deduped: true } : {}) };
}

/**
 * Core of POST /api/internal/qlarity/approvals/decide (route is a thin
 * wrapper). Returns { status, body }. Audits the decision unconditionally.
 */
function decideQlarityGrant({ body, addOrigin, audit }) {
  const { inbox_item_id, action, approver, reason, action_params } = body || {};
  if (!action || !['approve', 'deny'].includes(action)) {
    return { status: 400, body: { error: 'action must be "approve" or "deny"' } };
  }
  if (!action_params || !action_params.origin) {
    return { status: 400, body: { error: 'action_params.origin is required' } };
  }
  const { origin } = action_params;
  const orgId = action_params.org_id || null;
  const corr = `QLARITY_GRANT_${Date.now()}`;
  const base = { type: 'event', to: 'system.qlarity', corr, org_id: orgId };

  audit({
    ...base,
    from: approver ? `human.${approver}` : 'system.inbox',
    intent: action === 'approve' ? 'qlarity.allowlist.grant.approved' : 'qlarity.allowlist.grant.denied',
    payload: { origin, inbox_item_id, approver, reason, org_id: orgId },
  });

  if (action === 'deny') return { status: 200, body: { denied: true, inbox_item_id, origin } };
  if (!orgId) return { status: 400, body: { error: 'action_params.org_id is required' } };

  const result = addOrigin({
    orgId,
    origin,
    addedBy: `hitl:${approver || 'owner'}`,
    note: `granted via owner approval ${inbox_item_id}`,
  });
  if (!result || !result.ok) {
    const detail = (result && (result.reason || result.error)) || 'add failed';
    audit({
      ...base, type: 'error', from: 'system.collector', intent: 'qlarity.allowlist.grant.failed',
      payload: { origin, inbox_item_id, detail, org_id: orgId },
    });
    return { status: 400, body: { error: 'bad_origin', detail } };
  }
  audit({
    ...base, from: 'system.collector', intent: 'qlarity.allowlist.granted',
    payload: { origin: result.entry ? result.entry.origin : origin, inbox_item_id, approver, org_id: orgId },
  });
  return { status: 200, body: { granted: true, origin, inbox_item_id } };
}

/**
 * Default item lookup: the auth service's internal single-item GET (the same
 * one the X plugin uses to verify approvals, auth/routes/inbox.js). The auth
 * query filters on BOTH id and org, so a body org that does not own the item
 * gets a 404. Returns the item or null; throws on transport/5xx so the caller
 * refuses rather than guessing.
 */
async function fetchQlarityGrantItem({ orgId, itemId }) {
  const authBaseUrl = process.env.AUTH_SERVICE_URL
    || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
  const serviceKey = process.env.INTERNAL_SERVICE_KEY;
  if (!serviceKey) throw new Error('INTERNAL_SERVICE_KEY not configured');
  const res = await fetch(`${authBaseUrl}/api/internal/orgs/${encodeURIComponent(orgId)}/inbox/items/${encodeURIComponent(itemId)}`, {
    headers: { 'x-service-key': serviceKey },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`inbox lookup returned ${res.status}`);
  const data = await res.json().catch(() => null);
  return (data && data.item) || null;
}

const APPROVE_ACTIONS = new Set(['approve', 'approved', 'grant', 'granted']);
const NON_HUMAN_PROOFS = new Set(['service', 'agent_driven_test', 'human_unproven']);

/**
 * BROWSERQ P1-4: the decide route must not trust a body org. Any internal
 * service caller could previously add any origin to any org by naming it in
 * action_params.org_id. An APPROVE is now bound to the real stored inbox
 * item: it must exist in that org, be a Qlarity grant approval, be resolved
 * with an approve-shaped recorded decision (auth's /respond resolves the item
 * before dispatching the callback), and carry the same origin. The org and
 * origin written come from the stored item, never the body. A deny changes no
 * state, so it is passed straight to the core.
 */
async function decideVerifiedQlarityGrant({ body, addOrigin, audit, fetchItem = fetchQlarityGrantItem }) {
  const { inbox_item_id, action, approver, action_params } = body || {};
  // Shape validation and deny stay in the core, unchanged.
  if (action !== 'approve' || !action_params || !action_params.origin) {
    return decideQlarityGrant({ body, addOrigin, audit });
  }

  const claimedOrg = action_params.org_id || null;
  const refuse = (why) => {
    audit({
      type: 'event', to: 'system.qlarity', from: 'system.collector',
      corr: `QLARITY_GRANT_${Date.now()}`, org_id: claimedOrg,
      intent: 'qlarity.allowlist.grant.refused',
      payload: { origin: action_params.origin, inbox_item_id: inbox_item_id || null, approver, reason: why, claimed_org_id: claimedOrg },
    });
    return { status: 403, body: { error: 'grant_not_verified', detail: why } };
  };

  if (!inbox_item_id) return refuse('inbox_item_id is required');
  if (!claimedOrg) return refuse('action_params.org_id is required');

  let item;
  try {
    item = await fetchItem({ orgId: claimedOrg, itemId: inbox_item_id });
  } catch (err) {
    return refuse(`could not verify the approval: ${err && err.message}`);
  }
  if (!item) return refuse('inbox item not found in that org');
  if (item.org_id !== claimedOrg) return refuse('inbox item belongs to a different org');
  if (item.kind !== 'approval') return refuse('inbox item is not an approval');
  const payload = (item.payload && typeof item.payload === 'object') ? item.payload : {};
  if (payload.source !== 'qlarity' || payload.action !== GRANT_ACTION) return refuse('inbox item is not a Qlarity grant');
  if (item.status !== 'resolved') return refuse(`inbox item is not decided (status=${item.status})`);
  const recorded = item.response && typeof item.response.action === 'string' ? item.response.action.trim().toLowerCase() : '';
  if (!APPROVE_ACTIONS.has(recorded)) return refuse(`recorded decision is '${recorded || 'missing'}', not an approval`);
  // WHO decided (VULCAN review of 510b05c86): a holder of the internal key can
  // file a grant card and resolve it itself through the internal resolve
  // route. Only a PERSON's decision grants: resolved_by must be a human users
  // row, and a decision recorded as service, agent-driven test or unproven
  // human is refused whatever else it says.
  const proof = item.response && typeof item.response.decision_proof === 'string' ? item.response.decision_proof : null;
  if (proof && NON_HUMAN_PROOFS.has(proof)) return refuse(`decision was recorded as '${proof}', not a proven human decision`);
  if (!item.resolved_by || item.resolved_by_is_human !== true) return refuse('the decision was not made by a human user');
  const stored = (payload.action_params && typeof payload.action_params === 'object') ? payload.action_params : {};
  const storedNorm = normaliseOrigin(stored.origin);
  const bodyNorm = normaliseOrigin(action_params.origin);
  if (!storedNorm.ok || !bodyNorm.ok || storedNorm.origin !== bodyNorm.origin) return refuse('origin does not match the approved card');
  if (stored.org_id && stored.org_id !== item.org_id) return refuse('card org does not match the item org');

  return decideQlarityGrant({
    body: { ...body, action_params: { origin: storedNorm.origin, org_id: item.org_id } },
    addOrigin,
    audit,
  });
}

module.exports = {
  requestQlarityOriginGrant,
  decideQlarityGrant,
  decideVerifiedQlarityGrant,
  fetchQlarityGrantItem,
  CALLBACK_URL,
  GRANT_ACTION,
};
