/**
 * Integration Health Service
 *
 * Extracted from integrations.js routes — handles connection testing
 * for integration credentials. Vault stores results; this service executes tests.
 *
 * Imports test configuration from the integration type registry.
 */

import { INTEGRATION_TYPES, getTestConfig } from '../config/integrationTypeRegistry.js';
import { validateUrlForSSRF, validateUrlBasic, safeFetch, DEFAULT_TIMEOUT_MS } from '../utils/urlValidation.js';
import { readInstanceConfigValue } from '../lib/instanceConfigOverrides.js';
import { pinnedGet, verifiedGet, PinError } from '../utils/pinnedHttps.js';
import { createRequire } from 'node:module';

// HYPERION-NEXT P12 (VULCAN FND_01M84BENW7502ADPTHA2A33C5G): THE org Proxmox egress policy, shared with the
// collector (services/shared is COPY'd to /app/services/shared in the auth image, ../../shared in the repo).
const { assertOrgProxmoxEgress, INFRA_CIDRS_KEY, INFRA_EXCEPTIONS_KEY } = createRequire(import.meta.url)('../../shared/proxmoxOrgEgress.cjs');

export const PROXMOX_SELF_SIGNED_MESSAGE =
    'Proxmox uses a self-signed certificate: add tls_fingerprint (Proxmox plugin > Connection does this for you)';

// Node/undici codes for "the certificate chain did not verify" (what a stock Proxmox causes).
const TLS_CERT_ERROR_CODES = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED', 'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
]);
function isTlsCertError(err) {
    const code = err && (err.code || (err.cause && err.cause.code));
    return TLS_CERT_ERROR_CODES.has(code);
}

/**
 * Whether LAN (RFC1918) targets are permitted for this integration type.
 * Owner-approved 2026-09-06 (VAULT-INTEG): true ONLY when BOTH hold:
 *  - the registry entry declares lanAllowed: true (self-hosted-by-nature
 *    types: uptime_kuma, mikrotik_routeros, proxmox, grafana, wazuh,
 *    home_assistant), AND
 *  - the operator enabled the instance gate `allow_lan_integration_targets`
 *    in instance_config (default absent = OFF, today's behaviour).
 * Loopback and link-local stay blocked unconditionally either way; see the
 * security note on isBlockedHostname in utils/urlValidation.js.
 * @param {string} integrationType
 * @returns {boolean}
 */
export function lanTargetsAllowed(integrationType) {
    const type = INTEGRATION_TYPES[integrationType];
    if (!type || type.lanAllowed !== true) return false;
    const gate = readInstanceConfigValue('allow_lan_integration_targets');
    return gate === 'true' || gate === '1' || gate === true;
}

/**
 * HYPERION-NEXT P12: auth's read of the two instance settings the org Proxmox egress policy needs
 * (PROXMOX_ORG_INFRA_CIDRS, PROXMOX_ORG_INFRA_EXCEPTIONS): instance_config first, then env (the same order
 * as the collector's configResolver.getInstanceSetting, instance scope then env).
 */
export function proxmoxEgressInstanceSetting(key) {
    const v = readInstanceConfigValue(key);
    if (typeof v === 'string' && v.trim()) return v;
    return process.env[key] || '';
}

/**
 * HYPERION-NEXT P12: is orgId the instance operator org (instance_config fleet.operator_org_id, the same key
 * auth's agents/setup routes and the collector's fleetOperatorOrg use)? No operator org configured, or the
 * DB unreadable = false: every org is a non-operator (fail closed).
 */
export function isInstanceOperatorOrg(orgId) {
    if (!orgId) return false;
    const op = readInstanceConfigValue('fleet.operator_org_id');
    return !!op && String(op) === String(orgId);
}

/**
 * HYPERION-NEXT P12 (owner rule: no env-only switches): the instance-admin SETTING half of the per-org infra egress
 * exceptions (`quox admin egress exceptions add|remove`) lives in the COLLECTOR's store. Auth's vault test reads one
 * org's stored entries over the existing service-key pattern (GET /api/internal/proxmox-egress/exceptions on the
 * collector, requireInstanceServiceKey: no JWT, no dev passthrough), so no new unauthenticated path. The env seed
 * PROXMOX_ORG_INFRA_EXCEPTIONS is still read locally (proxmoxEgressInstanceSetting) and unioned by the shared policy.
 * FAILS CLOSED: no service key, an unreachable collector, a non-200 or an unreadable answer = this read throws, the
 * shared policy treats the store as granting nothing, and the failure is logged and counted.
 */
let _proxmoxStoreReadErrors = 0;
export function proxmoxExceptionStoreErrorCount() { return _proxmoxStoreReadErrors; }

export async function fetchProxmoxStoreExceptions(orgId, deps = {}) {
    const env = deps.env || process.env;
    const key = env.INTERNAL_SERVICE_KEY || '';
    if (!key) throw new Error('INTERNAL_SERVICE_KEY is not set, so the exceptions setting cannot be read');
    const base = env.COLLECTOR_URL || env.QUOX_COLLECTOR_URL || 'http://collector:9848';
    const res = await (deps.fetchImpl || fetch)(`${base}/api/internal/proxmox-egress/exceptions?org_id=${encodeURIComponent(orgId)}`, {
        headers: { 'x-service-key': key, Accept: 'application/json' },
        signal: AbortSignal.timeout(4000),
    });
    if (res.status !== 200) throw new Error(`the collector answered HTTP ${res.status}`);
    const body = await res.json();
    if (!body || body.org_id !== orgId || !Array.isArray(body.entries)) throw new Error('the collector answer is not an exceptions list');
    return body.entries;
}

function onProxmoxStoreError(err) {
    _proxmoxStoreReadErrors += 1;
    console.error(`[integrationHealth] Proxmox egress exceptions setting unreadable, treating it as granting nothing (fail closed): ${(err && err.message) || err}`);
}

function egressRefusal(message) {
    return { success: false, result_kind: 'live', error_code: 'egress_refused', error: message };
}

/** Run the shared org Proxmox egress policy; resolves to the policy result, or to a refusal result. */
async function checkProxmoxOrgEgress(url, credentials, deps) {
    try {
        return {
            egress: await assertOrgProxmoxEgress({ targetUrl: url, baseUrl: credentials && credentials.base_url, orgId: deps.orgId }, {
                cidrs: () => (deps.instanceSetting || proxmoxEgressInstanceSetting)(INFRA_CIDRS_KEY),
                exceptions: () => (deps.instanceSetting || proxmoxEgressInstanceSetting)(INFRA_EXCEPTIONS_KEY),
                storeExceptions: (orgId) => (deps.storeExceptions || fetchProxmoxStoreExceptions)(orgId),
                onStoreError: (err) => { onProxmoxStoreError(err); if (typeof deps.onStoreError === 'function') deps.onStoreError(err); },
                resolver: deps.resolver,
            }),
        };
    } catch (err) {
        return { refusal: egressRefusal(err && err.code === 'egress_refused' ? err.message : 'Proxmox connection refused by the egress policy: the target could not be checked') };
    }
}

/**
 * HYPERION-NEXT P13: may the vault store this base_url for an org's OWN QuoxBastion (type `bastion`)?
 * A per-org Bastion normally lives on the org's private network, and the generic SSRF check refuses every
 * private address for a non-lanAllowed type, so no org could store one (found driving the binding live,
 * 2026-11-28: https://<RFC1918>:9850 -> 400). The rule here is the one the collector's bastion client
 * already enforces on EVERY call (lib/fleetBastion/client.js -> the shared org egress policy): the vault
 * admits a private bastion URL exactly when that policy would let the org connect to it. So:
 *   - validateUrlBasic(allowPrivate) first: loopback, link-local, metadata, bad schemes stay refused;
 *   - then the org egress policy (services/shared/proxmoxOrgEgress.cjs): https only, the written port, the
 *     deny list, and the instance infra CIDRs refused unless the instance admin excepted that exact
 *     org + host:port (env seed or `quox admin egress exceptions`, store unreadable = no exception);
 *   - any other type: not this path (returns the generic answer unchanged).
 * Returns { valid: true } or { valid: false, error } (the error never carries a credential).
 */
export async function bastionBaseUrlCheck(integrationType, baseUrl, orgId, deps = {}) {
    if (integrationType !== 'bastion') return { valid: false, error: 'not a bastion credential' };
    if (!orgId) return { valid: false, error: 'Access to internal/private networks is not allowed' };
    const basic = validateUrlBasic(baseUrl, { allowPrivate: true });
    if (!basic.valid) return { valid: false, error: basic.error };
    const checked = await checkProxmoxOrgEgress(baseUrl, { base_url: baseUrl }, { ...deps, orgId });
    if (checked.refusal) return { valid: false, error: checked.refusal.error };
    return { valid: true };
}

/**
 * HYPERION-NEXT P12: the request half of the vault test for a non-operator org's Proxmox credential. It
 * connects to the address the policy checked (pinned lookup, no second resolution), never follows a
 * redirect, and no result ever carries the token.
 */
async function testProxmoxOrgPinnedRequest(url, credentials, authHeaders, egress, deps) {
    const headers = { ...authHeaders, Accept: 'application/json' };
    const fingerprint = credentials && credentials.tls_fingerprint;
    try {
        const { status, body } = fingerprint
            ? await (deps.pinnedGet || pinnedGet)(url, headers, fingerprint, { timeoutMs: DEFAULT_TIMEOUT_MS, lookup: egress.lookup })
            : await (deps.verifiedGet || verifiedGet)(url, headers, { timeoutMs: DEFAULT_TIMEOUT_MS, lookup: egress.lookup });
        if (status >= 300 && status < 400) {
            return egressRefusal(`Proxmox connection refused by the egress policy: the host answered a redirect (HTTP ${status}), which is never followed`);
        }
        return proxmoxResult(status, body);
    } catch (err) {
        if (err instanceof PinError && err.code === 'tls_fingerprint_mismatch') return { success: false, result_kind: 'live', error: PIN_MISMATCH_MESSAGE };
        if (err instanceof PinError) return { success: false, result_kind: 'live', error: err.message };
        if (isTlsCertError(err)) return { success: false, result_kind: 'live', error: PROXMOX_SELF_SIGNED_MESSAGE };
        return { success: false, result_kind: 'live', error: `Request failed: ${(err && err.code) || 'network error'}` };
    }
}

function storedPrivateOriginMatches(integrationType, url, stored) {
    if (integrationType !== 'ollama' || typeof stored !== 'string' || !stored) return false;
    try {
        const o = new URL(url).origin;
        if (new URL(stored).origin !== o) return false;
        return validateUrlBasic(o, { allowPrivate: true }).valid;
    } catch { return false; }
}

/**
 * Test a connection for an integration credential.
 *
 * @param {string} integrationType - The integration type ID (e.g., 'openai', 'slack')
 * @param {Object} credentials - The decrypted credential fields
 * @param {string|null} endpointUrl - Optional override endpoint URL
 * @returns {Promise<{success: boolean, error?: string, message?: string, result_kind?: 'live'|'format_check'}>}
 *   result_kind is set on every path that actually resolves a type
 *   ('live' for a real network probe, 'format_check' for a shape-only
 *   validateCredentials() check) so callers never have to infer test depth
 *   from message text. It is omitted for the two error paths above type
 *   resolution (unknown type / no test endpoint at all) since there was
 *   nothing to classify.
 */
export async function testConnection(integrationType, credentials, endpointUrl = null, deps = {}) {
    const type = INTEGRATION_TYPES[integrationType];
    if (!type) {
        return { success: false, error: 'Unknown integration type' };
    }

    // HYPERION-NEXT P12 (VULCAN on 41db864de): FAIL CLOSED. An org Proxmox token is only ever tested for a
    // named org (the operator org included); a call with no orgId is refused before any request.
    if (integrationType === 'proxmox' && (deps.orgId === undefined || deps.orgId === null || deps.orgId === '')) {
        return { ...egressRefusal('Proxmox connection refused by the egress policy: no organisation was named for this test'), reason: 'org_required' };
    }

    try {
        // If type has a validateCredentials function and no testEndpoint, use validation only
        if (type.validateCredentials && !type.testEndpoint) {
            const validation = type.validateCredentials(credentials);
            if (validation.valid) {
                // VAULT-INTEG P8: result_kind distinguishes this from a real
                // network probe so callers (routes, UI) never have to infer
                // "was this actually tested?" from message string content.
                return { success: true, result_kind: 'format_check', message: 'Credentials validated (format check only)' };
            } else {
                return { success: false, result_kind: 'format_check', error: validation.error };
            }
        }

        let url;
        if (typeof type.testEndpoint === 'function') {
            url = type.testEndpoint(credentials);
        } else if (type.testEndpoint) {
            // For relative URLs (like n8n), prepend base_url
            if (type.testEndpoint.startsWith('/')) {
                const baseUrl = credentials.base_url || endpointUrl;
                if (!baseUrl) {
                    return { success: false, result_kind: 'live', error: 'Base URL required for test' };
                }
                url = baseUrl.replace(/\/$/, '') + type.testEndpoint;
            } else {
                url = type.testEndpoint;
            }
        } else if (endpointUrl) {
            url = endpointUrl;
        } else {
            return { success: false, error: 'No test endpoint configured' };
        }

        // Add query params if needed
        if (type.testParams) {
            const params = new URLSearchParams(type.testParams(credentials));
            url += (url.includes('?') ? '&' : '?') + params.toString();
        }

        // HYPERION-NEXT P12 (FND_01M84BENW7502ADPTHA2A33C5G): an ORG's Proxmox token goes to an ORG-supplied
        // URL, so a non-operator org runs the shared org Proxmox egress policy FIRST (before the SSRF check
        // below and before any request). Applies whenever the caller names the org (every vault route does).
        const proxmoxOrgEgress = integrationType === 'proxmox'
            && !(deps.isOperatorOrg || isInstanceOperatorOrg)(deps.orgId);
        let proxmoxEgress = null;
        if (proxmoxOrgEgress) {
            const checked = await checkProxmoxOrgEgress(url, credentials, deps);
            if (checked.refusal) return checked.refusal;
            proxmoxEgress = checked.egress;
        }

        // SSRF Protection: Validate URL before making request.
        // allowPrivate is computed per type x instance gate (lanTargetsAllowed);
        // for every non-lanAllowed type this is byte-for-byte the old behaviour.
        // #1327: a SAVED ollama integration also honours the per-origin allowance an org admin
        // confirmed at save time (deps.storedPrivateOrigin, passed only by the saved-integration
        // test route): exactly that origin, literal RFC1918/CGNAT only (metadata, loopback and
        // link-local never qualify), no new origins.
        const ssrfOpts = { allowPrivate: lanTargetsAllowed(integrationType) || storedPrivateOriginMatches(integrationType, url, deps.storedPrivateOrigin) };
        const urlValidation = await (deps.validateUrlForSSRF || validateUrlForSSRF)(url, ssrfOpts);
        if (!urlValidation.valid) {
            return { success: false, error: urlValidation.error };
        }

        if (proxmoxEgress) {
            return await testProxmoxOrgPinnedRequest(url, credentials, type.testHeaders(credentials), proxmoxEgress, deps);
        }

        // Proxmox ships a self-signed certificate, so the verifying fetch below can
        // never succeed against a stock install. With a tls_fingerprint we accept the
        // certificate only when it matches the pin (auth is held back until it does).
        if (integrationType === 'proxmox' && credentials && credentials.tls_fingerprint) {
            return await testProxmoxPinned(url, type.testHeaders(credentials), credentials.tls_fingerprint, deps);
        }

        const options = {
            method: type.testMethod || 'GET',
            headers: {
                ...type.testHeaders(credentials),
                'Accept': 'application/json'
            }
        };

        if (type.testBody && type.testMethod === 'POST') {
            // testBody can be a function (for dynamic body) or an object
            const body = typeof type.testBody === 'function' ? type.testBody(credentials) : type.testBody;
            // If body is already a string (e.g., URLSearchParams), use as-is
            options.body = typeof body === 'string' ? body : JSON.stringify(body);
            if (!options.headers['Content-Type']) {
                options.headers['Content-Type'] = 'application/json';
            }
        }

        // Use safeFetch with timeout protection instead of plain fetch
        const response = await (deps.safeFetch || safeFetch)(url, options, DEFAULT_TIMEOUT_MS, 0, ssrfOpts);

        if (response.ok || response.status === 200 || response.status === 201) {
            return { success: true, result_kind: 'live' };
        }

        const text = await response.text();
        let errorMessage = `HTTP ${response.status}`;
        try {
            const json = JSON.parse(text);
            errorMessage = json.error?.message || json.message || json.error || errorMessage;
        } catch {
            if (text.length < 200) {
                errorMessage = text || errorMessage;
            }
        }

        return { success: false, result_kind: 'live', error: errorMessage };
    } catch (err) {
        // A stock Proxmox fails certificate verification before the token is checked.
        // Say so, instead of the opaque "fetch failed".
        if (integrationType === 'proxmox' && isTlsCertError(err)) {
            return { success: false, result_kind: 'live', error: PROXMOX_SELF_SIGNED_MESSAGE };
        }
        return { success: false, error: err.message };
    }
}

const PIN_MISMATCH_MESSAGE = 'The certificate on that Proxmox host does not match the saved tls_fingerprint. If the certificate was renewed, run Proxmox plugin > Connection again.';

function proxmoxResult(status, body) {
    if (status >= 200 && status < 300) return { success: true, result_kind: 'live' };
    let msg = `HTTP ${status}`;
    try {
        const j = JSON.parse(body);
        msg = j.message || (typeof j.errors === 'string' ? j.errors : null) || msg;
    } catch { /* keep HTTP status */ }
    if (status === 401) msg = 'Proxmox rejected the API token (HTTP 401): check the token id and secret';
    return { success: false, result_kind: 'live', error: msg };
}

async function testProxmoxPinned(url, authHeaders, fingerprint, deps = {}) {
    try {
        const get = deps.pinnedGet || pinnedGet;
        const { status, body } = await get(url, { ...authHeaders, Accept: 'application/json' }, fingerprint, { timeoutMs: DEFAULT_TIMEOUT_MS });
        return proxmoxResult(status, body);
    } catch (err) {
        if (err instanceof PinError && err.code === 'tls_fingerprint_mismatch') {
            return { success: false, result_kind: 'live', error: PIN_MISMATCH_MESSAGE };
        }
        if (err instanceof PinError) return { success: false, result_kind: 'live', error: err.message };
        return { success: false, error: err.message };
    }
}
