/**
 * AS-ORGDEL: the effects of deleting an org, shared by the owner path (DELETE /orgs/:orgId) and the
 * instance-admin path (DELETE /admin/orgs/:orgId) so the two cannot drift. Callers own every guard
 * (who may delete, step-up, reason, KEEP list); this module only does the deletion.
 *
 * Effects, in order: soft delete (deleted_at + updated_at), free every licence slot the org held
 * (non-fatal), org.delete audit row, Matrix org-room deprovision (non-fatal, async).
 */
import { getDb } from '../db/index.js';
import { logOrgEvent, AuditActions } from '../utils/audit.js';
import { releaseAllOrgSlots, clearEntitlementsCache } from './entitlements.js';
import { deprovisionRoomForNode, isMatrixRoomsEnabled } from './matrixProvisioner.js';
import { readInstanceConfigValue } from './instanceConfigOverrides.js';

/** instance_config key: JSON array of org ids the instance-admin delete refuses (409 org_protected). */
export const ORG_DELETE_KEEP_KEY = 'org_delete_keep_ids';

/** The KEEP list. Missing, unreadable or non-array = empty list; non-string entries are dropped. */
export function readOrgDeleteKeepIds() {
    // Fails CLOSED (VULCAN 2026-11-16): unset or empty = [] (nothing protected); a value that is present but not a
    // JSON array of non-empty strings returns null, and the admin delete route refuses every delete until it is fixed.
    const raw = readInstanceConfigValue(ORG_DELETE_KEEP_KEY);
    if (raw === undefined || raw === null || raw === '') return [];
    try {
        const v = JSON.parse(raw);
        if (!Array.isArray(v) || !v.every((id) => typeof id === 'string' && id)) return null;
        return v;
    } catch {
        return null;
    }
}

/**
 * Soft-delete an org and run the shared side effects.
 * @param {object} db better-sqlite3 handle (defaults to getDb())
 * @param {{ orgId: string, actorId: string, req: object, meta?: object }} opts
 *   meta is merged into the org.delete audit metadata (the owner path passes { name }).
 * @returns {Promise<{ deleted: boolean, slotsReleased: number }>} deleted=false when the org was already gone.
 */
export async function softDeleteOrg(db, { orgId, actorId, req, meta = {} }) {
    const d = db || getDb();
    const changed = d.prepare(`
        UPDATE orgs SET deleted_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ? AND deleted_at IS NULL
    `).run(orgId);
    if (changed.changes !== 1) return { deleted: false, slotsReleased: 0 };

    // Free every licence slot the org held (licensing.orgs.* bands are otherwise append-only and a dead
    // org's seats block real orgs forever, 2026-09-18 audit). Non-fatal: deletion must not fail on
    // licensing bookkeeping.
    let slotsReleased = 0;
    try {
        const { released } = releaseAllOrgSlots(d, orgId);
        slotsReleased = released || 0;
        if (slotsReleased > 0) clearEntitlementsCache();
    } catch (slotErr) {
        console.warn('[Orgs] releaseAllOrgSlots on delete failed (non-fatal):', slotErr.message);
    }

    logOrgEvent(AuditActions.ORG_DELETE, { type: 'user', id: actorId }, orgId, req, meta);

    // M-ROOMS teardown: retire the org's Matrix room ledger row, non-fatal.
    if (await isMatrixRoomsEnabled(orgId)) {
        deprovisionRoomForNode({ orgId, nodeType: 'org', nodeId: orgId, actorId })
            .catch((err) => console.warn('[MatrixRooms] eager org-room deprovision failed (non-fatal):', err.message));
    }

    return { deleted: true, slotsReleased };
}

export default { softDeleteOrg, readOrgDeleteKeepIds, ORG_DELETE_KEEP_KEY };
