/**
 * VULCAN FND_01M7EBKGGYABCE0T6SWBGS5XJN: where an audience-bearing JWT may log in.
 *
 * The collector mints a short-lived per-turn tools token for its in-collector
 * Claude CLI (services/collector/lib/turnToken.js: type 'access', aud
 * 'quox:tools-execute', scope 'tools.execute', signed with JWT_SECRET). Only
 * the collector enforced the audience, so this service accepted that token as a
 * full user login on EVERY route (inbox decisions, members, API keys, settings).
 *
 * Rule enforced by middleware/authenticate.js: a token carrying ANY `aud` claim
 * is refused (401 invalid_token) unless its audience is exactly
 * TURN_TOKEN_AUDIENCE AND the request is one of the (METHOD, path) pairs below.
 * Tokens with no `aud` are unaffected.
 *
 * The list is exactly the auth calls agent tools make with the caller's
 * forwarded token (ctx.token). Add a route here only together with the tool
 * that calls it, citing the call site.
 */

export const TURN_TOKEN_AUDIENCE = 'quox:tools-execute';

export const TURN_AUDIENCE_ROUTES = Object.freeze([
    // action_list / action_analyse / action_delegate reads (collector lib/actionToolHandlers.js authRequest),
    // and the Lucid brief's own open actions (lib/lucid/intelligence/briefService.js authGet).
    // Every action WRITE goes through the service-key /api/internal/actions routes, never this token.
    ['GET', '/api/orgs/:orgId/actions'],
    ['GET', '/api/orgs/:orgId/actions/:actionId'],
    // Lucid brief: the person's open approvals (read only; decisions stay refused)
    ['GET', '/api/orgs/:orgId/approvals/open'],
    // org_directory (lib/agentTools.js)
    ['GET', '/api/orgs'],
    ['GET', '/api/orgs/:orgId/divisions'],
    ['GET', '/api/orgs/:orgId/departments'],
    ['GET', '/api/orgs/:orgId/teams'],
    ['GET', '/api/orgs/:orgId/teams/:teamId'],
    ['GET', '/api/orgs/:orgId/scopes'],
    // org_directory "me" + identity_status (lib/reachReadTools.js)
    ['GET', '/api/auth/me'],
    // vault_list, vault_test, integration types catalogue (lib/agentTools.js)
    ['GET', '/api/orgs/:orgId/integrations'],
    ['GET', '/api/orgs/:orgId/integrations/types'],
    ['POST', '/api/orgs/:orgId/integrations/:credentialId/test'],
    // license_status (lib/agentTools.js)
    ['GET', '/api/setup/licensing'],
    ['GET', '/api/setup/plugin-licenses'],
    ['GET', '/api/setup/licensing/entitlements'],
    // list_files / search_files / read_file (lib/agentTools.js)
    ['GET', '/api/orgs/:orgId/files'],
    ['GET', '/api/orgs/:orgId/files/:fileId'],
    ['GET', '/api/orgs/:orgId/files/:fileId/meta'],
    // plugin_list (lib/reachReadTools.js)
    ['GET', '/api/orgs/:orgId/plugins'],
]);

const COMPILED = TURN_AUDIENCE_ROUTES.map(([method, pattern]) => ({
    method,
    segments: pattern.split('/').slice(1),
}));

function pathSegments(rawPath) {
    let p = String(rawPath || '').split('?')[0];
    if (!p.startsWith('/')) return null;
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    const segs = p.split('/').slice(1);
    for (const s of segs) {
        if (!s) return null; // '//' never matches
        let decoded;
        try { decoded = decodeURIComponent(s); } catch { return null; }
        if (decoded === '.' || decoded === '..' || decoded.includes('/')) return null;
    }
    return segs;
}

/** Is (method, path) on the turn-audience allowlist? path is the ABSOLUTE request path. */
export function isTurnAudienceRoute(method, rawPath) {
    const segs = pathSegments(rawPath);
    if (!segs) return false;
    const m = String(method || '').toUpperCase();
    return COMPILED.some((r) => r.method === m
        && r.segments.length === segs.length
        && r.segments.every((s, i) => (s.startsWith(':') ? segs[i].length > 0 : s === segs[i])));
}

/**
 * May this verified payload authenticate this request?
 * No aud claim: yes (unchanged). Exactly the turn audience: only on an allowlisted route.
 * Any other aud (unknown string, array, empty): never.
 */
export function audienceAllowsRequest(payload, method, rawPath) {
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'aud') || payload.aud === undefined) return true;
    if (payload.aud !== TURN_TOKEN_AUDIENCE) return false;
    return isTurnAudienceRoute(method, rawPath);
}
