/**
 * Uptime Kuma coverage audit (NQ-KUMA P6): "you have 14 hosts, 9 are watched".
 *
 * Inventory of what SHOULD be watched, from sources that already exist:
 *   - managed fleet hosts: lib/agentTools.js getFleetRegistryLocal() (the Bastion fleet registry,
 *     the same read kumaDiagnose.js uses). The registry is instance-wide and belongs to the instance
 *     operator (VULCAN FND_01M78B1G9NBXC0RA8A6SSPMJK3): only a caller operatorOnlyTools.instanceFleetRefusal
 *     admits (the operator org or an instance admin) gets these hosts and the install URL; every other
 *     org's inventory is its own verified domains.
 *   - org domains: the auth service's verified_domains table (services/auth/utils/domainVerification.js,
 *     `quox domain list`), read through GET /api/internal/orgs/:orgId/domains (services/auth/routes/
 *     internal-instance.js). Only VERIFIED domains count: an unverified claim is not ownership.
 *   - the instance's own Quox URL: COLLECTOR_PUBLIC_URL / COLLECTOR_LAN_URL (lib/collectorUrls.js).
 * Current monitors come from the P2 read path (kumaRead 'list'). Nothing here resolves DNS.
 *
 * proposeMissing NEVER adds directly: each chosen item goes through kumaWrite('add'), i.e. the
 * kuma_monitor_add approval gate, so a human approves every monitor. Dry-run is the default.
 */

'use strict';

const { kumaRead, kumaWrite } = require('./kumaMonitors');

const MAX_PROPOSALS = 20;
const ADDR_MAX = 253;
const DEFAULT_HTTP_INTERVAL = 300;
const DEFAULT_HOST_INTERVAL = 60;

let _audit = () => {};
function setAuditFn(fn) { if (typeof fn === 'function') _audit = fn; }

/** lowercase, strip scheme, userinfo, path/query, port and trailing dot. Returns '' when nothing usable. */
function normHost(input) {
  if (typeof input !== 'string') return '';
  let s = input.trim().toLowerCase();
  if (!s || s.length > 2048) return '';
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  s = s.split(/[/?#]/)[0];
  s = s.replace(/^[^@]*@/, '');
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    s = end > 0 ? s.slice(1, end) : s.slice(1);
  } else if ((s.match(/:/g) || []).length === 1) {
    s = s.split(':')[0];
  }
  s = s.replace(/\.+$/, '');
  if (!s || s.length > ADDR_MAX || /[\s,]/.test(s)) return '';
  return s;
}

/** The host a monitor actually checks (url host for http/keyword, hostname for the rest). */
function monitorHost(m) {
  if (!m) return '';
  const fromUrl = normHost(m.url || '');
  const fromHost = normHost(m.hostname || '');
  return m.type === 'http' || m.type === 'keyword' ? (fromUrl || fromHost) : (fromHost || fromUrl);
}

/**
 * Why an inventory address can never be monitored (a placeholder or a local-only address), or null.
 * Inventory data is wrong here, not the monitoring: never suggest "ping 0.0.0.0".
 */
function badAddressReason(address) {
  const h = normHost(typeof address === 'string' ? address : '');
  if (!h) return 'empty address';
  if (h === '0.0.0.0') return 'unspecified address 0.0.0.0';
  if (h === '::' || /^(0{1,4}:){7}0{1,4}$/.test(h)) return 'unspecified address ::';
  if (/^127(\.\d{1,3}){3}$/.test(h)) return 'loopback address (127.0.0.0/8)';
  if (h === '::1' || /^(0{1,4}:){7}0*1$/.test(h)) return 'loopback address ::1';
  if (/^169\.254(\.\d{1,3}){2}$/.test(h)) return 'link-local address (169.254.0.0/16)';
  return null;
}

function hostItem(h) {
  const id = String((h && h.id) || '').trim();
  const ip = h && h.ip ? String(h.ip).trim() : '';
  if (!id) return null;
  const address = ip || id;
  return {
    kind: 'host', name: id, address,
    match: [...new Set([normHost(id), normHost(ip)].filter(Boolean))],
    suggested: { name: id, type: 'ping', hostname: address, interval: DEFAULT_HOST_INTERVAL },
  };
}

function domainItem(d) {
  const host = normHost(d);
  if (!host) return null;
  return {
    kind: 'domain', name: host, address: host, match: [host],
    suggested: { name: host, type: 'http', url: `https://${host}`, interval: DEFAULT_HTTP_INTERVAL },
  };
}

function urlItem(name, url) {
  const host = normHost(url);
  if (!host || !/^https?:\/\//i.test(url)) return null;
  return {
    kind: 'url', name, address: url, match: [host],
    suggested: { name, type: 'http', url, interval: DEFAULT_HTTP_INTERVAL },
  };
}

// ---------------------------------------------------------------------------
// Default sources (all injectable for tests)
// ---------------------------------------------------------------------------

/**
 * VULCAN FND_01M78B1G9NBXC0RA8A6SSPMJK3: may this caller see the instance operator's fleet and install URL?
 * -> 'yes' (operator org or instance admin) | 'no' (another org: it has no fleet here) | throws (unconfirmable).
 * Judged on ctx.orgId / ctx.userId only, through the one instance-operator predicate.
 */
async function operatorScope(ctx, deps = {}) {
  const who = { orgId: (ctx && ctx.orgId) || null, userId: (ctx && ctx.userId) || null };
  const refusal = await (deps.fleetRefusal || ((w) => require('../operatorOnlyTools').instanceFleetRefusal(w)))(who);
  if (!refusal) return 'yes';
  if (refusal.success === false) throw new Error(refusal.error || 'the instance operator could not be confirmed');
  return 'no';
}

async function defaultFleetHosts(ctx, deps = {}) {
  if ((await operatorScope(ctx, deps)) !== 'yes') return [];
  const r = await (deps.fleetRegistry || (() => require('../agentTools').getFleetRegistryLocal()))();
  if (!r || r.success === false) throw new Error((r && r.error) || 'fleet registry unavailable');
  return r.hosts || [];
}

async function defaultOrgDomains(orgId) {
  const base = process.env.AUTH_SERVICE_URL || 'http://auth:3101';
  const res = await fetch(`${base}/api/internal/orgs/${encodeURIComponent(orgId)}/domains`, {
    headers: { 'x-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`auth domains read failed with HTTP ${res.status}`);
  const body = await res.json();
  if (!body || !Array.isArray(body.domains)) throw new Error('auth domains read returned no domains array');
  return body.domains;
}

async function defaultInstallUrl(ctx, deps = {}) {
  // The instance's own URL is the operator's to watch, not another org's (FND_01M78B1G9NBXC0RA8A6SSPMJK3).
  if ((await operatorScope(ctx, deps)) !== 'yes') return null;
  return (deps.installUrlRaw || (() => require('../collectorUrls').resolveCollectorEventUrl({ required: false })))();
}

/**
 * Build the inventory. A source that fails is reported in `sourceErrors` and does NOT read as
 * "nothing to watch": the headline then says it is partial.
 */
async function buildInventory(orgId, deps = {}, ctx = { orgId }) {
  const items = [];
  const sourceErrors = [];
  const seen = new Set();
  const push = (it) => {
    if (!it) return;
    const key = `${it.kind}:${it.match.join('|')}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(it);
  };

  try {
    const hosts = deps.fleetHosts ? await deps.fleetHosts(orgId) : await defaultFleetHosts(ctx, deps);
    for (const h of hosts || []) push(hostItem(h));
  } catch (err) { sourceErrors.push({ source: 'fleet', error: String((err && err.message) || err).slice(0, 160) }); }

  const domainHosts = new Set();
  try {
    const domains = await (deps.orgDomains || defaultOrgDomains)(orgId);
    for (const d of domains || []) {
      const name = typeof d === 'string' ? d : (d && d.verified_at ? d.domain : null);
      const it = domainItem(name);
      if (it) { domainHosts.add(it.match[0]); push(it); }
    }
  } catch (err) { sourceErrors.push({ source: 'domains', error: String((err && err.message) || err).slice(0, 160) }); }

  try {
    const url = deps.installUrl ? deps.installUrl(orgId) : await defaultInstallUrl(ctx, deps);
    const it = url ? urlItem('Quox install', String(url).replace(/\/+$/, '') + '/health') : null;
    // A domain already covers the same host: do not list the install twice.
    if (it && !domainHosts.has(it.match[0])) push(it);
  } catch (err) { sourceErrors.push({ source: 'install_url', error: String((err && err.message) || err).slice(0, 160) }); }

  return { items, sourceErrors };
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

function slim(it) {
  return { kind: it.kind, name: it.name, address: it.address, suggested: it.suggested };
}

/** Pure matching: inventory items against monitors. */
function matchCoverage(items, monitors) {
  const byHost = new Map();
  for (const m of monitors || []) {
    const h = monitorHost(m);
    if (!h) continue;
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(m);
  }
  const known = new Set();
  const watched = []; const unwatched = []; const invalid = [];
  for (const it of items) {
    const bad = badAddressReason(it.address);
    if (bad) { invalid.push({ kind: it.kind, name: it.name, address: it.address, reason: bad }); continue; }
    for (const k of it.match) known.add(k);
    const hits = it.match.flatMap((k) => byHost.get(k) || []);
    if (hits.length) {
      const uniq = [...new Map(hits.map((m) => [m.id, m])).values()];
      watched.push({ ...slim(it), monitors: uniq.map((m) => ({ id: m.id, name: m.name, type: m.type, active: m.active })) });
    } else unwatched.push(slim(it));
  }
  const orphans = (monitors || [])
    .filter((m) => { const h = monitorHost(m); return h && !known.has(h); })
    .map((m) => ({ id: m.id, name: m.name, type: m.type, target: m.url || m.hostname || null }));
  return { watched, unwatched, orphans, invalid };
}

function emitAudit(ctx, counts) {
  try {
    _audit({
      v: '1', ts: new Date().toISOString(), type: 'event',
      from: (ctx && ctx.actorAddress) || `agent.${(ctx && ctx.agentId) || 'beacon'}`,
      to: 'audit.kuma', intent: 'quox.kuma.coverage.audit',
      corr: `KUMA_COVERAGE_${Date.now()}`, reply_to: null,
      // Counts only: no host names, addresses or monitor targets.
      payload: { org_id: ctx.orgId, ...counts }, priority: 'normal', org_id: ctx.orgId,
    });
  } catch (err) { console.warn('[kuma] coverage evidence emit failed (non-fatal):', err && err.message); }
}

async function coverageAudit(ctx, deps = {}) {
  if (!ctx || !ctx.orgId) return { success: false, error_code: 'org_required', error: 'No organisation on this request' };
  const listed = await kumaRead('list', {}, ctx, deps);
  if (!listed || listed.success === false) return listed || { success: false, error_code: 'kuma_error', error: 'Uptime Kuma operation failed' };
  const inv = await buildInventory(ctx.orgId, deps, ctx);
  const m = matchCoverage(inv.items, listed.monitors);
  const total = inv.items.length - m.invalid.length;
  const partial = inv.sourceErrors.length > 0;
  const counts = { total, watched: m.watched.length, unwatched: m.unwatched.length, invalid: m.invalid.length, orphans: m.orphans.length, sources_failed: inv.sourceErrors.length };
  emitAudit(ctx, counts);
  return {
    success: true,
    headline: `${m.watched.length} of ${total} watched${m.invalid.length ? ` (${m.invalid.length} inventory address${m.invalid.length === 1 ? '' : 'es'} cannot be monitored)` : ''}${partial ? ' (partial: ' + inv.sourceErrors.map((e) => e.source).join(', ') + ' unreadable)' : ''}`,
    ...counts,
    partial,
    sourceErrors: inv.sourceErrors,
    watched: m.watched, unwatched: m.unwatched, invalid: m.invalid, orphans: m.orphans,
  };
}

/**
 * Propose monitors for unwatched items. Default is a dry run that only lists. With dryRun:false each
 * chosen item is filed through kumaWrite('add') (the kuma_monitor_add approval gate); this module
 * never calls the admin client's addMonitor itself.
 */
async function proposeMissing(ctx, { names, dryRun = true } = {}, deps = {}) {
  const audit = await coverageAudit(ctx, deps);
  if (!audit.success) return audit;
  const want = Array.isArray(names) ? names.map((n) => String(n).trim().toLowerCase()).filter(Boolean) : [];
  const pool = audit.unwatched;
  const chosen = want.length ? pool.filter((i) => want.includes(i.name.toLowerCase())) : pool;
  const refused = (audit.invalid || []).filter((i) => want.includes(i.name.toLowerCase()));
  const unknown = want.filter((n) => !pool.some((i) => i.name.toLowerCase() === n) && !refused.some((i) => i.name.toLowerCase() === n));
  const capped = chosen.slice(0, MAX_PROPOSALS);
  const base = {
    success: true, dryRun: !!dryRun, candidates: chosen.length, cap: MAX_PROPOSALS,
    truncated: chosen.length > capped.length, notUnwatched: unknown,
    refusedBadAddress: refused,
  };
  if (dryRun) return { ...base, would_propose: capped };
  const proposals = [];
  for (const it of capped) {
    // The gate (kuma_monitor_add) holds every call for a human; a refusal is recorded per item.
    const out = await kumaWrite('add', { monitor: it.suggested }, ctx, deps);
    proposals.push({
      name: it.name, kind: it.kind,
      status: out && out.pending ? 'awaiting_approval' : (out && out.success ? 'executed' : 'refused'),
      approval_id: (out && out.approvalId) || null,
      ...(out && !out.pending && !out.success ? { error: out.error || 'refused', error_code: out.error_code } : {}),
    });
  }
  return { ...base, proposals };
}

module.exports = {
  MAX_PROPOSALS, setAuditFn, normHost, badAddressReason, monitorHost, buildInventory, matchCoverage, coverageAudit, proposeMissing,
};
