/**
 * MCPB-HARDEN-2B — Per-user MCP token issuance, listing, and revocation.
 *
 * Default export: user-facing router (mount at /api/auth/tokens/mcp)
 *   POST   /      — issue a new MCP token
 *   GET    /      — list caller's tokens (no hashes ever returned)
 *   DELETE /:id   — revoke a token owned by the caller
 *
 * Named export `internalRouter`: service-key-auth router (mount at /api/internal/mcp/tokens)
 *   POST /validate — validate a raw qmcp_* token (used by the collector)
 *
 * DB design note: route handlers use `req.db || getDb()` (same pattern as identity.js)
 * so tests can inject an in-memory DB via `req.db` without touching the singleton.
 * The queries object from db/index.js uses a module-level `prepare()` that calls
 * `getDb()` internally, which would NOT pick up `req.db`. Therefore all handlers
 * use raw `db.prepare()` calls directly — cleaner test injection, no indirection.
 */

import { randomBytes, createHash } from 'crypto';
import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { safeCompare } from '../utils/crypto.js';
import { getDb } from '../db/index.js';
import { generateId } from '../utils/crypto.js';
import { notifyMcpTokenRevoked } from '../lib/mcpTokenCacheNotify.js';
import { normalizeAgentId } from '../lib/agentIdentity.js';
import { checkAgentGrantWithCollector } from '../lib/agentGrantCheck.js';
import { logAudit } from '../utils/audit.js';
import { ROLE_RANK } from '../utils/samlGroupMapping.js';

// ============================================================================
// Internal auth middleware (mirrors identity.js:26-35 exactly)
// ============================================================================

function requireInternalAuth(req, res, next) {
    const expectedKey = process.env.INTERNAL_SERVICE_KEY;
    if (!expectedKey) {
        console.error('[SECURITY] INTERNAL_SERVICE_KEY not configured — denying request');
        return res.status(401).json({ error: 'Service key not configured' });
    }
    const serviceKey = req.headers['x-service-key'];
    if (serviceKey && safeCompare(serviceKey, expectedKey)) return next();
    return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

// ============================================================================
// Token generation helpers
// ============================================================================

/**
 * Generate a raw MCP token: `qmcp_` + 32 chars (base64url, sliced to 32).
 * Total length = 5 + 32 = 37 characters.
 */
function generateMcpToken() {
    // randomBytes(24) → base64url is 32 chars (ceil(24*4/3) = 32, no padding in base64url)
    const body = randomBytes(24).toString('base64url');
    return `qmcp_${body}`;
}

function sha256hex(data) {
    return createHash('sha256').update(data).digest('hex');
}

// ============================================================================
// User-facing router
// ============================================================================

const router = Router();
router.use(requireAuth);

/**
 * POST /api/auth/tokens/mcp
 * Issue a new MCP token for the authenticated user.
 */
// MCP-07 expiry (owner decision 3a, 2026-11-09): a user-minted token lives 90 days unless the minter asks for less.
export const MCP_TOKEN_MAX_DAYS = 90;
// MCP-BOUND (owner card 01M9ZKQYRPTJE1CW6C588T7KYN): a token BOUND to an agent always expires; 30 days unless asked.
export const MCP_BOUND_TOKEN_DEFAULT_DAYS = 30;

router.post('/', async (req, res) => {
    const { label, expires_in_days: expiresInDays } = req.body || {};
    const agentRequested = req.body && req.body.agent_id !== undefined && req.body.agent_id !== null;

    // Validate org context.
    // authenticate() sets req.org when payload.org_id is present and the membership
    // is active. req.user.orgId is only set for service-account tokens (not JWT users).
    // JWT users must have req.org populated — if absent, no active org context.
    const orgId = req.org?.id;
    if (!orgId) {
        return res.status(400).json({
            error: 'org_context_required',
            message: 'An active organisation context is required to issue MCP tokens. Switch to an org workspace first.'
        });
    }

    // Validate label
    if (label === undefined || label === null) {
        return res.status(400).json({ error: 'label_required', message: 'label is required' });
    }
    const trimmedLabel = String(label).trim();
    if (trimmedLabel.length === 0) {
        return res.status(400).json({ error: 'label_required', message: 'label must not be empty' });
    }
    if (trimmedLabel.length > 128) {
        return res.status(400).json({ error: 'label_too_long', message: 'label must be 128 characters or fewer' });
    }

    let days = agentRequested ? MCP_BOUND_TOKEN_DEFAULT_DAYS : MCP_TOKEN_MAX_DAYS;
    if (expiresInDays !== undefined && expiresInDays !== null) {
        if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MCP_TOKEN_MAX_DAYS) {
            return res.status(400).json({ error: 'bad_expiry', message: `expires_in_days must be a whole number from 1 to ${MCP_TOKEN_MAX_DAYS}` });
        }
        days = expiresInDays;
    }

    const db = req.db || getDb();

    // MCP-BOUND: bind the token to one agent. The minter must already hold every tool in that agent's grant (asked of
    // the collector, which owns the registry and the role cap); otherwise, or when the check cannot be made, nothing
    // is minted. Each bound mint and each refusal is audited (audit_events + AEE through logAudit).
    let agentId = null;
    if (agentRequested) {
        const raw = req.body.agent_id;
        try {
            if (typeof raw !== 'string' || raw.trim() === '') throw new Error('agent_id must be a non-empty string');
            agentId = normalizeAgentId(raw);
        } catch (err) {
            return res.status(400).json({ error: 'bad_agent_id', message: err.message });
        }
        // VULCAN (MCP-BOUND): the role comes from the membership row, the same source validate uses, never from a
        // request field. null reads as uncapped in the collector's roleMayHold, so an unresolved role fails closed.
        const role = resolveMintRole(db, orgId, req.user.id);
        const refuse = (status, error, message, extra = {}) => {
            logAudit({
                action: 'mcp_token.mint_bound',
                actor: { type: 'user', id: req.user.id },
                orgId,
                target: { type: 'agent', id: agentId },
                status: 'denied',
                request: req,
                metadata: { agent_id: agentId, refused: error, http_status: status, role, ...extra },
            });
            return res.status(status).json({ error, message, ...extra });
        };
        if (!role) {
            return refuse(403, 'org_role_unresolved', `Your role in this organisation could not be confirmed, so no token bound to ${agentId} was minted. Ask an org admin to check your membership.`);
        }
        let verdict;
        try {
            verdict = await (req.agentGrantCheck || checkAgentGrantWithCollector)({ agentId, orgId, userId: req.user.id, role });
        } catch (err) {
            console.warn(`[mcp-tokens] agent grant check failed for ${agentId}: ${err.message}`);
            return refuse(503, 'agent_grant_check_unavailable', `Could not confirm the tools of agent ${agentId} right now, so no token was minted. Try again shortly.`);
        }
        if (!verdict || verdict.known !== true) {
            return refuse(400, 'unknown_agent', `${agentId} is not an agent a token can be bound to (core registry agents only).`);
        }
        const missing = (Array.isArray(verdict.missing) ? verdict.missing : []).map((m) => (m && typeof m === 'object' ? String(m.tool) : String(m)));
        if (missing.length > 0) {
            return refuse(403, 'agent_grant_exceeds_caller', `Agent ${agentId} holds tools you do not (${missing.join(', ')}), so a token bound to it would act beyond your own rights. No token was minted.`, { missing });
        }
    }

    const id = generateId();
    const rawToken = generateMcpToken();
    const token_hash = sha256hex(rawToken);

    db.prepare(`
        INSERT INTO mcp_tokens (id, user_id, org_id, token_hash, label, agent_id, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now', ?))
    `).run(id, req.user.id, orgId, token_hash, trimmedLabel, agentId, `+${days} days`);

    // Fetch created_at from DB so the value is consistent
    const row = db.prepare(`SELECT created_at, expires_at FROM mcp_tokens WHERE id = ?`).get(id);

    if (agentId) {
        logAudit({
            action: 'mcp_token.mint_bound',
            actor: { type: 'user', id: req.user.id },
            orgId,
            target: { type: 'mcp_token', id },
            status: 'success',
            request: req,
            metadata: { token_id: id, agent_id: agentId, label: trimmedLabel, expires_at: row ? row.expires_at : null },
        });
    }

    // Return the raw token exactly once — never stored, never retrievable again
    return res.status(201).json({
        id,
        token: rawToken,
        label: trimmedLabel,
        ...(agentId ? { agent_id: agentId } : {}),
        created_at: row ? row.created_at : null,
        expires_at: row ? row.expires_at : null
    });
});

/**
 * GET /api/auth/tokens/mcp
 * List the authenticated user's MCP tokens (no hashes).
 */
router.get('/', (req, res) => {
    const db = req.db || getDb();
    const tokens = db.prepare(`
        SELECT id, label, agent_id, created_at, last_used_at, revoked_at, expires_at
        FROM mcp_tokens
        WHERE user_id = ?
        ORDER BY created_at DESC
    `).all(req.user.id);

    // Defense-in-depth: assert no hash sneaked through
    for (const t of tokens) {
        if ('token_hash' in t) {
            // This would be a programming error, not a user error
            console.error('[SECURITY BUG] token_hash present in user-facing token list — stripping');
            delete t.token_hash;
        }
    }

    return res.status(200).json({ tokens });
});

/**
 * DELETE /api/auth/tokens/mcp/:id
 * Revoke a token owned by the authenticated user.
 * Returns 404 for not-found and already-revoked (no information leak).
 */
router.delete('/:id', (req, res) => {
    const db = req.db || getDb();
    // Use max(now, created_at + 1s) to satisfy the schema CHECK (revoked_at > created_at).
    // In the common case the two timestamps differ by seconds; only a same-second insert
    // and immediate revoke (e.g. in tests) can hit the boundary.
    const result = db.prepare(`
        UPDATE mcp_tokens
        SET revoked_at = max(datetime('now'), datetime(created_at, '+1 second'))
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL
    `).run(req.params.id, req.user.id);

    if (result.changes === 0) {
        return res.status(404).json({ error: 'not_found_or_already_revoked' });
    }
    // MCP-07: the collector caches a valid token for 60 s; make the revoke take effect now. Fire and forget.
    notifyMcpTokenRevoked(req.params.id).catch(() => {});
    return res.status(204).send();
});

// ============================================================================
// Internal router (service-key auth — for collector)
// ============================================================================

// The org's recorded owner counts as a member even with no membership row (older orgs and fixtures have none).
// An explicit membership row always wins: an owner whose row says left/removed/suspended is not a member.
function isOrgOwner(db, orgId, userId) {
    const org = db.prepare(`SELECT owner_user_id FROM orgs WHERE id = ?`).get(orgId);
    return Boolean(org && org.owner_user_id && org.owner_user_id === userId);
}

// MCP-BOUND: the minter's org role for a bound mint. An active membership row with a known org role wins; the recorded
// owner with no row is 'owner' (as in validate); anything else (no row, inactive row, empty or unknown role) is null,
// and the caller refuses the mint.
function resolveMintRole(db, orgId, userId) {
    const member = db.prepare(`SELECT status, role FROM org_memberships WHERE org_id = ? AND user_id = ?`).get(orgId, userId);
    if (!member) return isOrgOwner(db, orgId, userId) ? 'owner' : null;
    if (member.status !== 'active') return null;
    const role = String(member.role || '').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(ROLE_RANK, role) ? role : null;
}

export const internalRouter = Router();
internalRouter.use(requireInternalAuth);

/**
 * POST /api/internal/mcp/tokens/validate
 * Validate a raw qmcp_* token received by the collector.
 * Always returns 200 with { valid } — auth failure is communicated in payload.
 */
internalRouter.post('/validate', (req, res) => {
    const { token } = req.body || {};

    if (!token || typeof token !== 'string') {
        return res.status(400).json({ error: 'token_required', message: 'token must be a non-empty string' });
    }

    const hash = sha256hex(token);
    const db = req.db || getDb();
    const row = db.prepare(`
        SELECT id, user_id, org_id, label, agent_id, created_at, last_used_at, revoked_at, expires_at,
               (expires_at IS NOT NULL AND expires_at <= datetime('now')) AS is_expired
        FROM mcp_tokens
        WHERE token_hash = ?
    `).get(hash);

    if (!row) {
        return res.status(200).json({ valid: false, reason: 'unknown' });
    }

    if (row.revoked_at != null) {
        return res.status(200).json({ valid: false, reason: 'revoked' });
    }
    if (row.is_expired) {
        return res.status(200).json({ valid: false, reason: 'expired' });
    }

    // MCP-07 (FND_01M6V4Q4PX374N2SGA477X4EZY): a token acts as its user in its org, so it is only as good as
    // that user and that membership. A suspended or deleted user, or one who left / was removed from the org,
    // must not keep working through a token minted earlier.
    const user = db.prepare(`SELECT status, deleted_at FROM users WHERE id = ?`).get(row.user_id);
    if (!user || user.deleted_at != null || (user.status !== 'active' && user.status !== 'pending_verification')) {
        return res.status(200).json({ valid: false, reason: 'user_inactive' });
    }
    const member = db.prepare(`SELECT status, role FROM org_memberships WHERE org_id = ? AND user_id = ?`).get(row.org_id, row.user_id);
    if (member ? member.status !== 'active' : !isOrgOwner(db, row.org_id, row.user_id)) {
        return res.status(200).json({ valid: false, reason: 'not_member' });
    }

    // Best-effort usage timestamp — swallow errors to never break validation
    try {
        db.prepare(`UPDATE mcp_tokens SET last_used_at = datetime('now') WHERE id = ?`).run(row.id);
    } catch (err) {
        console.warn('[mcp-tokens] touchMcpTokenUsage failed (non-fatal):', err.message);
    }

    return res.status(200).json({
        valid: true,
        token_id: row.id,
        user_id: row.user_id,
        org_id: row.org_id,
        label: row.label,
        // P2: token-bound agent identity (admin agent-identity mint). Null
        // for ordinary user tokens; the collector prefers this over any
        // request-body agent_id when present.
        agent_id: row.agent_id ?? null,
        // MCP-07 3a: null = minted before expiry existed (no expiry).
        expires_at: row.expires_at ?? null,
        // MCP-02 2a: the caller's org role (the membership row, or 'owner' for the recorded owner with no row), so
        // the collector caps a viewer's or runner's token to read tools (services/collector/lib/roleToolCap.js).
        role: member ? String(member.role || '').toLowerCase() || null : 'owner'
    });
});

export default router;
