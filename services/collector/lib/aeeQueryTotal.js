'use strict';
/**
 * TRUST-PROOF-RECOVER (proof case receipts/aee-query-before, evidence ev_mxws0fcw_09d338):
 * GET /aee/query?before=...&limit=3 503'd. EXPLAIN on the live store: the rows probe is
 * `SEARCH envelopes USING INDEX idx_envelopes_org_ts (org_id=? AND ts<?)` bounded by LIMIT, while
 * the `total` COUNT is `SEARCH envelopes USING COVERING INDEX idx_envelopes_org_ts (org_id=? AND
 * ts<?)` over the org's whole history below `before`. Both plans are the right index; the COUNT is
 * simply unbounded, and its timeout used to fail a request whose rows had already come back.
 * A timed-out COUNT now yields total null + total_unavailable; other errors still propagate.
 */
const TIMEOUT_RE = /probe timeout|probe worker restarted/;

async function resolveAeeTotal(runCount, { log = console.warn } = {}) {
  try {
    return { total: await runCount() };
  } catch (err) {
    if (!TIMEOUT_RE.test(err && err.message)) throw err;
    log('[AEE] /aee/query total not computed (count timed out); returning rows with total null:', err.message);
    return { total: null, total_unavailable: 'count timed out' };
  }
}

module.exports = { resolveAeeTotal };
