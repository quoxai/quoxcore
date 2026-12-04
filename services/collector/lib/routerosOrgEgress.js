'use strict';
/**
 * routerosOrgEgress.js (HYPERION-NEXT P12, VULCAN finding FND_01M8F5VFZS409P06GRC71FPVQM)
 *
 * The RouterOS twin of the org Proxmox egress fix (FND_01M84BENW7502ADPTHA2A33C5G). A human org admin of ANY
 * org can set that org's RouterOS host (lib/routerosConfigRoutes.js) and TLS pin (lib/routerosTlsPinRoutes.js),
 * and lib/routerosProxyGuard.js allows every RFC1918 address on purpose. So a tenant could aim the collector at
 * the operator's own infra TLS ports: a pin mismatch named the certificate that answered, and
 * `quox router trust --show` returned it by design. No credential left (the pin is checked before any bytes),
 * but it was a port and certificate-identity oracle.
 *
 * Now, for a caller that is NOT the instance operator (lib/operatorOnlyTools.js instanceOperatorVerdict, the
 * predicate the Proxmox path uses; the operator org and instance admins are unchanged):
 *   1. The RouterOS host:port runs through THE org egress policy (services/shared/proxmoxOrgEgress.cjs via the
 *      collector wrapper lib/proxmoxEgressPolicy.js, not a fork): infra CIDRs in PROXMOX_ORG_INFRA_CIDRS are
 *      refused unless PROXMOX_ORG_INFRA_EXCEPTIONS grants that org that exact host:port (port defaults to 443).
 *      It runs at config set (nothing is saved), before every RouterOS call, and before the trust --show probe.
 *      The socket is pinned to the checked address (no DNS rebinding).
 *   2. A pin mismatch says only that the identity did not match the pin (transport redactSeen), never the seen
 *      digests; the server-side log keeps the full detail.
 * Fail closed: no org, a verdict that cannot be confirmed, or a verdict that throws is a refusal, never the
 * operator path. A verdict of 'unconfigured' (no operator org set, caller not an instance admin) is a tenant:
 * the policy applies.
 */

const net = require('net');

const EGRESS_CODE = 'ROUTER_EGRESS_REFUSED';
const UNCONFIRMED_CODE = 'ROUTER_OPERATOR_UNCONFIRMED';
const ROUTEROS_DEFAULT_PORT = 443;

function refusal(status, code, error) {
  return { ok: false, status, refusal: { success: false, code, error, status } };
}

function normPort(port) {
  return port === undefined || port === null || port === '' ? ROUTEROS_DEFAULT_PORT : Number(port);
}

function bareHost(host) {
  return String(host).trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/**
 * @param {{ operatorVerdict?: Function, instanceSetting?: (key: string) => string, resolver?: object, log?: object }} [deps]
 */
function createRouterosOrgEgress(deps = {}) {
  const operatorVerdict = deps.operatorVerdict || ((ctx) => require('./operatorOnlyTools.js').instanceOperatorVerdict(ctx));
  const log = deps.log || console;

  /**
   * @param {{ host: string, port?: number, orgId: string, userId?: string }} req
   * @returns {Promise<{ok: true, operator: true, host: string, port: number}
   *   | {ok: true, operator: false, host: string, port: number, address: string, lookup: Function}
   *   | {ok: false, status: number, refusal: object}>}
   */
  async function check({ host, port, orgId, userId } = {}) {
    if (!orgId) return refusal(403, UNCONFIRMED_CODE, 'the calling organisation could not be established, so the router was not contacted.');
    let v;
    try { v = await operatorVerdict({ orgId, userId }); } catch { v = { verdict: 'unconfirmed' }; }
    const verdict = v && v.verdict;
    if (verdict === 'operator') return { ok: true, operator: true, host: typeof host === 'string' ? bareHost(host) : '', port: normPort(port) };
    if (verdict !== 'not_operator' && verdict !== 'unconfigured') {
      log.error(`[SECURITY] RouterOS egress for org=${orgId} refused: the operator verdict could not be confirmed (${verdict || 'none'}). Nothing was sent.`);
      return refusal(503, UNCONFIRMED_CODE, 'could not confirm whether this organisation is the instance operator, so the router was not contacted.');
    }

    if (typeof host !== 'string' || !host.trim()) return refusal(400, EGRESS_CODE, 'RouterOS connection refused by the egress policy: router host is required');
    const p = normPort(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return refusal(400, EGRESS_CODE, 'RouterOS connection refused by the egress policy: the router port is not valid');
    const bare = bareHost(host);
    const literal = net.isIPv6(bare) ? `[${bare}]` : bare;
    const url = `https://${literal}:${p}/`;

    let result;
    try {
      // The host must survive URL parsing unchanged: what is checked is exactly what is dialled.
      const parsed = new URL(url);
      if (parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase() !== bare || parsed.username || parsed.password
        || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        return refusal(400, EGRESS_CODE, 'RouterOS connection refused by the egress policy: the router host must be a plain hostname or address');
      }
      const policy = require('./proxmoxEgressPolicy.js');
      result = await policy.assertOrgProxmoxEgress({ targetUrl: url, baseUrl: url, orgId },
        { resolver: deps.resolver, instanceSetting: deps.instanceSetting });
    } catch (e) {
      const reason = e && e.code === 'egress_refused' ? e.reason : 'the router host is not a valid address';
      log.error(`[SECURITY] RouterOS egress for org=${orgId} to ${bare}:${p} refused: ${reason}. Nothing was sent.`);
      return refusal(400, EGRESS_CODE, `RouterOS connection refused by the egress policy: ${reason}`);
    }
    return { ok: true, operator: false, host: bare, port: p, address: result.address, lookup: result.lookup };
  }

  return { check };
}

/**
 * The guard server.js performRouterosRequest() runs first: the request args must carry `orgEgress`, a PASSING
 * check() result for exactly this host:port (the route ran check() with the caller's org and user). Anything
 * else is a refusal and nothing is dialled, so a future caller that forgets the check fails closed.
 * @returns {null|object} null = go on; otherwise the refusal to return
 */
function routerosEgressUnchecked(args) {
  const e = args && args.orgEgress;
  const port = args && args.port ? Number(args.port) : ROUTEROS_DEFAULT_PORT;
  if (!e || e.ok !== true || typeof args.host !== 'string' || e.host !== bareHost(args.host) || e.port !== port) {
    return { success: false, code: EGRESS_CODE, status: 400, error: 'RouterOS connection refused: the router host was not checked against the egress policy for this call; nothing was sent.' };
  }
  return null;
}

module.exports = { createRouterosOrgEgress, routerosEgressUnchecked, EGRESS_CODE, UNCONFIRMED_CODE, ROUTEROS_DEFAULT_PORT };
