'use strict';
/**
 * POST /api/v1/monitoring/test (WAZ 2026-11-24, FND_01M85E0V4Q2R4P5XCQAWE78MCW).
 *
 * Before: the collector fetched a caller-supplied URL (plus a health path) with TLS verification off and returned the
 * parsed JSON body, so a signed-in operator-org user could read anything the collector can reach (loopback services,
 * docker networks, cloud metadata). Now:
 *  - WHO: anonymous 401, another org 403 (refuseUnlessOperatorUser, unchanged). An INSTANCE ADMIN (same check as
 *    requireInstanceAdminMw) may test any URL. An operator-org member who is not an instance admin may only test the
 *    URL the monitoring config currently holds for that service (exact match after trimming trailing slashes): that is
 *    what UptimeKumaView / ProxmoxView / PrometheusView send.
 *  - EGRESS, admins included: http/https only, no '?' or '#' in the URL (the health path is appended), then
 *    monitoringEgressPolicy.assertOrgMonitoringUrlSafe (loopback, unspecified, link-local incl. 169.254.169.254,
 *    multicast, localhost, Quox compose service names, quox-* names; DNS resolved once and EVERY address checked),
 *    then agentFetchEgressPolicy.alwaysDeniedIpReason on every address (Docker bridge 172.16.0.0/12 and every subnet
 *    on the collector's own interfaces). Private LAN ranges (10/8, the RFC1918 /16, CGNAT, ULA) stay allowed: operator
 *    monitoring lives there. The connection is pinned to the checked address (custom lookup), so a second DNS answer
 *    cannot rebind it. Redirects are not followed. Refused => 400 with a reason, nothing fetched.
 *  - The fetched body is NEVER returned: {success, reachable, status, needsAuth, error}. The read is capped at 64 KB.
 *  - TLS verification is ON; off only when the request says selfSigned:true AND the caller is an instance admin, or an
 *    operator member testing the SAVED url (the only url a non-admin can reach here). The Proxmox API-token header is
 *    sent only for an instance admin.
 */

const KUMA_SLUG_RE = /^[a-z0-9-]{1,64}$/;
const TIMEOUT_MS = 8000;
const MAX_BYTES = 64 * 1024;

const HEALTH_PATHS = {
  grafana: '/api/health',
  prometheus: '/api/v1/status/buildinfo',
  'uptime-kuma': '/api/entry-page',
  proxmox: '/api2/json/version',
};

const trimSlash = (u) => String(u || '').trim().replace(/\/+$/, '');
const shortErr = (e) => String((e && (e.code || e.message)) || 'request failed').slice(0, 120);

/** Every reason this URL may not be fetched, checked before any connection. Returns {ips} or throws {reason}. */
async function checkEgress(rawUrl, deps = {}) {
  const s = String(rawUrl || '').trim();
  if (s.includes('?') || s.includes('#')) throw Object.assign(new Error('url must not contain a query string or fragment'), { refused: true });
  let u;
  try { u = new URL(s); } catch { throw Object.assign(new Error('not a valid URL'), { refused: true }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error('only http or https is allowed'), { refused: true });
  let ips;
  try {
    ({ ips } = await require('./monitoringEgressPolicy.js').assertOrgMonitoringUrlSafe(s, { resolver: deps.resolver }));
  } catch (e) { throw Object.assign(new Error(e.message), { refused: true }); }
  const { alwaysDeniedIpReason, interfaceCidrs } = require('./agentFetchEgressPolicy.js');
  const own = interfaceCidrs(deps.networkInterfaces || undefined);
  for (const ip of ips) {
    const why = alwaysDeniedIpReason(ip, own);
    if (why) throw Object.assign(new Error(`blocked: ${why}`), { refused: true });
  }
  return { ips };
}

/** One GET pinned to `ip`, never following redirects, body drained up to maxBytes then aborted. Resolves {status}. */
function pinnedGet(targetUrl, ip, opts, deps = {}) {
  const isHttps = targetUrl.startsWith('https:');
  const request = deps.request || (isHttps ? require('https') : require('http')).request;
  const net = require('net');
  const family = net.isIP(ip) || 4;
  const lookup = (_host, o, cb) => {
    const callback = typeof o === 'function' ? o : cb;
    if (o && typeof o === 'object' && o.all) return callback(null, [{ address: ip, family }]);
    return callback(null, ip, family);
  };
  const reqOpts = { method: 'GET', headers: { ...(opts.headers || {}) }, lookup, timeout: opts.timeoutMs || TIMEOUT_MS };
  if (isHttps) reqOpts.rejectUnauthorized = opts.rejectUnauthorized !== false;
  const maxBytes = opts.maxBytes || MAX_BYTES;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    let req;
    const timer = setTimeout(() => { try { req && req.destroy(); } catch { /* ignore */ } finish(reject, new Error('Connection timed out')); }, opts.timeoutMs || TIMEOUT_MS);
    req = request(targetUrl, reqOpts, (resp) => {
      const status = resp.statusCode;
      let seen = 0;
      resp.on('data', (c) => {
        seen += c.length;
        if (seen > maxBytes) {
          try { resp.destroy(); } catch { /* ignore */ }
          try { req.destroy(); } catch { /* ignore */ }
          finish(resolve, { status, truncated: true });
        }
      });
      resp.on('end', () => finish(resolve, { status }));
      resp.on('close', () => finish(resolve, { status }));
      resp.on('error', (e) => finish(reject, e));
    });
    req.on('error', (e) => finish(reject, e));
    req.on('timeout', () => { try { req.destroy(); } catch { /* ignore */ } finish(reject, new Error('Connection timed out')); });
    if (typeof req.end === 'function') req.end();
  });
}

/**
 * deps: { checkInstanceAdmin(req) -> 'yes'|'no'|'unavailable', savedUrlFor(service) -> string,
 *         isMonitoringOperatorOrg?, resolver?, networkInterfaces?, request? }
 */
async function handleMonitoringTest(req, res, deps = {}) {
  const { refuseUnlessOperatorUser } = require('./monitoringCacheRoute.js');
  if (await refuseUnlessOperatorUser(req, res, { isMonitoringOperatorOrg: deps.isMonitoringOperatorOrg })) return;
  const body = req.body || {};
  const { url, service } = body;
  if (!url || typeof url !== 'string') return res.status(400).json({ success: false, error: 'url is required' });

  let healthPath = HEALTH_PATHS[service] || '/health';
  if (body.statusPageSlug != null && service === 'uptime-kuma') {
    if (typeof body.statusPageSlug !== 'string' || !KUMA_SLUG_RE.test(body.statusPageSlug)) {
      return res.status(400).json({ success: false, error: 'invalid status page slug' });
    }
    healthPath = `/api/status-page/${body.statusPageSlug}`;
  }

  let admin = false;
  try { admin = (await deps.checkInstanceAdmin(req)) === 'yes'; } catch { admin = false; }
  if (!admin) {
    let saved = '';
    try { saved = trimSlash(deps.savedUrlFor ? deps.savedUrlFor(service) : ''); } catch { saved = ''; }
    if (!saved || saved !== trimSlash(url)) {
      return res.status(403).json({ success: false, error: 'url_not_saved', message: 'Only an instance admin can test a URL that is not the saved monitoring URL for this service.' });
    }
  }

  let ips;
  try {
    ({ ips } = await checkEgress(url, deps));
  } catch (e) {
    return res.status(400).json({ success: false, reachable: false, error: `refused: ${String(e.message).slice(0, 160)}` });
  }

  const targetUrl = `${trimSlash(url)}${healthPath}`;
  const headers = {};
  if (admin && service === 'proxmox' && typeof body.token === 'string' && body.token) {
    headers.Authorization = `PVEAPIToken=${body.token}`;
  }
  // A non-admin only reaches here with the SAVED url (403 above), so selfSigned is scoped to that url for them.
  const rejectUnauthorized = body.selfSigned !== true;
  try {
    const { status } = await pinnedGet(targetUrl, ips[0], { headers, rejectUnauthorized, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES }, deps);
    if (status === 401) return res.json({ success: true, reachable: true, status, needsAuth: true });
    if (status >= 400) return res.json({ success: false, reachable: true, status, needsAuth: false, error: `HTTP ${status}` });
    return res.json({ success: true, reachable: true, status, needsAuth: false });
  } catch (e) {
    return res.json({ success: false, reachable: false, status: null, needsAuth: false, error: shortErr(e) });
  }
}

module.exports = { handleMonitoringTest, checkEgress, pinnedGet, KUMA_SLUG_RE, MAX_BYTES, TIMEOUT_MS };

/**
 * GET /api/v1/monitoring/uptime-kuma/status/:slug (FND_01M85E1K411MN250D2BB9CSDEV): the slug goes into the upstream
 * path and the cache key, so it must be a plain Kuma slug. Returns null to proceed, or sends 400 and returns true.
 */
function refuseBadKumaSlug(req, res) {
  const slug = req && req.params ? req.params.slug : undefined;
  if (typeof slug === 'string' && KUMA_SLUG_RE.test(slug)) return null;
  res.status(400).json({ success: false, error: 'invalid status page slug' });
  return true;
}

module.exports.refuseBadKumaSlug = refuseBadKumaSlug;
