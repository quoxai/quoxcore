/**
 * SECURITY containment (2026-10-26, reversible): which orgs may run QLoop loops IN-SERVER (core-local, inside the
 * collector container). Stored server-side in instance_config 'qloop.core_local_orgs' (JSON array of org ids), never
 * env-only. Nothing stored = the default list (instance owner org + demo test org). Once an admin edits it, the stored
 * list is authoritative, so removing a default org really removes it.
 * Remove this gate when a QuoxSecurity engagement has measured and closed the container exposure.
 */
export const CORE_LOCAL_ORGS_KEY = 'qloop.core_local_orgs';
export const DEFAULT_CORE_LOCAL_ORGS = Object.freeze([
    '01KKNKH398KKEWB36JXRYR70QH', // QUOX DEVELOPMENT (instance owner)
    '01M50FWN7T8XG9K9P9JN0TA5WF'  // Demo User's Workspace (demo test org)
]);
const ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const isValidOrgId = (v) => typeof v === 'string' && ORG_ID_RE.test(v);

export function readCoreLocalOrgs(db) {
    const row = db.prepare('SELECT value FROM instance_config WHERE key = ?').get(CORE_LOCAL_ORGS_KEY);
    if (!row) return [...DEFAULT_CORE_LOCAL_ORGS];
    try {
        const v = JSON.parse(row.value);
        if (Array.isArray(v)) return v.filter(isValidOrgId);
    } catch { /* fall through */ }
    return []; // unreadable stored value: fail closed (nobody), never fall back to open
}

function write(db, orgs, userId) {
    db.prepare(`
        INSERT INTO instance_config (key, value, value_type, description, updated_at, updated_by)
        VALUES (?, ?, 'json', 'Orgs allowed to run QLoop loops in-server (core-local) pending security review', datetime('now'), ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by
    `).run(CORE_LOCAL_ORGS_KEY, JSON.stringify(orgs), userId || null);
    return orgs;
}

export function addCoreLocalOrg(db, orgId, userId) {
    const cur = readCoreLocalOrgs(db);
    return write(db, cur.includes(orgId) ? cur : [...cur, orgId], userId);
}

export function removeCoreLocalOrg(db, orgId, userId) {
    return write(db, readCoreLocalOrgs(db).filter(o => o !== orgId), userId);
}
