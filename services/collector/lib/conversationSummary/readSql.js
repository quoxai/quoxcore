'use strict';
/**
 * COLLECTOR-RES Phase 3 slice 2: the read model's SQL (design section 4). Every statement binds org_id FIRST and
 * reads only that org's rows; parameter order is documented per statement. Families are validated against
 * sql.js FAMILIES (never interpolated from input).
 */
const { FAMILIES, SUMMARY_TABLE, INTENT_COUNTS_TABLE } = require('./sql.js');

function familyWhere(family, includeNoise) {
  const f = FAMILIES.includes(family) ? family : 'chats';
  // Only Chats has the count > 1 noise rule (getConversationsChats); its "all" variant drops it.
  const noise = f === 'chats' && !includeNoise ? ' AND count > 1' : '';
  return `org_id = ? AND family = '${f}'${noise}`;
}

// -> { list: bind (orgId, limit, offset), count: bind (orgId) }, same columns as getConversations<Family>.
function conversationSql(family, includeNoise) {
  const where = familyWhere(family, includeNoise);
  return {
    list: `SELECT corr, first_ts, last_ts, count FROM ${SUMMARY_TABLE} WHERE ${where} ORDER BY last_ts DESC, corr LIMIT ? OFFSET ?`,
    count: `SELECT COUNT(*) AS total FROM ${SUMMARY_TABLE} WHERE ${where}`,
  };
}

// The legacy list (GET /aee/conversations). bind (orgId, limit, offset).
const listSql = `SELECT corr, first_ts, last_ts, count FROM ${SUMMARY_TABLE}
  WHERE org_id = ? AND legacy_hidden = 0 AND (count > 1 OR family = 'objectives')
  ORDER BY last_ts DESC, corr LIMIT ? OFFSET ?`;

// Per corr. bind (orgId, corr).
const intentCountsSql = `SELECT intent, type, n FROM ${INTENT_COUNTS_TABLE} WHERE org_id = ? AND corr = ?`;

// Preview: the first 20 envelopes visible to the org (own, NULL and '' org rows: envelopeRowVisibleToOrg), each
// branch a seek on idx_envelopes_org_corr_ts. Other orgs' rows never appear. bind (orgId, corr, corr, corr).
const previewSql = `SELECT * FROM (
    SELECT * FROM (SELECT * FROM envelopes WHERE org_id = ? AND corr = ? ORDER BY ts LIMIT 20)
    UNION ALL SELECT * FROM (SELECT * FROM envelopes WHERE org_id IS NULL AND corr = ? ORDER BY ts LIMIT 20)
    UNION ALL SELECT * FROM (SELECT * FROM envelopes WHERE org_id = '' AND corr = ? ORDER BY ts LIMIT 20)
  ) ORDER BY ts LIMIT 20`;

// Dashboard conv + success over the window ending now. Exact: a corr has an envelope at or after since iff
// last_ts >= since, and an in-window error iff last_error_ts >= since. The family IN list is every family (so it
// filters nothing) and with INDEXED BY the range seeks idx_cs_org_family_last (O(corrs active in the window), the planner
// otherwise picks the primary key, O(org corrs)). bind (since, orgId, since).
const dashboardConvSql = `SELECT COUNT(*) AS conversations,
    SUM(CASE WHEN last_error_ts IS NULL OR last_error_ts < ? THEN 1 ELSE 0 END) AS success_conversations
  FROM ${SUMMARY_TABLE} INDEXED BY idx_cs_org_family_last WHERE org_id = ? AND family IN (${FAMILIES.map((f) => `'${f}'`).join(', ')})
    AND last_ts >= ? AND dash_excluded = 0`;

// GET /aee/stats: the statsOrgScoped numbers from one row per corr instead of every envelope of the org. A summary
// row's count is every strict-org row of its corr, corr is never NULL (statsOrgScoped's NOT LIKE drops NULL corrs
// too), and dash_excluded marks the FLEET_/AUDIT_ corrs statsOrgScoped leaves out. A seek on the primary key
// (org_id, corr). bind (orgId).
const statsSql = `SELECT COALESCE(SUM(count), 0) AS total, COUNT(*) AS conversations, MIN(first_ts) AS oldest, MAX(last_ts) AS newest
  FROM ${SUMMARY_TABLE} WHERE org_id = ? AND dash_excluded = 0`;

module.exports = { conversationSql, listSql, intentCountsSql, previewSql, dashboardConvSql, statsSql };
