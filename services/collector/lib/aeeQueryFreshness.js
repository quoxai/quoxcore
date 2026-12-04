'use strict';
/**
 * quox#1546: how GET /aee/query reads rows.
 *  - 'none'   no resolvable org: honest empty result.
 *  - 'cached' probe-shaped reads (limit <= 5) from the per-filter probe cache, so the status bar's
 *             ?intent=aocl.&limit=1 pollers do not full-scan envelopes every 10 s.
 *  - 'direct' everything else, and a trusted service caller (an agent tool such as auditus's
 *             aee_query_envelopes) that asks fresh=1: "the 3 most recent envelopes" must be the
 *             most recent now, not the set cached at the last poll. JWT callers cannot bypass.
 */
function aeeQueryReadMode({ orgId, limit, isService = false, fresh } = {}) {
  if (!orgId) return 'none';
  const wantsFresh = isService === true && (fresh === '1' || fresh === 'true' || fresh === true);
  if (wantsFresh) return 'direct';
  return Number(limit) <= 5 ? 'cached' : 'direct';
}

module.exports = { aeeQueryReadMode };
