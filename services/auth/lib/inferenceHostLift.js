/**
 * quox#2293: who may lift a local inference host's watch-only flags through the vault.
 *
 * read_only and no_auto_route on an ollama / lmstudio / vllm credential keep a host watch-only. Lifting one
 * (a stored true becoming anything but true) is the collector's job, behind PUT /api/v1/llama/hosts/:id/flags,
 * which checks the org role and the protected-host list first. The vault PUT and rotate therefore allow a lift
 * only from a signed-in org owner or admin whose request carries the internal service key, which only that
 * collector route sends. Setting a flag true, or leaving it as it is, is never gated.
 */

export const INFERENCE_HOST_TYPES = Object.freeze(['ollama', 'lmstudio', 'vllm']);
export const WATCH_ONLY_FLAGS = Object.freeze(['read_only', 'no_auto_route']);
const ADMIN_ROLES = new Set(['owner', 'admin']);

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** The watch-only flags stored true that `next` would no longer hold true. [] for other types. */
export function liftedWatchOnlyFlags(integrationType, stored, next) {
    if (!INFERENCE_HOST_TYPES.includes(integrationType) || !isObj(stored)) return [];
    const after = isObj(next) ? next : {};
    return WATCH_ONLY_FLAGS.filter((f) => stored[f] === true && after[f] !== true);
}

/** Rotation replaces the credential: keep the stored flags the new credentials leave out. Never mutates. */
export function carryWatchOnlyFlags(integrationType, stored, next) {
    if (!INFERENCE_HOST_TYPES.includes(integrationType) || !isObj(stored) || !isObj(next)) return next;
    const out = { ...next };
    for (const f of WATCH_ONLY_FLAGS) {
        if (!(f in out) && f in stored) out[f] = stored[f];
    }
    return out;
}

/** -> { allowed: true } or { allowed: false, reason }. */
export function authorizeWatchOnlyLift({ lifted, viaFlagsRoute, nonHuman, role }) {
    if (!Array.isArray(lifted) || lifted.length === 0) return { allowed: true };
    if (nonHuman) return { allowed: false, reason: 'human_required' };
    if (!viaFlagsRoute) return { allowed: false, reason: 'flags_route_required' };
    if (!ADMIN_ROLES.has(role)) return { allowed: false, reason: 'org_admin_required' };
    return { allowed: true };
}
