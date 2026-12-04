/**
 * TRUST-PROOF slice 4 — Auth-side approval-grant minting oracle for
 * QuoxBastion's X-Bastion-Approval-Grant gate.
 *
 * POST /api/internal/approval-grants/mint
 * GET  /api/internal/approval-grants/public-key?org_id=...
 *
 * Architecture: when the collector executes a bastion exec/tool call whose
 * requiresApproval gate (lib/approvalGate.js -> withApprovalGate) has just
 * been resolved by a human via the HITL inbox, it calls in here with the
 * inbox item id plus the EXACT command (or tool id + params) and targets
 * about to be executed. This route:
 *   1. Loads the HITL inbox item by item_id — REQUIRES it to be a
 *      kind:'approval' item resolved with a non-deny decision (409
 *      otherwise), and REQUIRES that resolution happened within the last
 *      15 minutes (a grant must follow its approval promptly).
 *   2. org_id is read FROM THE ITEM, never from the request body — the
 *      same signing-oracle-shape avoidance flagged in
 *      routes/internal-dev-profile-signing.js's TODO(SEC-FLEET-CRED): a
 *      caller must not be able to mint a grant "as" an arbitrary org just
 *      by naming it in the body.
 *   3. Builds the canonical grant (lib/approvalGrant.js) binding the exact
 *      command/tool+params and targets, signs it with the org's Approval
 *      Grant Signing Key (lib/approvalGrantSigningKey.js — the private key
 *      never leaves this service), and returns the signed envelope both as
 *      a plain object and as the base64 string QuoxBastion expects on the
 *      X-Bastion-Approval-Grant header.
 *
 * Auth: X-Service-Key (INTERNAL_SERVICE_KEY), same constant-time pattern
 * used by every other /api/internal router (see routes/inbox.js
 * internalRouter's requireInternalAuth, mirrored here rather than imported
 * since inbox.js does not export it). Fails CLOSED when
 * INTERNAL_SERVICE_KEY is not configured.
 */

import { Router } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { requireScopedServiceKey } from '../utils/scopedServiceKey.js';
import { getDb } from '../db/index.js';
import { isDenyAction } from '../lib/inboxResponseClassifier.js';
import { sandboxApproverLeaseActive } from '../utils/principal.js';
import {
    ensureOrgApprovalGrantSigningKey,
    signApprovalGrant,
    getApprovalGrantPublicKey,
} from '../lib/approvalGrantSigningKey.js';
import {
    APPROVAL_GRANT_ACTIONS,
    APPROVAL_GRANT_MAX_TTL_SECONDS,
    buildUnsignedGrant,
    signedBytes,
    hashCommand,
} from '../lib/approvalGrant.js';
import { isValidGrantScope, matchGrantScope } from '../lib/approvalGrantScope.js';
import { LOOP_SPAWN_COMMAND_RE } from '../lib/loopSpawnCommandShape.js';

const router = Router();

const VALID_ACTIONS = new Set(Object.values(APPROVAL_GRANT_ACTIONS));

// A grant must follow its approval promptly — 15 minutes, matching the
// task's HITL-freshness bar (the same window a human would still recognise
// "yes, I just approved that").
const MAX_APPROVAL_AGE_MS = 15 * 60 * 1000;

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the mint signs only what the card's
// payload.grant_scope names (lib/approvalGrantScope.js). Cards filed before this
// code ran carry no scope. COMPATIBILITY WINDOW: an unscoped item whose approval was
// resolved BEFORE scope enforcement began may still mint (logged every time). The
// start is recorded ONCE, the first time this code serves a request, in
// instance_config 'approval_grants.scope_enforced_since', and never moved after, so
// an auth restart does not reopen the window; it closes on its own MAX_APPROVAL_AGE_MS
// after that first run. Stored at a whole second: resolved_at has one-second
// resolution, so an item resolved in that same second is not let through.
//
// RESIDUAL (not closed here): the binding defends against a caller that can mint but
// not file + resolve cards. A holder of the full INTERNAL_SERVICE_KEY can still file
// its own card with any grant_scope (x-service-name is identification, not a
// credential) and resolve it via POST /api/internal/orgs/:orgId/inbox/:itemId/resolve
// (pre-existing #447). Until the service keys are split per service, this is not a
// defence against a full key holder.
const SCOPE_ENFORCED_SINCE_KEY = 'approval_grants.scope_enforced_since';

function scopeEnforcedSinceMs(db) {
    const read = () => db.prepare('SELECT value FROM instance_config WHERE key = ?').get(SCOPE_ENFORCED_SINCE_KEY);
    let row = read();
    if (!row) {
        const since = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();
        db.prepare(`INSERT OR IGNORE INTO instance_config (key, value, value_type, description) VALUES (?, ?, 'string', ?)`)
            .run(SCOPE_ENFORCED_SINCE_KEY, since, 'When approval-grant scope enforcement first ran; unscoped approvals resolved before it may still mint (VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4). Written once, never moved.');
        row = read();
    }
    const ms = row ? Date.parse(row.value) : NaN;
    // Unreadable anchor: fail closed (no compatibility mint at all).
    return Number.isFinite(ms) ? ms : -Infinity;
}

// FND_01M7NNQE125ETBE6KZ1YKWWV84: auth start writes the anchor, so an unscoped approval resolved after start but before
// the first mint is refused. INSERT OR IGNORE: an existing anchor never moves. The lazy write above stays as a fallback.
export function anchorScopeEnforcement(db) { return scopeEnforcedSinceMs(db); }

// QUOXTRUST #626 (A) — engagement-anchored grants. A governed security scan
// (discovery/safe_active tier) is pre-authorized by an ACTIVE security
// engagement whose target the operator dns_txt-verified and whose risk_ceiling
// they set — the engagement IS the human authorization, the twin of an inbox
// approval for intrusive ops. The engagement store lives ONLY in the collector's
// security.db (auth cannot read it), so this route re-validates the engagement
// authorization by an INDEPENDENT keyed callback to the collector's check-policy
// endpoint BEFORE signing (defense-in-depth against a collector-side path that
// reaches mint without the policy gate), then signs a normal short-TTL grant.
// FAILS CLOSED on any non-allowed / unreachable / error result.
const COLLECTOR_INTERNAL_URL =
    process.env.COLLECTOR_INTERNAL_URL ||
    process.env.COLLECTOR_URL ||
    process.env.QUOX_COLLECTOR_URL ||
    'http://collector:9848';

async function defaultCheckEngagementAuthorization({ orgId, engagementId, target, capabilityRisk }) {
    const expected = process.env.INTERNAL_SERVICE_KEY;
    if (!expected) return { allowed: false, reason: 'INTERNAL_SERVICE_KEY not configured' };
    try {
        const resp = await fetch(
            `${COLLECTOR_INTERNAL_URL}/api/v1/security/engagements/${encodeURIComponent(engagementId)}/check-policy`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Service-Key': expected },
                body: JSON.stringify({ org_id: orgId, target_value: target, capability_risk: capabilityRisk }),
                signal: AbortSignal.timeout(10000),
            },
        );
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            return { allowed: false, reason: `collector check-policy returned ${resp.status}: ${text.slice(0, 200)}` };
        }
        const data = await resp.json().catch(() => null);
        return {
            allowed: !!(data && data.success === true && data.allowed === true),
            reason: data && data.reason,
        };
    } catch (err) {
        return { allowed: false, reason: `collector check-policy error: ${err.message}` };
    }
}

// Injectable for tests (no live collector). Reset to the real callback with __setEngagementChecker(null).
let _checkEngagementAuthorization = defaultCheckEngagementAuthorization;
export function __setEngagementChecker(fn) {
    _checkEngagementAuthorization = typeof fn === 'function' ? fn : defaultCheckEngagementAuthorization;
}

// Fleet standing grants (owner decision 2026-10-13): an org admin pre-approved a
// host + anchored command-regex + VMID range until an expiry for ssh_exec. The
// standing-grant store lives in the collector's aee.db, so this route re-validates
// THAT grant by an independent keyed callback before signing, exactly like the
// engagement path above. FAILS CLOSED on anything but an explicit allow.
async function defaultCheckStandingGrant({ orgId, grantId, host, command, targets }) {
    const expected = process.env.INTERNAL_SERVICE_KEY;
    if (!expected) return { allowed: false, reason: 'INTERNAL_SERVICE_KEY not configured' };
    try {
        const resp = await fetch(`${COLLECTOR_INTERNAL_URL}/api/internal/fleet-standing-grants/check`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Service-Key': expected },
            body: JSON.stringify({ org_id: orgId, standing_grant_id: grantId, host, command, targets, tool: 'ssh_exec' }),
            signal: AbortSignal.timeout(10000),
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            return { allowed: false, reason: `collector standing-grant check returned ${resp.status}: ${text.slice(0, 200)}` };
        }
        const data = await resp.json().catch(() => null);
        return { allowed: !!(data && data.success === true && data.allowed === true), reason: data && data.reason };
    } catch (err) {
        return { allowed: false, reason: `collector standing-grant check error: ${err.message}` };
    }
}

let _checkStandingGrant = defaultCheckStandingGrant;
export function __setStandingGrantChecker(fn) {
    _checkStandingGrant = typeof fn === 'function' ? fn : defaultCheckStandingGrant;
}

function requireInternalAuth(req, res, next) {
    const expected = process.env.INTERNAL_SERVICE_KEY;
    if (!expected) {
        console.error('[SECURITY] INTERNAL_SERVICE_KEY not configured — denying approval-grant request');
        return res.status(401).json({ error: 'Service key not configured' });
    }
    const provided = req.headers['x-service-key'];
    if (typeof provided === 'string') {
        const a = Buffer.from(provided);
        const b = Buffer.from(expected);
        if (a.length === b.length && timingSafeEqual(a, b)) return next();
    }
    return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

// VULCAN #447 slice 1: mint, mint-engagement and mint-standing take
// DECISION_SERVICE_KEY once it is set (then refusing the plain key); unset,
// they fall back to requireInternalAuth exactly as before. Same dispatch shape
// as the inbox internal router; the per-route gate stays authoritative.
const requireDecisionKey = requireScopedServiceKey('decision', requireInternalAuth);
const MINT_PATH_RE = /^\/approval-grants\/mint(?:-engagement|-standing)?\/?$/i;
router.use((req, res, next) => (MINT_PATH_RE.test(req.path)
    ? requireDecisionKey(req, res, next)
    : requireInternalAuth(req, res, next)));

/**
 * SQLite's `datetime('now')` writes "YYYY-MM-DD HH:MM:SS" (space
 * separator, no zone suffix) in UTC. Node's bare Date parser treats that
 * shape as local time in some engines, which is wrong here — normalise to
 * a real UTC ISO string before parsing.
 */
function parseSqliteUtcTimestamp(value) {
    if (!value || typeof value !== 'string') return null;
    const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
    const normalized = iso.endsWith('Z') || /[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Load an inbox item and require it to be a resolved, non-denied approval whose
 * resolution is under MAX_APPROVAL_AGE_MS old. Shared by the mint and the read-only
 * approval probe so the two can never disagree about what "approved" means.
 */
function loadFreshApprovedItem(db, itemId) {
    const item = db.prepare(`SELECT * FROM inbox_items WHERE id = ? AND deleted_at IS NULL`).get(itemId);
    if (!item) return { status: 404, error: 'not_found', message: 'Inbox item not found' };
    if (item.kind !== 'approval') return { status: 409, error: 'not_approved', message: 'Inbox item is not an approval item' };
    if (item.status !== 'resolved') {
        return { status: 409, error: 'not_approved', message: `Inbox item status is '${item.status}', not approved` };
    }
    let response = null;
    try {
        response = item.response_json ? JSON.parse(item.response_json) : null;
    } catch {
        response = null;
    }
    if (!response || isDenyAction(response.action)) {
        return { status: 409, error: 'not_approved', message: 'Inbox item was not granted (denied or no recorded decision)' };
    }
    // VULCAN #447 slice 2 (FND_01M72ZJTRVBP4JT5FRVKR8TYAV): the keyed internal resolve stamps every
    // decision it records with decision_proof. Only a proven human (an auth-minted human decision
    // token, 'human_token') may become a Bastion grant; a service, an unproven human claim, or an
    // agent-driven sandbox approval may not (the sandbox one only while its human-written test-approver
    // lease is live on a disposable instance). Decisions recorded by the authenticated /respond, bulk
    // and voice paths carry no decision_proof and are unaffected.
    if (response.decision_proof !== undefined && response.decision_proof !== 'human_token'
        && !(response.decision_proof === 'agent_driven_test' && sandboxApproverLeaseActive(db))) {
        return { status: 409, error: 'decision_not_human_proven', message: 'This approval was not recorded as a proven human decision, so no Bastion grant can be signed against it; a person must approve it themselves' };
    }
    const resolvedAtMs = parseSqliteUtcTimestamp(item.resolved_at);
    if (resolvedAtMs === null) return { status: 409, error: 'not_approved', message: 'Inbox item has no resolved_at timestamp' };
    if (Date.now() - resolvedAtMs > MAX_APPROVAL_AGE_MS) {
        return {
            status: 409,
            error: 'approval_stale',
            message: `Approval is more than ${MAX_APPROVAL_AGE_MS / 60000} minutes old; re-approve to mint a grant`,
        };
    }
    let payload = {};
    try {
        payload = item.payload_json ? JSON.parse(item.payload_json) : {};
    } catch {
        payload = {};
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
    return { item, payload, resolvedAtMs };
}

/** The host a QLoop before_start checkpoint card names, or null. */
function loopCheckpointHost(payload) {
    for (const k of ['host_id', 'host']) {
        if (typeof payload[k] === 'string' && payload[k]) return payload[k];
    }
    return null;
}

/**
 * Decide whether this mint request is covered by what the human approved.
 * Returns { error, message } to refuse, or { slotKeys } (null = nothing to claim).
 */
function decideGrantScope({ db, payload, itemId, action, command, stdinSha256, toolId, params, targets, resolvedAtMs }) {
    if (payload.grant_scope !== undefined) {
        if (!isValidGrantScope(payload.grant_scope)) {
            return { error: 'grant_scope_invalid', message: 'The approval carries a malformed grant_scope; nothing can be signed against it' };
        }
        const m = matchGrantScope(payload.grant_scope, { action, command, stdinSha256, toolId, params, targets });
        if (!m.matched) {
            return { error: 'grant_scope_mismatch', message: 'The requested command/targets are not what this approval covers' };
        }
        return { slotKeys: m.multiUse ? null : m.slotKeys };
    }
    // QLoop spawn: the before_start checkpoint card is filed by the tasks service
    // before the per-spawn command (signed envelope + ingest token) exists, so it
    // cannot list the command. It may mint ONE grant: exec, on exactly the host the
    // card names, for the spawner's fixed command shape. No host on the card: refuse.
    if (payload.checkpoint_type === 'before_start') {
        const host = loopCheckpointHost(payload);
        if (!host) {
            return { error: 'grant_scope_missing', message: 'This loop checkpoint approval names no host, so no Bastion grant can be bound to it' };
        }
        const ok = action === APPROVAL_GRANT_ACTIONS.EXEC
            && targets.length === 1 && targets[0] === host
            && stdinSha256 === undefined
            && typeof command === 'string' && LOOP_SPAWN_COMMAND_RE.test(command);
        if (!ok) {
            return { error: 'grant_scope_mismatch', message: 'A loop checkpoint approval only covers the loop spawn delivery on the host it names' };
        }
        return { slotKeys: ['loop_spawn:0'] };
    }
    if (resolvedAtMs < scopeEnforcedSinceMs(db)) {
        console.warn(`[internal-approval-grants] compat-window mint (no grant_scope, approved before scope enforcement began) item=${itemId} action=${action} targets=${JSON.stringify(targets)} command_sha256=${action === APPROVAL_GRANT_ACTIONS.EXEC ? hashCommand(command || '') : '-'} tool_id=${toolId || '-'}`);
        return { slotKeys: null };
    }
    return { error: 'grant_scope_missing', message: 'This approval carries no grant_scope, so it cannot be turned into a Bastion grant; re-request the action so a scoped card is filed' };
}

router.post('/approval-grants/mint', requireDecisionKey, (req, res) => {
    const {
        item_id: itemId,
        action,
        command,
        stdin_sha256: stdinSha256,
        tool_id: toolId,
        params,
        targets,
        ttl_seconds: ttlSeconds,
    } = req.body || {};

    if (!itemId || typeof itemId !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'item_id is required' });
    }
    if (!VALID_ACTIONS.has(action)) {
        return res.status(400).json({
            error: 'bad_request',
            message: `action must be one of: ${[...VALID_ACTIONS].join(', ')}`,
        });
    }
    if (!Array.isArray(targets) || targets.length === 0 || !targets.every((t) => typeof t === 'string' && t)) {
        return res.status(400).json({ error: 'bad_request', message: 'targets must be a non-empty array of strings' });
    }
    if (action === APPROVAL_GRANT_ACTIONS.EXEC && (typeof command !== 'string' || !command)) {
        return res.status(400).json({ error: 'bad_request', message: 'command is required for action=exec' });
    }
    if (action === APPROVAL_GRANT_ACTIONS.TOOL && (typeof toolId !== 'string' || !toolId)) {
        return res.status(400).json({ error: 'bad_request', message: 'tool_id is required for action=tool' });
    }
    if (stdinSha256 !== undefined && (action !== APPROVAL_GRANT_ACTIONS.EXEC || typeof stdinSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(stdinSha256))) {
        return res.status(400).json({ error: 'bad_request', message: 'stdin_sha256 must be a 64-char lowercase hex sha256 and is only valid for action=exec' });
    }
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
        return res.status(400).json({ error: 'bad_request', message: 'params must be an object when provided' });
    }
    if (ttlSeconds !== undefined && (!Number.isFinite(Number(ttlSeconds)) || Number(ttlSeconds) > APPROVAL_GRANT_MAX_TTL_SECONDS)) {
        return res.status(400).json({
            error: 'bad_request',
            message: `ttl_seconds must be a number <= ${APPROVAL_GRANT_MAX_TTL_SECONDS}`,
        });
    }

    const db = req.db || getDb();

    const loaded = loadFreshApprovedItem(db, itemId);
    if (loaded.error) return res.status(loaded.status).json({ error: loaded.error, message: loaded.message });
    const { item, payload } = loaded;

    // VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: bind the signed effect to the approval.
    const scopeDecision = decideGrantScope({ db, payload, itemId, action, command, stdinSha256, toolId, params, targets, resolvedAtMs: loaded.resolvedAtMs });
    if (scopeDecision.error) return res.status(409).json({ error: scopeDecision.error, message: scopeDecision.message });

    // org_id comes FROM THE ITEM — never from the request body.
    const orgId = item.org_id;

    const unsignedGrant = buildUnsignedGrant({
        orgId,
        action,
        command: action === APPROVAL_GRANT_ACTIONS.EXEC ? command : undefined,
        stdinSha256: action === APPROVAL_GRANT_ACTIONS.EXEC ? stdinSha256 : undefined,
        toolId: action === APPROVAL_GRANT_ACTIONS.TOOL ? toolId : undefined,
        params: action === APPROVAL_GRANT_ACTIONS.TOOL ? (params || undefined) : undefined,
        targets,
        ttlSeconds,
    });

    // Single use: claim the first free slot in the durable ledger BEFORE signing.
    let claimedKey = null;
    if (scopeDecision.slotKeys) {
        const claim = db.prepare(`INSERT OR IGNORE INTO approval_grant_mints (item_id, scope_key, grant_id, org_id) VALUES (?, ?, ?, ?)`);
        for (const key of scopeDecision.slotKeys) {
            if (claim.run(itemId, key, unsignedGrant.grant_id, orgId).changes === 1) { claimedKey = key; break; }
        }
        if (!claimedKey) {
            return res.status(409).json({ error: 'grant_already_used', message: 'This approval already minted its grant for that command; re-approve to run it again' });
        }
    }

    let signResult;
    try {
        signResult = signApprovalGrant(db, orgId, signedBytes(unsignedGrant));
    } catch (err) {
        console.error('[internal-approval-grants] sign failed:', err.message);
        if (claimedKey) {
            try { db.prepare(`DELETE FROM approval_grant_mints WHERE item_id = ? AND scope_key = ?`).run(itemId, claimedKey); } catch { /* the slot stays burned: fail closed */ }
        }
        return res.status(500).json({ error: 'signing_failed', message: err.message });
    }

    const grant = { ...unsignedGrant, signature: signResult.signature };
    const grantBase64 = Buffer.from(JSON.stringify(grant)).toString('base64');

    return res.json({
        grant,
        grant_base64: grantBase64,
        header_name: 'X-Bastion-Approval-Grant',
    });
});

// QUOXTRUST #626 (A) — engagement-anchored grant mint (see the header block by
// COLLECTOR_INTERNAL_URL). `targets` is the bastion HOST(s) the command runs ON
// (the scan host); `target` is the in-scope engagement asset being scanned
// (e.g. a domain), used only for the independent policy recheck. exec-only:
// scans are shell commands, never bastion built-in tools.
// TODO(VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4 follow-up "engagement mint binding"): this
// route still signs the caller's command and scan-host targets after the engagement
// policy recheck, unbound. The follow-up passes the capability tool id, has the
// collector's check-policy rebuild the tool's command template for the target, and
// binds targets to the engagement's registered scan host. Deferred by VULCAN 2026-11-10.
router.post('/approval-grants/mint-engagement', requireDecisionKey, async (req, res) => {
    const {
        org_id: orgId,
        engagement_id: engagementId,
        action,
        command,
        targets,
        target,
        capability_risk: capabilityRisk,
        ttl_seconds: ttlSeconds,
    } = req.body || {};

    if (!orgId || typeof orgId !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'org_id is required' });
    }
    if (!engagementId || typeof engagementId !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'engagement_id is required' });
    }
    if (action !== APPROVAL_GRANT_ACTIONS.EXEC) {
        return res.status(400).json({ error: 'bad_request', message: 'action must be "exec" for engagement grants' });
    }
    if (typeof command !== 'string' || !command) {
        return res.status(400).json({ error: 'bad_request', message: 'command is required' });
    }
    if (!Array.isArray(targets) || targets.length === 0 || !targets.every((t) => typeof t === 'string' && t)) {
        return res.status(400).json({ error: 'bad_request', message: 'targets must be a non-empty array of strings (the scan host)' });
    }
    if (!target || typeof target !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'target (the in-scope engagement asset) is required' });
    }
    if (!capabilityRisk || typeof capabilityRisk !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'capability_risk is required' });
    }
    if (ttlSeconds !== undefined && (!Number.isFinite(Number(ttlSeconds)) || Number(ttlSeconds) > APPROVAL_GRANT_MAX_TTL_SECONDS)) {
        return res.status(400).json({
            error: 'bad_request',
            message: `ttl_seconds must be a number <= ${APPROVAL_GRANT_MAX_TTL_SECONDS}`,
        });
    }

    // INDEPENDENT engagement-authorization recheck — FAIL CLOSED. The signer
    // does not take the collector's word for it; it re-runs the engagement
    // policy (verified target, risk within ceiling, within time-window) via the
    // keyed callback and refuses to sign on anything but an explicit allow.
    let authz;
    try {
        authz = await _checkEngagementAuthorization({ orgId, engagementId, target, capabilityRisk });
    } catch (err) {
        return res.status(502).json({ error: 'engagement_check_failed', message: err && err.message ? err.message : 'engagement authorization check threw' });
    }
    if (!authz || authz.allowed !== true) {
        return res.status(409).json({
            error: 'not_authorized',
            message: (authz && authz.reason) ? authz.reason : 'engagement does not authorize this scan',
        });
    }

    const db = req.db || getDb();
    const unsignedGrant = buildUnsignedGrant({ orgId, action, command, targets, ttlSeconds });

    let signResult;
    try {
        signResult = signApprovalGrant(db, orgId, signedBytes(unsignedGrant));
    } catch (err) {
        console.error('[internal-approval-grants] engagement sign failed:', err.message);
        return res.status(500).json({ error: 'signing_failed', message: err.message });
    }

    const grant = { ...unsignedGrant, signature: signResult.signature };
    const grantBase64 = Buffer.from(JSON.stringify(grant)).toString('base64');

    return res.json({
        grant,
        grant_base64: grantBase64,
        header_name: 'X-Bastion-Approval-Grant',
        anchor: 'engagement',
        engagement_id: engagementId,
    });
});

// POST /api/internal/approval-grants/mint-standing: a short-TTL grant anchored to a
// fleet STANDING grant. exec-only. `host` is the grant's host id as the caller named
// it; `targets` are the resolved bastion host ids the command runs on.
router.post('/approval-grants/mint-standing', requireDecisionKey, async (req, res) => {
    const { org_id: orgId, standing_grant_id: grantId, action, host, command, targets, ttl_seconds: ttlSeconds } = req.body || {};
    if (!orgId || typeof orgId !== 'string') return res.status(400).json({ error: 'bad_request', message: 'org_id is required' });
    if (!grantId || typeof grantId !== 'string') return res.status(400).json({ error: 'bad_request', message: 'standing_grant_id is required' });
    if (action !== APPROVAL_GRANT_ACTIONS.EXEC) return res.status(400).json({ error: 'bad_request', message: 'action must be "exec" for standing grants' });
    if (!host || typeof host !== 'string') return res.status(400).json({ error: 'bad_request', message: 'host is required' });
    if (typeof command !== 'string' || !command) return res.status(400).json({ error: 'bad_request', message: 'command is required' });
    if (!Array.isArray(targets) || targets.length !== 1 || typeof targets[0] !== 'string' || !targets[0]) {
        return res.status(400).json({ error: 'bad_request', message: 'targets must be exactly one host id' });
    }
    if (ttlSeconds !== undefined && (!Number.isFinite(Number(ttlSeconds)) || Number(ttlSeconds) > APPROVAL_GRANT_MAX_TTL_SECONDS)) {
        return res.status(400).json({ error: 'bad_request', message: `ttl_seconds must be a number <= ${APPROVAL_GRANT_MAX_TTL_SECONDS}` });
    }
    let authz;
    try {
        authz = await _checkStandingGrant({ orgId, grantId, host, command, targets });
    } catch (err) {
        return res.status(502).json({ error: 'standing_grant_check_failed', message: err && err.message ? err.message : 'standing grant check threw' });
    }
    if (!authz || authz.allowed !== true) {
        return res.status(409).json({ error: 'not_authorized', message: (authz && authz.reason) ? authz.reason : 'standing grant does not cover this command' });
    }
    const db = req.db || getDb();
    const unsignedGrant = buildUnsignedGrant({ orgId, action, command, targets, ttlSeconds });
    let signResult;
    try {
        signResult = signApprovalGrant(db, orgId, signedBytes(unsignedGrant));
    } catch (err) {
        console.error('[internal-approval-grants] standing sign failed:', err.message);
        return res.status(500).json({ error: 'signing_failed', message: err.message });
    }
    const grant = { ...unsignedGrant, signature: signResult.signature };
    return res.json({
        grant,
        grant_base64: Buffer.from(JSON.stringify(grant)).toString('base64'),
        header_name: 'X-Bastion-Approval-Grant',
        anchor: 'standing_grant',
        standing_grant_id: grantId,
    });
});

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: read-only "is this item approved for this
// host" check. The pack-install path used to PROBE approval by minting a grant for
// `true` (a signed grant thrown away); a probe must never sign anything. approved is
// true only for a resolved, non-denied approval under 15 minutes old whose
// grant_scope has an entry targeting exactly this host. Org-scoped: the caller names
// the org (org_id query or X-Org-Id header); another org's item is a 404.
router.get('/approval-grants/items/:itemId/approved', (req, res) => {
    const itemId = req.params.itemId;
    const host = req.query.host;
    if (!host || typeof host !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'host query parameter is required' });
    }
    const orgId = (typeof req.query.org_id === 'string' && req.query.org_id) || req.headers['x-org-id'];
    if (!orgId || typeof orgId !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'org_id (query) or X-Org-Id (header) is required' });
    }
    const db = req.db || getDb();
    // Org-scoped: an item of another org is indistinguishable from a missing one.
    const owner = db.prepare('SELECT org_id FROM inbox_items WHERE id = ? AND deleted_at IS NULL').get(itemId);
    if (!owner || owner.org_id !== orgId) return res.status(404).json({ error: 'not_found', message: 'Inbox item not found' });
    const loaded = loadFreshApprovedItem(db, itemId);
    if (loaded.error) return res.json({ approved: false, reason: loaded.error });
    const scope = loaded.payload.grant_scope;
    if (scope === undefined) return res.json({ approved: false, reason: 'grant_scope_missing' });
    if (!isValidGrantScope(scope)) return res.json({ approved: false, reason: 'grant_scope_invalid' });
    const covers = scope.some((e) => e.targets.length === 1 && e.targets[0] === host);
    return res.json({ approved: covers, ...(covers ? {} : { reason: 'host_not_in_scope' }) });
});

router.get('/approval-grants/public-key', (req, res) => {
    const orgId = req.query.org_id;
    if (!orgId || typeof orgId !== 'string') {
        return res.status(400).json({ error: 'bad_request', message: 'org_id query parameter is required' });
    }

    const db = req.db || getDb();
    let keyRow;
    try {
        keyRow = getApprovalGrantPublicKey(db, orgId);
    } catch (err) {
        console.error('[internal-approval-grants] public-key lookup failed:', err.message);
        return res.status(500).json({ error: 'keygen_failed', message: err.message });
    }

    return res.json(keyRow);
});

export default router;

// Exported for tests only — not part of the route's runtime path.
export const __test__ = { parseSqliteUtcTimestamp, ensureOrgApprovalGrantSigningKey };
