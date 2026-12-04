/**
 * VULCAN #447 slice 2 (FND_01M72ZJTRVBP4JT5FRVKR8TYAV): the compatibility window for UNPROVEN human
 * decision claims at the internal inbox resolve. instance_config 'approval_decisions.human_proof_enforced_since'
 * (migrations/135) holds the instant enforcement begins: before it an unproven claim is recorded as
 * human_unproven; from it the claim is refused (403 human_decision_unproven). Visible and movable only
 * EARLIER through GET/POST /api/orgs/:orgId/approvals/human-proof(/enforce-now); no env switch.
 */
export const HUMAN_PROOF_ENFORCED_SINCE_KEY = 'approval_decisions.human_proof_enforced_since';

/** Enforcement start in ms. Missing or unreadable: enforced (fail closed). */
export function humanProofEnforcedSinceMs(db) {
    try {
        const row = db.prepare('SELECT value FROM instance_config WHERE key = ?').get(HUMAN_PROOF_ENFORCED_SINCE_KEY);
        const ms = row ? Date.parse(row.value) : NaN;
        return Number.isFinite(ms) ? ms : -Infinity;
    } catch {
        return -Infinity;
    }
}

export function humanProofEnforced(db, now = Date.now()) {
    return now >= humanProofEnforcedSinceMs(db);
}

export function humanProofStatus(db, now = Date.now()) {
    const since = humanProofEnforcedSinceMs(db);
    return {
        enforced: now >= since,
        enforced_since: Number.isFinite(since) ? new Date(since).toISOString() : null,
        key: HUMAN_PROOF_ENFORCED_SINCE_KEY,
    };
}

/** Bring enforcement forward to now. Never moves it later. -> the new status. */
export function enforceHumanProofNow(db, userId, now = Date.now()) {
    if (!humanProofEnforced(db, now)) {
        const iso = new Date(now).toISOString();
        db.prepare(`
            INSERT INTO instance_config (key, value, value_type, updated_at, updated_by) VALUES (?, ?, 'string', datetime('now'), ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
        `).run(HUMAN_PROOF_ENFORCED_SINCE_KEY, iso, userId || null);
    }
    return humanProofStatus(db, now);
}
