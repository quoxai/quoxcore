/**
 * proxmoxEgressPolicy.js (HYPERION-NEXT P12, VULCAN finding FND_01M84ACSM41ZHF4WM97ZFN3ENW)
 *
 * Egress policy for an ORG-supplied Proxmox connection (vault integration type `proxmox`:
 * base_url / token_id / token_secret / tls_fingerprint). Before this, lib/proxmoxApi.js sent the
 * request (with the org's token) to whatever base_url the vault held, so any org admin could aim the
 * collector at any host (SSRF). Every request to an org connection now passes this policy first.
 *
 * Who it applies to: connections resolved from an org vault credential for a NON-operator caller
 * (proxmoxApi.callerIsOperator false). The instance operator's own connections (vault or env
 * PROXMOX_URL) are instance-owner controlled and are not run through it.
 *
 * Rules (all must pass, any failure is a refusal):
 *   1. https only; no embedded credentials (user:pass@) in the base URL or the request URL.
 *   2. The request host is the base URL host (a request can never be re-aimed at another host).
 *   3. Port: 8006, or exactly the port WRITTEN in the stored base_url. Nothing else (an unwritten
 *      https port means 443, which is refused unless base_url says :443).
 *   4. The monitoring egress deny list (lib/monitoringEgressPolicy.js, quox#1061): loopback,
 *      unspecified, link-local incl. 169.254.169.254 metadata, multicast/reserved, IPv4-mapped forms,
 *      localhost / *.localhost, docker/cloud internal names, Quox compose service names, quox-* names.
 *      RFC1918, CGNAT and ULA stay allowed in general.
 *   5. Instance infra denylist: instance setting PROXMOX_ORG_INFRA_CIDRS, comma-separated IPv4/IPv6
 *      CIDRs (a bare address counts as /32 or /128). An address inside any of them is refused.
 *      DEFAULT WHEN UNSET: the empty list. That is deliberate (no network is hardcoded here), so an
 *      instance that runs its own Proxmox / infra on a LAN MUST set it to that LAN (this instance
 *      does: see .env.example). A malformed value refuses every org connection (fail closed).
 *   6. Per-org exception: it lets that org (and only that org) reach exactly that host:port inside
 *      the infra CIDRs. Exact match on the base URL host (lowercase; IPv6 in brackets, e.g.
 *      "[2001:db8::5]:8006") and the effective port, never a range. It never lifts rules 1 to 4.
 *      Two sources, UNIONED: the env SEED PROXMOX_ORG_INFRA_EXCEPTIONS (JSON {"<orgId>": ["host:port"]},
 *      malformed = no env exceptions) and the instance-admin SETTING in lib/proxmoxEgressExceptionsStore.js
 *      (`quox admin egress exceptions add|remove`). An unreadable store grants nothing (fail closed),
 *      logged and counted (storeErrorCount()).
 *   7. DNS: resolved ONCE, EVERY address checked, refused when resolution fails or returns nothing.
 *      The returned `lookup` pins the connection to the first checked address, so a second
 *      resolution cannot rebind it. The hostname is kept for SNI / Host, so TLS fingerprint pinning
 *      (proxmoxApi.getPveAgent) works exactly as before.
 *
 * Both settings are classification 'operator' in lib/platformCapabilities.js: not org settable (an org
 * admin can never write them, so can never self-exempt), resolved through
 * configResolver.getInstanceSetting (instance scope, then env). Their values are never shown to orgs.
 *
 * THE POLICY ITSELF lives once in services/shared/proxmoxOrgEgress.cjs (FND_01M84BENW7502ADPTHA2A33C5G: auth's
 * integration test uses the same module). This file is the collector's thin wrapper: it reads the two instance
 * settings through configResolver and keeps the exports and behaviour this module always had.
 *
 * A refusal is an Error with code 'egress_refused', a plain reason, noBastionFallback = true (so
 * proxmoxApi.restFallsBack never routes it to the instance Bastion), and never the token or the URL.
 */

'use strict';

/** services/shared sits at ../../shared in the repo and is COPY'd to /app/services-shared in the image. */
function loadShared() {
  const errors = [];
  for (const p of ['../../shared/proxmoxOrgEgress.cjs', '../services-shared/proxmoxOrgEgress.cjs']) {
    try { return require(p); } catch (e) { if (e && e.code === 'MODULE_NOT_FOUND') errors.push(p); else throw e; }
  }
  throw new Error(`proxmoxEgressPolicy: shared module not found (tried ${errors.join(', ')})`);
}
const shared = loadShared();
const { INFRA_CIDRS_KEY, INFRA_EXCEPTIONS_KEY, PVE_DEFAULT_PORT } = shared;

let _storeErrors = 0;
function defaultStoreExceptions(orgId) {
  // Lazy require: the store requires this module for parseHostPort.
  return require('./proxmoxEgressExceptionsStore.js').exceptionsForOrg(orgId);
}
function defaultOnStoreError(err) {
  _storeErrors += 1;
  try { console.error(`[proxmoxEgressPolicy] exceptions store unreadable, treating it as granting nothing (fail closed): ${(err && err.message) || err}`); } catch { /* ignore */ }
}
/** How many policy checks found the exceptions store unreadable (failure accounting, distinct from "no rows"). */
function storeErrorCount() { return _storeErrors; }

function defaultInstanceSetting(key) {
  const r = require('./configResolver.js').getInstanceSetting(key);
  return r && typeof r.value === 'string' ? r.value : '';
}

/**
 * Check one request to an org-supplied Proxmox connection. Reusable by any method (GET today, a
 * later POST path tomorrow): it only looks at where the request goes, never at what it does.
 *
 * @param {{ targetUrl: string, baseUrl: string, orgId: string }} req
 * @param {{ resolver?: { lookup: Function }, instanceSetting?: (key: string) => string,
 *           storeExceptions?: (orgId: string) => string[]|Promise<string[]>, onStoreError?: (err: Error) => void }} [deps]
 * @returns {Promise<{ host: string, port: number, address: string, family: 4|6, addresses: string[], lookup: Function }>}
 * @throws {Error} code 'egress_refused'
 */
async function assertOrgProxmoxEgress(req = {}, deps = {}) {
  const readSetting = deps.instanceSetting || defaultInstanceSetting;
  return shared.assertOrgProxmoxEgress(req, {
    // Getters: read only once the URL checks have passed (same order as before the move).
    cidrs: () => readSetting(INFRA_CIDRS_KEY),
    exceptions: () => readSetting(INFRA_EXCEPTIONS_KEY),
    storeExceptions: deps.storeExceptions || defaultStoreExceptions,
    onStoreError: deps.onStoreError || defaultOnStoreError,
    resolver: deps.resolver,
  });
}

module.exports = {
  assertOrgProxmoxEgress,
  INFRA_CIDRS_KEY,
  INFRA_EXCEPTIONS_KEY,
  PVE_DEFAULT_PORT,
  parseHostPort: shared.parseHostPort,
  envExceptionRows: shared.envExceptionRows,
  isDeniedIp: shared.isDeniedIp,
  isDeniedHostname: shared.isDeniedHostname,
  storeErrorCount,
  _internals: {
    writtenPort: shared._internals.writtenPort,
    parseInfraCidrs: shared._internals.parseInfraCidrs,
    exceptionsFor: shared._internals.exceptionsFor,
  },
};
