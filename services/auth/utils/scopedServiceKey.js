/**
 * Capability-scoped service keys, slice 1 (VULCAN FND_01M72ZJTRVBP4JT5FRVKR8TYAV, #447).
 *
 * Every internal route used to trust one shared INTERNAL_SERVICE_KEY held by
 * about fifteen containers, so any one of them could decide a human approval,
 * mint an approval grant or decrypt a vault credential. This splits the two
 * most dangerous capabilities onto their own keys:
 *
 *   decision    DECISION_SERVICE_KEY    inbox internal resolve, voice approval
 *                                       resolve, approval-grants/mint*
 *   credential  CREDENTIAL_SERVICE_KEY  setup/internal/resolve*, integrations
 *                                       service-decrypt, powers/credential-env
 *
 * Backward compatible by construction:
 *   - scoped variable UNSET: the route's existing INTERNAL_SERVICE_KEY gate runs
 *     exactly as before (the `fallback` middleware), so landing this changes
 *     nothing until the owner sets the key.
 *   - scoped variable SET: only that key is accepted on the route; the plain
 *     INTERNAL_SERVICE_KEY is refused (401 scoped_service_key_required). The
 *     scoped key opens nothing else, because every other route still compares
 *     against INTERNAL_SERVICE_KEY only.
 *   - scoped variable equal to INTERNAL_SERVICE_KEY: a misconfiguration that
 *     would silently undo the split, so it fails closed (503).
 *
 * See docs/security/SCOPED_SERVICE_KEYS.md for the rollout.
 */
import { serviceKeyMatches } from './internalServiceAuth.js';

export const SCOPED_SERVICE_KEY_ENV = Object.freeze({
    decision: 'DECISION_SERVICE_KEY',
    credential: 'CREDENTIAL_SERVICE_KEY',
});

function envNameFor(scope) {
    const envName = SCOPED_SERVICE_KEY_ENV[scope];
    if (!envName) throw new Error(`unknown service key scope: ${scope}`);
    return envName;
}

/**
 * Pure check. Returns { mode: 'fallback' } while the scoped variable is unset,
 * else { mode: 'scoped', ok, status?, error?, presentedInternal? }.
 */
export function checkScopedServiceKey(req, scope) {
    const envName = envNameFor(scope);
    const scopedKey = process.env[envName];
    if (!scopedKey) return { mode: 'fallback' };

    const internalKey = process.env.INTERNAL_SERVICE_KEY;
    if (internalKey && serviceKeyMatches(scopedKey, internalKey)) {
        return { mode: 'scoped', ok: false, status: 503, error: 'scoped_service_key_misconfigured' };
    }

    const provided = req?.headers?.['x-service-key'];
    if (serviceKeyMatches(provided, scopedKey)) return { mode: 'scoped', ok: true };

    return {
        mode: 'scoped',
        ok: false,
        status: 401,
        error: 'scoped_service_key_required',
        presentedInternal: !!internalKey && serviceKeyMatches(provided, internalKey),
    };
}

/**
 * The default fallback when a route has no gate of its own: the plain
 * INTERNAL_SERVICE_KEY, constant time, fail closed.
 */
export function requirePlainInternalServiceKey(req, res, next) {
    const expected = process.env.INTERNAL_SERVICE_KEY;
    if (!expected) {
        return res.status(503).json({ error: 'service_key_not_configured', message: 'Service key not configured' });
    }
    if (serviceKeyMatches(req?.headers?.['x-service-key'], expected)) return next();
    return res.status(401).json({ error: 'Unauthorized: invalid service key' });
}

/**
 * Fallback for routes whose INTERNAL_SERVICE_KEY gate lives inline in the
 * handler: pass straight through and let that inline gate run. The handler
 * must skip its inline gate when req.serviceKeyScope is set (see
 * hasScopedServiceKey below).
 */
export function deferToRouteGate(req, res, next) {
    return next();
}

/**
 * True when requireScopedServiceKey(scope) already admitted this request with
 * the scoped key, so an inline INTERNAL_SERVICE_KEY gate must not run (it
 * would refuse the scoped key).
 */
export function hasScopedServiceKey(req, scope) {
    return !!req && req.serviceKeyScope === scope;
}

/**
 * True when the request presents a valid scoped key (any scope) whose
 * variable is set. Used by the rate limiter's skip rule: a scoped key is our
 * own backend just like the plain INTERNAL key. Unset scopes never match.
 */
export function hasValidScopedServiceKey(req) {
    const provided = req?.headers?.['x-service-key'];
    return Object.values(SCOPED_SERVICE_KEY_ENV).some((envName) => {
        const scopedKey = process.env[envName];
        return !!scopedKey && serviceKeyMatches(provided, scopedKey);
    });
}

/**
 * Express middleware factory. `fallback` is the route's existing gate, used
 * only while the scoped variable is unset.
 */
export function requireScopedServiceKey(scope, fallback = requirePlainInternalServiceKey) {
    const envName = envNameFor(scope);
    return function scopedServiceKeyGate(req, res, next) {
        const r = checkScopedServiceKey(req, scope);
        if (r.mode === 'fallback') return fallback(req, res, next);
        // Already admitted with this scope's key by scopedServiceKeyAdmission
        // (server.js), which then hands the request INTERNAL_SERVICE_KEY so the
        // router-wide gates in front of this route let it through.
        if (r.status !== 503 && hasScopedServiceKey(req, scope)) return next();
        if (r.ok) {
            req.serviceKeyScope = scope;
            return next();
        }
        if (r.status === 503) {
            console.error(`[SECURITY] ${envName} equals INTERNAL_SERVICE_KEY; refusing ${scope} route until they differ`);
        } else if (r.presentedInternal) {
            console.warn(`[SECURITY] plain INTERNAL_SERVICE_KEY refused on a ${scope} route (${req.method} ${req.originalUrl?.split('?')[0]}); this caller needs ${envName}`);
        }
        return res.status(r.status).json({ error: r.error, scope });
    };
}

/**
 * The scoped routes, as seen from the '/api' mount (req.path). Case-insensitive
 * with an optional trailing slash, matching Express's default routing. Used
 * only to ADMIT a scoped key early; the route-level requireScopedServiceKey
 * gate stays authoritative, so a path this list misses fails closed.
 */
export const SCOPED_SERVICE_KEY_PATHS = Object.freeze([
    { scope: 'decision', re: /^\/internal\/orgs\/[^/]+\/inbox\/[^/]+\/resolve\/?$/i },
    { scope: 'decision', re: /^\/internal\/voice\/approval\/resolve\/?$/i },
    { scope: 'decision', re: /^\/internal\/voice\/question\/(?:ticket|pin|read|answer)\/?$/i },
    { scope: 'decision', re: /^\/internal\/approval-grants\/mint(?:-engagement|-standing)?\/?$/i },
    { scope: 'credential', re: /^\/setup\/internal\/resolve(?:-destinations|-for-agent|-by-id)?\/?$/i },
    { scope: 'credential', re: /^\/internal\/(?:integrations|vault)\/[^/]+\/service-decrypt\/?$/i },
    { scope: 'credential', re: /^\/internal\/powers\/credential-env\/?$/i },
]);

export function scopeForApiPath(path) {
    const hit = SCOPED_SERVICE_KEY_PATHS.find(({ re }) => re.test(String(path || '')));
    return hit ? hit.scope : null;
}

/**
 * App-level admission, mounted at '/api' in server.js BEFORE the /api/setup
 * and /api/internal routers. Several routers mounted in front of the scoped
 * routes gate every request passing through them on INTERNAL_SERVICE_KEY
 * (router.use(requireInternalAuth)), which would refuse a scoped key before it
 * reached its route. For a scoped path only:
 *   - scoped variable unset: no-op (behaviour unchanged).
 *   - scoped key valid: mark req.serviceKeyScope and present INTERNAL_SERVICE_KEY
 *     to the router-wide gates in front, so the request reaches its route,
 *     whose requireScopedServiceKey gate honours the mark.
 *   - anything else (plain internal key included): 401/503 here.
 * Non-scoped paths are untouched, so a scoped key opens nothing else.
 */
export function scopedServiceKeyAdmission(req, res, next) {
    const scope = scopeForApiPath(req.path);
    if (!scope) return next();
    const r = checkScopedServiceKey(req, scope);
    if (r.mode === 'fallback') return next();
    if (!r.ok) {
        if (r.presentedInternal) {
            console.warn(`[SECURITY] plain INTERNAL_SERVICE_KEY refused on a ${scope} route (${req.method} ${req.path}); this caller needs ${SCOPED_SERVICE_KEY_ENV[scope]}`);
        }
        return res.status(r.status).json({ error: r.error, scope });
    }
    req.serviceKeyScope = scope;
    const internalKey = process.env.INTERNAL_SERVICE_KEY;
    if (internalKey) req.headers['x-service-key'] = internalKey;
    return next();
}
