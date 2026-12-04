'use strict';
/**
 * VULCAN FND_01M7GY8GWQ1XHADMRDK2TGKR68: POST /api/internal/quoxplan/approvals/decide PATCHed any stream named in the
 * card's action_params to COMPLETE with confirm_owner, with no check that the card belongs to QuoxPlan's owner org.
 * An org admin (who may file a callback card) plus a member approval could complete another tenant's stream.
 * QuoxPlan has one owning org (instance quoxplan.owner_org_id). An approve acts only when the card's org (auth forces
 * action_params.org_id to the card's org, session/vulcan-quoxplan-callback) is that owner org; an owner org that
 * cannot be resolved, or is not set, refuses (fail closed). A deny never changes a stream and is not gated.
 * -> null (may act) | { status, error }
 */
async function quoxplanDecideRefusal({ action, orgId }, { resolveOwnerOrgId } = {}) {
  if (action !== 'approve') return null;
  if (!orgId) return { status: 403, error: 'The card has no organisation, so no stream was changed' };
  let owner;
  try { owner = await resolveOwnerOrgId(); } catch { owner = undefined; }
  if (owner === undefined) return { status: 503, error: "QuoxPlan's owner organisation could not be confirmed, so no stream was changed" };
  if (!owner) return { status: 403, error: "QuoxPlan's owner organisation is not configured, so no stream was changed" };
  if (String(owner) !== String(orgId)) return { status: 403, error: "This approval card is not from QuoxPlan's owner organisation, so no stream was changed" };
  return null;
}

/**
 * quox#1888: headers for the collector's own calls to the QuoxPlan server. Its /api/v1 serviceKeyGate answers 401 when
 * QUOXPLAN_SERVICE_KEY is armed and no key is presented (the proxy already sends INTERNAL_SERVICE_KEY the same way).
 */
function quoxplanServiceHeaders(env = process.env) {
  const headers = { 'Content-Type': 'application/json' };
  if (env && env.INTERNAL_SERVICE_KEY) headers['X-Service-Key'] = env.INTERNAL_SERVICE_KEY;
  return headers;
}

module.exports = { quoxplanDecideRefusal, quoxplanServiceHeaders };
