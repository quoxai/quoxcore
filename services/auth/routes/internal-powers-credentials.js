/**
 * FND_01M6V4BNCQ6YYP3Z8Z0Q3Z0TM4 (quox#1610) — hosted-MCP env vars for powers-host.
 *
 * GET /api/internal/powers/credential-env?org_id=<org>&tool_def_id=<toolDefId>
 *   -> 200 [{ key, value }]          (decrypted env vars, ordered by key)
 *   -> 403 forbidden | lease_required
 *   -> 400 invalid_request
 *   -> 500 credential_decrypt_failed
 *
 * powers-host used to hold MASTER_ENCRYPTION_KEY and decrypt these rows itself.
 * Decryption now happens here, in the one service that owns the key:
 *   - service-key gated (authorizeInternalServiceRequest), never a public surface
 *   - org scope comes from the query; only rows whose org_id matches are listed,
 *     so another org's tool_def_id yields [] and never its values
 *   - lease gate per credential, same contract as
 *     /api/setup/internal/credential-decrypt (evaluateLeaseGate +
 *     writeLeaseAccessAudit); powers-host spawns carry no agent identity
 *   - getAllPowersCredentials decrypts, touches last_used_at and writes the
 *     adapter's secret.access row; writeCredentialReleaseAudit adds the
 *     WARD-witnessed release row (caller_service 'powers-host')
 *   - response carries key + value only, no ids, labels or ciphertext
 */

import { Router } from 'express';
import { getDb } from '../db/index.js';
import { authorizeInternalServiceRequest, sendInternalAuthDenied } from '../utils/internalServiceAuth.js';
import { requireScopedServiceKey, deferToRouteGate, hasScopedServiceKey } from '../utils/scopedServiceKey.js';
import { evaluateLeaseGate } from '../lib/leaseGate.js';
import { writeCredentialReleaseAudit, writeLeaseAccessAudit } from '../lib/credentialReleaseAudit.js';
import { listPowersCredentials, getAllPowersCredentials } from '../lib/powersCredentialAdapter.js';

const router = Router();

const CALLER = 'powers-host';
const VIA = 'powers-credential-env';

function keyFromLabel(label) {
    return String(label).split(':').slice(2).join(':');
}

// VULCAN #447 slice 1: CREDENTIAL_SERVICE_KEY once set (plain key then
// refused); unset, the inline authorizeInternalServiceRequest() gate runs as before.
const requireCredentialKey = requireScopedServiceKey('credential', deferToRouteGate);

router.get('/powers/credential-env', requireCredentialKey, (req, res) => {
    const auth = hasScopedServiceKey(req, 'credential')
        ? { authorized: true, reason: 'scoped_service_key' }
        : authorizeInternalServiceRequest(req);
    if (!auth.authorized) {
        return sendInternalAuthDenied(res, auth);
    }

    const orgId = typeof req.query.org_id === 'string' ? req.query.org_id : '';
    const toolDefId = typeof req.query.tool_def_id === 'string' ? req.query.tool_def_id : '';
    if (!orgId || !toolDefId) {
        return res.status(400).json({ error: 'invalid_request', message: 'org_id and tool_def_id are required' });
    }

    try {
        const db = getDb();
        // Org-scoped listing (WHERE org_id = ?): the gate only ever sees this org's rows.
        const rows = listPowersCredentials(db, orgId, toolDefId).filter((r) => r.org_id === orgId);

        // Gate every credential BEFORE anything is decrypted.
        for (const row of rows) {
            const gate = evaluateLeaseGate({ orgId, agentId: null, credentialId: row.id });
            if (!gate.allow) {
                writeLeaseAccessAudit({
                    orgId, credentialId: row.id, integrationType: 'custom', label: row.label,
                    agentId: null, outcome: 'lease_denied', reason: gate.reason,
                    callerService: CALLER, via: VIA,
                });
                return res.status(403).json({
                    error: 'lease_required',
                    message: 'An active lease is required to access this credential',
                    reason: gate.reason,
                });
            }
            if (gate.advisory) {
                writeLeaseAccessAudit({
                    orgId, credentialId: row.id, integrationType: 'custom', label: row.label,
                    agentId: null, outcome: 'lease_missing', reason: gate.reason,
                    callerService: CALLER, via: VIA,
                });
            }
        }

        if (rows.length === 0) return res.json([]);

        let pairs;
        try {
            pairs = getAllPowersCredentials(db, orgId, toolDefId);
        } catch (err) {
            // The adapter's message names only the credential id, never a value.
            console.error(`[powers-credential-env] ${err.message}`);
            return res.status(500).json({ error: 'credential_decrypt_failed' });
        }

        // Release only keys that passed the gate above (a row written between
        // the listing and the decrypt is not released).
        const gatedKeys = new Set(rows.map((r) => keyFromLabel(r.label)));
        const released = pairs.filter((p) => gatedKeys.has(p.key)).map(({ key, value }) => ({ key, value }));

        for (const row of rows) {
            writeCredentialReleaseAudit({
                orgId, credentialId: row.id, integrationType: 'custom', label: row.label,
                authType: row.auth_type, callerService: CALLER, via: VIA,
            });
        }

        return res.json(released);
    } catch (err) {
        console.error('[powers-credential-env] error:', err.message);
        return res.status(500).json({ error: 'internal_error' });
    }
});

export default router;
