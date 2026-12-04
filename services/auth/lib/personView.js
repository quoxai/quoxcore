/**
 * AQ-9H LADON-P3: who a service-key "one person's view" read may act as.
 *
 * The collector's scheduled office brief has no user session, so it reads a person's open
 * approvals and actions over the internal router naming that person. Those reads must refuse
 * exactly where the person's own user route (requireAuth + requireOrgMembership) would refuse:
 *   - the org exists and is not deleted;
 *   - the user exists and their account is active (requireAuth: user_inactive);
 *   - the membership is active and not expired (AUD-WS-1 time-bounded access).
 * Anything else is null, which callers answer with 403 not_org_member: one shape for every
 * refusal, so the route is not an oracle for which orgs or users exist.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} orgId
 * @param {string} userId
 * @returns {{ role: string, isOrgAdmin: boolean } | null}
 */
export function resolvePersonView(db, orgId, userId) {
  if (typeof orgId !== 'string' || !orgId || typeof userId !== 'string' || !userId) return null;
  const row = db.prepare(`
    SELECT om.role, om.status, om.expires_at, u.status AS user_status
    FROM org_memberships om
    JOIN orgs o ON o.id = om.org_id
    JOIN users u ON u.id = om.user_id
    WHERE om.org_id = ? AND om.user_id = ? AND o.deleted_at IS NULL
  `).get(orgId, userId);
  if (!row || row.status !== 'active' || row.user_status !== 'active') return null;
  if (row.expires_at) {
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isNaN(expiresMs) && expiresMs <= Date.now()) return null;
  }
  return { role: row.role, isOrgAdmin: row.role === 'owner' || row.role === 'admin' };
}

export const NOT_ORG_MEMBER = Object.freeze({
  error: 'not_org_member',
  message: 'That user is not an active member of this organization',
});
