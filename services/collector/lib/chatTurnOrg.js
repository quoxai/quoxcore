'use strict';
/**
 * VULCAN FND_01M8Q155GBASN23YQBTXZC47KH (2026-12-01): handleCollectorChat sourced the turn's organisation as
 * `jwtOrgId || req.body?.org_id` at ten places after its auth block (worst: a vault credential looked up BY ID in the
 * body-named org), and twice as `req.body?.org_id || jwtOrgId`. The ONLY verified organisation of a chat turn is the
 * one the auth block established (the JWT's org, the plugin ticket's org, or the org a service-key caller named and
 * the block vouched for). A body org_id is never consulted after that block. With no verified org, the steps that
 * reach a credential, a local source or a history write are refused before they run; the model turn itself may
 * still answer org-less where the product allows it (its tool context carries orgId null, as before).
 */
function verifiedTurnOrg(jwtOrgId) {
  const id = typeof jwtOrgId === 'string' ? jwtOrgId.trim() : '';
  if (!id) {
    return {
      ok: false, orgId: null, error: 'no_verified_org',
      message: 'There is no verified organisation on this turn, so the credential, local source and history steps were not run. Sign in with an organisation, or call with a service key that names one.',
    };
  }
  return { ok: true, orgId: id };
}

module.exports = { verifiedTurnOrg };
