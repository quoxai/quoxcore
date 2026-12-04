/**
 * VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: who may write an approval card's grant binding.
 *
 * The approval-grant mint (routes/internal-approval-grants.js) trusts three payload keys:
 * grant_scope (what a grant may cover), checkpoint_type 'before_start' + host_id (the QLoop
 * spawn rule). They are kept on an inbox create ONLY when a trusted internal service files
 * the card: the internal service key (already required by the internal router) AND
 * x-service-name naming the collector or tasks, the two services that derive a binding from
 * what the card shows. Every member (JWT) create and every other internal caller has them
 * stripped. The header is an identification, not a credential: a full INTERNAL_SERVICE_KEY
 * holder can still set it (see the residual note at the mint).
 */
export const GRANT_BINDING_KEYS = Object.freeze(['grant_scope', 'checkpoint_type', 'host_id']);
const TRUSTED_GRANT_SERVICES = new Set(['collector', 'tasks']);

export function isTrustedGrantService(req) {
    const name = req && req.headers ? req.headers['x-service-name'] : undefined;
    return typeof name === 'string' && TRUSTED_GRANT_SERVICES.has(name);
}

export function stripGrantBindingKeys(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    if (!GRANT_BINDING_KEYS.some((k) => k in payload)) return payload;
    const out = { ...payload };
    for (const k of GRANT_BINDING_KEYS) delete out[k];
    return out;
}
