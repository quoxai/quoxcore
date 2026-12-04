'use strict';

const { MAX_FULL_CONVERSATION_ENVELOPES } = require('./aeeConversationBounds.js');

/**
 * VULCAN: org-scoped trace assembly inputs for GET /traces/:identifier,
 * POST /traces/:identifier/simulate and POST /traces/compare.
 *
 * The routes used to fetch every envelope on a corr, check that at least one
 * row carried the caller's org, then assemble from ALL rows. Corr ids can be
 * caller-supplied or collide, so another org's envelopes (and its VOLT run,
 * joined by corr alone) leaked into the caller's trace.
 *
 * Now: only envelopes whose org_id equals the caller's org are used (NULL-org
 * legacy rows are excluded too), the VOLT run is joined only when it carries
 * the caller's org, and no org or no own envelopes returns null (404 at the
 * route). getByCorr itself stays unscoped for internal/global consumers.
 *
 * VULCAN (2026-11-15): when the deps supply countForOrg(corr, orgId) (a cheap
 * COUNT with the same strict org predicate), it runs first: 0 -> null without
 * reading rows, over MAX_FULL_CONVERSATION_ENVELOPES -> { tooLarge, count, max }
 * (413 at the route) without reading rows. getByCorr is called as
 * getByCorr(corr, orgId) so the server can push the org filter into SQL.
 */
function loadOrgScopedTrace(corr, orgId, { getByCorr, getRunByCorr, decrypt, countForOrg }) {
  if (!orgId) return null;
  if (typeof countForOrg === 'function') {
    const n = countForOrg(corr, orgId);
    if (!n) return null;
    if (n > MAX_FULL_CONVERSATION_ENVELOPES) {
      return { tooLarge: true, count: n, max: MAX_FULL_CONVERSATION_ENVELOPES };
    }
  }
  const rows = getByCorr(corr, orgId).filter((r) => r.org_id === orgId);
  const envelopes = rows.map((r) => decrypt(r)).filter(Boolean);
  if (envelopes.length === 0) return null;
  let voltRun = getRunByCorr ? getRunByCorr(corr) || null : null;
  if (voltRun && voltRun.org_id !== orgId) voltRun = null;
  return { envelopes, voltRun };
}

module.exports = { loadOrgScopedTrace };
