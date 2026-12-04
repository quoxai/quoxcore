/**
 * WAZ-2 SECURITY: the instance owner's org, and the one-time Wazuh env -> vault import.
 *
 * Internal router only (mount at /api/internal/instance-owner), service-key auth.
 *
 *   GET  /org           -> { org_id } | { org_id: null, reason }
 *   POST /wazuh-import  -> { imported, org_id?, credential_id?, reason? }
 *
 * The owner org is deterministic: the longest-standing ACTIVE superadmin in
 * instance_admins is the instance owner; their owned, live, non-instance-scope
 * orgs are the candidates. EXACTLY ONE candidate is the owner org; zero or more
 * than one is 'ambiguous_owner_org' and callers must treat nobody as the owner.
 *
 * wazuh-import also takes an optional { org_id, actor_user_id }: the EXPLICIT human path that resolves
 * an ambiguous owner org. The actor must be an active superadmin AND an active owner/admin member of
 * that live, non-instance org; otherwise 403 not_instance_superadmin | not_org_admin.
 *
 * wazuh-import creates the owner org's `wazuh` vault credential from the
 * collector's env values, only when that org has none. It never echoes the
 * values back and never logs them.
 */
import { Router } from 'express';
import { safeCompare } from '../utils/crypto.js';
import { getDb } from '../db/index.js';
import { INSTANCE_ORG_ID } from '../lib/instanceScope.js';
import { createCredential } from '../db/integrations.js';

function requireInternalAuth(req, res, next) {
    const expectedKey = process.env.INTERNAL_SERVICE_KEY;
    if (!expectedKey) {
        console.error('[SECURITY] INTERNAL_SERVICE_KEY not configured, denying request');
        return res.status(401).json({ error: 'Service key not configured' });
    }
    const serviceKey = req.headers['x-service-key'];
    if (serviceKey && safeCompare(serviceKey, expectedKey)) return next();
    return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

/**
 * @param {import('better-sqlite3').Database} db
 * @returns {{ orgId: string, ownerUserId: string } | { orgId: null, reason: string }}
 */
export function resolveInstanceOwnerOrg(db) {
    const owner = db.prepare(`
        SELECT ia.user_id AS id
        FROM instance_admins ia
        JOIN users u ON u.id = ia.user_id
        WHERE ia.revoked_at IS NULL AND ia.role = 'superadmin' AND u.deleted_at IS NULL
        ORDER BY ia.granted_at ASC, ia.id ASC
        LIMIT 1
    `).get();
    if (!owner) return { orgId: null, reason: 'no_instance_owner' };
    const orgs = db.prepare(`
        SELECT id FROM orgs
        WHERE owner_user_id = ? AND deleted_at IS NULL AND id != ?
    `).all(owner.id, INSTANCE_ORG_ID);
    if (orgs.length !== 1) return { orgId: null, reason: 'ambiguous_owner_org' };
    return { orgId: orgs[0].id, ownerUserId: owner.id };
}

const str = (v, max = 2048) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

export const internalRouter = Router();
internalRouter.use(requireInternalAuth);

internalRouter.get('/org', (req, res) => {
    const r = resolveInstanceOwnerOrg(req.db || getDb());
    return res.status(200).json(r.orgId ? { org_id: r.orgId } : { org_id: null, reason: r.reason });
});

internalRouter.post('/wazuh-import', (req, res) => {
    const b = req.body || {};
    const base_url = str(b.base_url);
    const password = str(b.password, 1024);
    if (!base_url || !password) return res.status(400).json({ error: 'base_url_and_password_required' });
    const db = req.db || getDb();
    let target;
    if (b.org_id !== undefined && b.org_id !== null) {
        const orgId = str(b.org_id, 128);
        const actor = str(b.actor_user_id, 128);
        const isSuper = actor && db.prepare(`
            SELECT 1 FROM instance_admins ia JOIN users u ON u.id = ia.user_id
            WHERE ia.user_id = ? AND ia.revoked_at IS NULL AND ia.role = 'superadmin' AND u.deleted_at IS NULL LIMIT 1
        `).get(actor);
        if (!isSuper) return res.status(403).json({ imported: false, reason: 'not_instance_superadmin' });
        const isOrgAdmin = orgId && orgId !== INSTANCE_ORG_ID && db.prepare(`
            SELECT 1 FROM org_memberships om JOIN orgs o ON o.id = om.org_id
            WHERE om.org_id = ? AND om.user_id = ? AND om.status = 'active' AND om.role IN ('owner', 'admin')
              AND o.deleted_at IS NULL LIMIT 1
        `).get(orgId, actor);
        if (!isOrgAdmin) return res.status(403).json({ imported: false, reason: 'not_org_admin' });
        target = { orgId, ownerUserId: actor };
    } else {
        target = resolveInstanceOwnerOrg(db);
        if (!target.orgId) return res.status(409).json({ imported: false, reason: target.reason });
    }
    const r = target;

    const existing = db.prepare(
        `SELECT 1 FROM integration_credentials WHERE org_id = ? AND integration_type = 'wazuh' LIMIT 1`
    ).get(r.orgId);
    if (existing) return res.status(200).json({ imported: false, org_id: r.orgId, reason: 'already_present' });

    const credentials = { base_url, username: str(b.username, 256) || 'wazuh-wui', password };
    for (const k of ['indexer_username', 'indexer_password', 'indexer_url']) {
        const v = str(b[k], k === 'indexer_password' ? 1024 : 2048);
        if (v) credentials[k] = v;
    }
    if (['auto', 'direct', 'host'].includes(b.indexer_transport)) credentials.indexer_transport = b.indexer_transport;

    const created = createCredential({
        org_id: r.orgId,
        integration_type: 'wazuh',
        label: 'Wazuh (imported from instance environment)',
        credentials,
        auth_type: 'basic',
        description: 'One-time import of the collector WAZUH_* environment variables (WAZ-2).',
        is_default: true,
        created_by: r.ownerUserId,
        credential_kind: 'service_api',
    });
    return res.status(201).json({ imported: true, org_id: r.orgId, credential_id: created.id });
});
