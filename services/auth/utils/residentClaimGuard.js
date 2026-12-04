/**
 * AS-0 (VULCAN review, QuoxSecurity ENG_01M76QMVH836ZD0WKNCAM0BVBX).
 *
 * switch-org and refresh re-mint an access token and carry resident_host over
 * from the PRIOR token (agentClaims + pickAgentClaims). Without a registry
 * recheck a REVOKED resident (POST /api/auth/resident/revoke) could keep
 * renewing its identity, and a resident_host claim could ride into another
 * org. Every mint that would carry resident_host must first find an ACTIVE
 * resident_identities row for exactly (user, target org, host).
 *
 * Returns null when the mint may proceed, or {status, error, message} to send.
 * Fails CLOSED: a missing org, an unknown row or a DB error all refuse.
 */
export function residentClaimRefusal(db, { user, prior, orgId }) {
    const host = prior && (prior.resident_host || prior.residentHost);
    if (typeof host !== 'string' || !host) return null;
    const refuse = (message) => ({ status: 401, error: 'resident_identity_inactive', message });
    if (!user || !user.id) return refuse('No user for this resident token.');
    if (!orgId) return refuse('A resident token needs an org.');
    let row;
    try {
        row = db.prepare(
            'SELECT status FROM resident_identities WHERE user_id = ? AND org_id = ? AND host_id = ?'
        ).get(user.id, orgId, host);
    } catch {
        return refuse('Could not check the resident identity, so no token was issued.');
    }
    if (!row || row.status !== 'active') {
        return refuse(`The resident identity for host ${host} is not active in this org. Re-register the resident.`);
    }
    return null;
}
