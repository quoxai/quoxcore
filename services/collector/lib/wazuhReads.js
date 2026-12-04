'use strict';
/**
 * Wazuh read operations, shared by the collector routes (GET /api/v1/wazuh/manager/status,
 * /agents, /alerts, /vulnerabilities in server.js) and the agent tools (wazuh_manager_status,
 * wazuh_agents, wazuh_alerts, wazuh_vulnerabilities in lib/agentTools.js). One implementation,
 * two callers: the route bodies used to carry this logic inline.
 *
 * Every function resolves to { status, body, aee } and never throws:
 *   status  the HTTP status a route should answer with
 *   body    the JSON body a route should send ({ success, ... })
 *   aee     { type?, intent, payload } for the caller to emit, or null
 * A config failure carries body.code = 'wazuh_not_configured' (or 'wazuh_lease_blocked'); an
 * indexer failure carries body.error = the wazuhIndexerExec code (wazuh_exec_failed, ...).
 */
const https = require('https');
const crypto = require('crypto');
const { resolveWazuhConnection, resolveWazuhIndexerConnection } = require('./wazuhCredentials.js');
const { wazuhEnvForOrg } = require('./wazuhEnvScope.js');

/** WAZ-2: an org without a usable Wazuh connection is wazuh_not_configured; the instance env only ever serves the owner org. */
function notConfigured(err) {
  if (!err.leaseBlocked && !err.code) err.code = 'wazuh_not_configured';
  return err;
}

/**
 * WAZ-11: the credential store did not answer (vault timeout or 5xx; resolveCredentialForAgent throws
 * code 'credential_store_unavailable'). Not "not configured": Wazuh may well be connected (live 2026-11-12).
 */
const CREDENTIAL_STORE_UNAVAILABLE_MESSAGE = 'Could not read the Wazuh connection from the credential store (it did not answer in time). Wazuh may well be connected; retry shortly.';
function credentialStoreUnavailableBody() {
  return { success: false, code: 'wazuh_credential_store_unavailable', error: 'wazuh_credential_store_unavailable', message: CREDENTIAL_STORE_UNAVAILABLE_MESSAGE };
}

/** The Wazuh paths' resolver: a vault that did not answer THROWS code credential_store_unavailable, never reads as null. */
function wazuhCredentialResolver(deps) {
  const fn = deps.resolveCredentialForAgent || agentTools().resolveCredentialForAgent;
  return (orgId, agentId, toolType) => fn(orgId, agentId, toolType, { throwOnUnavailable: true });
}

const WAZUH_READ_STATUS = { wazuh_indexer_error: 502, wazuh_bad_query: 400, wazuh_exec_failed: 502, wazuh_parse_error: 502, wazuh_indexer_auth_failed: 502, wazuh_indexer_unreachable: 502, wazuh_indexer_blocked_egress: 400, wazuh_indexer_bad_url: 400 };

// per-orgId manager API token cache: { token, expiry, host, port, fingerprint of host+port+user+password }
const _tokenCache = new Map();

function agentTools() { return require('./agentTools.js'); }

/** Get a Wazuh Manager API token for the org: { token, host, port }. Cached 10 minutes. */
async function getWazuhToken(orgId, deps = {}) {
  // Resolve the credential first and key the cache on it (quox#1614): a reconnect to another manager, user or
  // password must re-authenticate, never reuse the previous manager's host and token for up to 10 minutes.
  const resolveCred = wazuhCredentialResolver(deps);
  const resolved = await resolveCred(orgId, 'argus', 'wazuh');
  const env = await wazuhEnvForOrg(orgId, deps);
  let conn;
  try { conn = resolveWazuhConnection(resolved, env); } catch (e) { throw notConfigured(e); }
  const { host, port: portNum, user, password } = conn;
  const orgKey = orgId || 'default';
  const credFingerprint = crypto.createHash('sha256').update(`${host}\n${portNum}\n${user}\n${password}`).digest('hex');
  const now = Date.now();
  const cached = _tokenCache.get(orgKey);
  if (cached && cached.fingerprint === credFingerprint && now < cached.expiry) return { token: cached.token, host: cached.host, port: cached.port };
  const credentials = Buffer.from(`${user}:${password}`).toString('base64');

  const token = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: host, port: portNum, path: '/security/user/authenticate?raw=true', method: 'POST',
      headers: { 'Authorization': `Basic ${credentials}`, 'Content-Type': 'application/json' },
      rejectUnauthorized: false, timeout: 15000,
    }, (resp) => {
      let data = '';
      resp.on('data', (chunk) => { data += chunk; });
      resp.on('end', () => {
        if (resp.statusCode === 200) resolve(data.trim().replace(/^"|"$/g, ''));
        else reject(new Error(`Wazuh auth failed (${resp.statusCode}): ${data}`));
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Wazuh auth timeout')); });
    req.end();
  });

  _tokenCache.set(orgKey, { token, expiry: now + 10 * 60 * 1000, host, port: portNum, fingerprint: credFingerprint });
  return { token, host, port: portNum };
}

function _clearTokenCache() { _tokenCache.clear(); }

/** A thrown credential/connection error as a route body, with a stable code for tool callers. */
// Not configured is the org's state, not a server fault: 404 with an org-facing message (the RouterOS sibling's shape),
// never the internal env wording (WAZ 2026-10-29, proven live from a fresh org).
const NOT_CONFIGURED_MESSAGE = 'Wazuh is not configured for this organisation. An org admin connects it under Settings, Plugins, Wazuh, or with quox wazuh connect.';
function notConfiguredBody() {
  return { success: false, code: 'wazuh_not_configured', error: 'wazuh_not_configured', message: NOT_CONFIGURED_MESSAGE };
}

function configFailure(err) {
  const body = { success: false, error: err.message };
  if (err.leaseBlocked) { body.code = 'wazuh_lease_blocked'; return { status: 403, body }; }
  if (err.code === 'credential_store_unavailable') return { status: 503, body: credentialStoreUnavailableBody() };
  if (err.code === 'wazuh_not_configured' || /WAZUH_HOST|WAZUH_API_PASSWORD|vault entry/.test(err.message)) return { status: 404, body: notConfiguredBody() };
  return { status: 500, body };
}

function managerGet(path, token, host, port) {
  return new Promise((resolve) => {
    const request = https.request({
      hostname: host, port, path, method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
      rejectUnauthorized: false, timeout: 15000,
    }, (resp) => {
      let data = '';
      resp.on('data', (chunk) => { data += chunk; });
      resp.on('end', () => {
        try { resolve({ success: true, data: JSON.parse(data), status: resp.statusCode }); }
        catch { resolve({ success: false, data, status: resp.statusCode }); }
      });
    });
    request.on('error', (err) => resolve({ success: false, error: err.message, status: 500 }));
    request.on('timeout', () => { request.destroy(); resolve({ success: false, error: 'Timeout', status: 500 }); });
    request.end();
  });
}

async function _managerRead(orgId, path, okIntent, failIntent, okPayload, deps) {
  try {
    const { token, host, port } = await (deps.getWazuhToken || getWazuhToken)(orgId, deps);
    const result = await (deps.managerGet || managerGet)(path, token, host, port);
    return { status: 200, body: result, aee: { intent: okIntent, payload: okPayload(result) } };
  } catch (err) {
    const f = configFailure(err);
    return { status: f.status, body: f.body, aee: { type: 'error', intent: failIntent, payload: { error: err.message } } };
  }
}

/** Wazuh manager daemon status. */
function managerStatus(orgId, deps = {}) {
  return _managerRead(orgId, '/manager/status', 'quox.wazuh.manager.status', 'quox.wazuh.manager.status.failed',
    (r) => ({ success: r.success }), deps);
}

/**
 * Allowlist for the agents route's caller-supplied query (WAZ-2): only these params reach the manager,
 * each type-checked; everything else (agents_list, q, wait_for_complete, ...) is dropped.
 */
const AGENTS_QUERY_STATUS = new Set(['active', 'pending', 'never_connected', 'disconnected']);
function sanitizeAgentsQuery(q) {
  const out = {};
  const src = q && typeof q === 'object' ? q : {};
  const str = (v, max = 200) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  if (str(src.status) && src.status.split(',').every((x) => AGENTS_QUERY_STATUS.has(x))) out.status = src.status;
  if (/^\d{1,4}$/.test(String(src.limit ?? '')) && typeof src.limit !== 'object') out.limit = String(Math.min(Math.max(parseInt(src.limit, 10), 1), 500));
  if (/^\d{1,9}$/.test(String(src.offset ?? '')) && typeof src.offset !== 'object') out.offset = String(parseInt(src.offset, 10));
  if (str(src.search)) out.search = src.search;
  if (str(src['os.platform'], 64) && /^[A-Za-z0-9._-]+$/.test(src['os.platform'])) out['os.platform'] = src['os.platform'];
  if (str(src.select, 200) && /^[A-Za-z0-9._,]+$/.test(src.select)) out.select = src.select;
  return out;
}

/** Wazuh agents; `query` is passed through to the manager API (status, limit, ...). */
function listAgents(orgId, query = {}, deps = {}) {
  const qs = new URLSearchParams(query).toString();
  return _managerRead(orgId, qs ? `/agents?${qs}` : '/agents', 'quox.wazuh.agents.list', 'quox.wazuh.agents.list.failed',
    () => ({ query }), deps);
}

async function _fleetAgents() {
  const r = await fetch(`http://127.0.0.1:${process.env.PORT || 9848}/api/v1/agents`, {
    headers: process.env.INTERNAL_SERVICE_KEY ? { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY } : {},
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`fleet list returned ${r.status}`);
  return (await r.json()).agents || [];
}

async function wazuhIndexerRead(orgId, { logTag, index, buildBody, okIntent, failIntent, okPayload, mapResult }, deps) {
  let wazuhHost; let conn;
  try {
    const resolveCredentialForAgent = wazuhCredentialResolver(deps);
    const resolvedWazuhCred = await resolveCredentialForAgent(orgId, 'argus', 'wazuh');
    conn = resolveWazuhIndexerConnection(resolvedWazuhCred, await wazuhEnvForOrg(orgId, deps));
    wazuhHost = conn.host;
    if (!conn.host) throw notConfigured(new Error('Wazuh is not configured for this organisation (no vault credential)'));
  } catch (credErr) {
    console.error(`[${logTag}] Credential resolution error:`, credErr.message);
    if (credErr.code === 'credential_store_unavailable') return { status: 503, body: credentialStoreUnavailableBody(), aee: null };
    if (!credErr.leaseBlocked && (credErr.code === 'wazuh_not_configured' || /WAZUH_HOST|WAZUH_API_PASSWORD|vault entry/.test(credErr.message))) {
      return { status: 404, body: notConfiguredBody(), aee: null };
    }
    const body = { success: false, error: credErr.message };
    if (credErr.leaseBlocked) body.code = 'wazuh_lease_blocked';
    return { status: credErr.leaseBlocked ? 403 : 500, body, aee: null };
  }
  const searchBody = buildBody();
  const r = await require('./wazuhIndexerDirect.js').runIndexerRead({
    index, body: searchBody, conn, wazuhHost: wazuhHost || '',
    callBastion: deps.callBastion || require('./bastionSshExecutor.js')._internal.callBastion,
    listAgents: deps.listFleetAgents || _fleetAgents,
    resolveHost: (h) => agentTools().resolveHostId(h),
    orgId,
    deps,
  });
  if (!r.ok) {
    return {
      status: WAZUH_READ_STATUS[r.error] || 503,
      body: { success: false, error: r.error, message: r.detail },
      aee: { type: 'error', intent: failIntent, payload: { error: r.error } },
    };
  }
  if (mapResult) {
    // Aggregation reads (WAZ-5): the caller shapes the whole indexer answer; a malformed answer is an error, never an empty success.
    const m = mapResult(r.json);
    if (!m.ok) {
      return { status: 502, body: { success: false, error: 'wazuh_indexer_error', message: m.message }, aee: { type: 'error', intent: failIntent, payload: { error: 'wazuh_indexer_error' } } };
    }
    return { status: 200, body: m.body, aee: { intent: okIntent, payload: { ...okPayload, ...(m.payload || {}) } } };
  }
  const hits = r.json.hits?.hits?.map((h) => h._source) || [];
  const total = r.json.hits?.total?.value || hits.length;
  // WAZ-11: without track_total_hits the indexer caps total at 10,000 and says relation 'gte'. A capped total is a
  // lower bound, never an exact count, so the caller is told which it is.
  const total_is_lower_bound = r.json.hits?.total?.relation === 'gte';
  return { status: 200, body: { success: true, data: hits, total, total_is_lower_bound }, aee: { intent: okIntent, payload: { ...okPayload, total, total_is_lower_bound } } };
}

/** Recent alerts from the Wazuh indexer. opts: { limit (1-500, default 50), q, min_level }. */
function listAlerts(orgId, opts = {}, deps = {}) {
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 500);
  const query = opts.q || '*';
  const minLevel = parseInt(opts.min_level, 10);
  return wazuhIndexerRead(orgId, {
    logTag: 'Wazuh Alerts', index: 'wazuh-alerts-*',
    buildBody: () => {
      // match_all or multi_match only, never query_string with user input (injection)
      let esQuery;
      if (!query || query === '*') esQuery = { match_all: {} };
      else {
        const sanitised = String(query).replace(/[^a-zA-Z0-9\s.\-_]/g, '');
        esQuery = { multi_match: { query: sanitised, fields: ['rule.description', 'agent.name', 'rule.groups'] } };
      }
      if (Number.isFinite(minLevel) && minLevel > 0) {
        esQuery = { bool: { must: [esQuery], filter: [{ range: { 'rule.level': { gte: minLevel } } }] } };
      }
      return JSON.stringify({ size: limit, sort: [{ 'timestamp': { order: 'desc' } }], query: esQuery });
    },
    okIntent: 'quox.wazuh.alerts.list', failIntent: 'quox.wazuh.alerts.list.failed', okPayload: { limit, query },
  }, deps);
}

// The indexer term filter is case-sensitive and Wazuh stores these exact spellings, so `critical`
// must not silently match nothing. Unknown values pass through sanitised, as before.
const KNOWN_SEVERITIES = ['Critical', 'High', 'Medium', 'Low'];
function canonicalSeverity(severity) {
  const clean = String(severity).replace(/[^a-zA-Z]/g, '');
  return KNOWN_SEVERITIES.find((s) => s.toLowerCase() === clean.toLowerCase()) || clean;
}

/** Vulnerability states from the Wazuh indexer. opts: { agent_id, agent_name, severity, limit (1-1000, default 100) }. */
async function listVulnerabilities(orgId, opts = {}, deps = {}) {
  let agentId = opts.agent_id;
  const agentName = opts.agent_name;
  // Vulnerability states keep the name an agent had when scanned, so a renamed or re-enrolled id
  // leaves rows under the old name. A name is resolved to the agent that has it NOW and filtered by id.
  if (agentName && !agentId) {
    const clean = String(agentName).replace(/[^a-zA-Z0-9._-]/g, '');
    const r = await listAgents(orgId, { name: clean, select: 'id,name' }, deps);
    if (r.status !== 200) return r;
    const match = (r.body?.data?.data?.affected_items || []).find((a) => a.name === clean);
    if (!match) {
      return { status: 404, body: { success: false, code: 'wazuh_agent_not_found', error: 'wazuh_agent_not_found', message: `No current Wazuh agent is named ${clean}.` }, aee: null };
    }
    agentId = match.id;
  }
  const severity = opts.severity;
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 100, 1), 1000);
  return wazuhIndexerRead(orgId, {
    logTag: 'Wazuh Vulns', index: 'wazuh-states-vulnerabilities-*',
    buildBody: () => {
      const filters = [];
      if (agentId) filters.push({ term: { 'agent.id': String(agentId).replace(/[^a-zA-Z0-9]/g, '') } });
      if (agentName && !agentId) filters.push({ term: { 'agent.name': String(agentName).replace(/[^a-zA-Z0-9._-]/g, '') } });
      if (severity) filters.push({ term: { 'vulnerability.severity': canonicalSeverity(severity) } });
      const esQuery = filters.length > 0 ? { bool: { filter: filters } } : { match_all: {} };
      // WAZ-11: the exact count (states index is bounded by agents x CVEs, so this is cheap); a cap still reads as 'gte'.
      return JSON.stringify({ size: limit, track_total_hits: true, sort: [{ 'vulnerability.score.base': { order: 'desc' } }], query: esQuery });
    },
    okIntent: 'quox.wazuh.vulnerability.scan', failIntent: 'quox.wazuh.vulnerability.scan.failed',
    okPayload: { agentId, agentName, severity },
  }, deps);
}

/**
 * CVE exploit priority (WAZ P5): the org's Wazuh CVEs ranked by real exploit risk, not CVSS alone. The indexer
 * aggregates states-vulnerabilities per vulnerability.id; CISA KEV and FIRST EPSS are joined on demand
 * (lib/cveExploitFeeds.js, egress-guarded). Rank: in KEV first (known ransomware use first within KEV), then EPSS desc,
 * then CVSS desc, then hosts affected desc. A feed that is down is reported in summary.kev_status / epss_status
 * ('unavailable: <reason>'), and the CVEs are still ranked by what is known. opts: { agent_id, agent_name, limit (1-200, default 20), kev_only }.
 */
const PRIORITY_AGG_SIZE = 2000;
function _why(it) {
  const parts = [];
  if (it.kev) {
    parts.push(`Listed in CISA KEV (actively exploited${it.kev.dateAdded ? `, added ${it.kev.dateAdded}` : ''}${it.kev.dueDate ? `, remediation due ${it.kev.dueDate}` : ''})`);
    if (it.kev.knownRansomwareCampaignUse) parts.push('known to be used in ransomware campaigns');
  }
  if (typeof it.epss === 'number') parts.push(`${(it.epss * 100).toFixed(1)}% chance of exploitation in the next 30 days (EPSS)`);
  if (typeof it.cvss === 'number') parts.push(`CVSS ${it.cvss}`);
  parts.push(`on ${it.agents_affected} host${it.agents_affected === 1 ? '' : 's'}`);
  return `${parts.join(', ')}.`;
}
function _priorityCompare(a, b) {
  if (!!a.kev !== !!b.kev) return a.kev ? -1 : 1;
  if (a.kev && b.kev && a.kev.knownRansomwareCampaignUse !== b.kev.knownRansomwareCampaignUse) return a.kev.knownRansomwareCampaignUse ? -1 : 1;
  const ea = typeof a.epss === 'number' ? a.epss : -1; const eb = typeof b.epss === 'number' ? b.epss : -1;
  if (ea !== eb) return eb - ea;
  const ca = typeof a.cvss === 'number' ? a.cvss : -1; const cb = typeof b.cvss === 'number' ? b.cvss : -1;
  if (ca !== cb) return cb - ca;
  return (b.agents_affected - a.agents_affected) || String(a.cve).localeCompare(String(b.cve));
}
async function vulnerabilityPriority(orgId, opts = {}, deps = {}) {
  let agentId = opts.agent_id;
  const agentName = opts.agent_name;
  if (agentName && !agentId) {
    const clean = String(agentName).replace(/[^a-zA-Z0-9._-]/g, '');
    const r = await listAgents(orgId, { name: clean, select: 'id,name' }, deps);
    if (r.status !== 200) return r;
    const match = (r.body?.data?.data?.affected_items || []).find((a) => a.name === clean);
    if (!match) {
      return { status: 404, body: { success: false, code: 'wazuh_agent_not_found', error: 'wazuh_agent_not_found', message: `No current Wazuh agent is named ${clean}.` }, aee: null };
    }
    agentId = match.id;
  }
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 20, 1), 200);
  const kevOnly = opts.kev_only === true || /^(1|true|yes)$/i.test(String(opts.kev_only ?? ''));
  const agentFilter = agentId ? [{ term: { 'agent.id': String(agentId).replace(/[^a-zA-Z0-9]/g, '') } }] : [];
  const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
  // One CVE aggregation: the first pass takes the top PRIORITY_AGG_SIZE by CVSS; the KEV sweep reuses it for named ids.
  // light: score + host count only. The severity/agent/package sub-terms multiply buckets per CVE, and on a fleet
  // where many hosts share each CVE that broke search.max_buckets (live 2026-11-05), so a light rank pass is followed
  // by a detail pass for the returned items only.
  const cveAgg = (ids, light = false) => ({
    size: 0,
    query: { bool: { filter: [...agentFilter, ...(ids ? [{ terms: { 'vulnerability.id': ids } }] : [])] } },
    aggs: {
      by_cve: {
        terms: { field: 'vulnerability.id', size: ids ? Math.max(ids.length, 1) : PRIORITY_AGG_SIZE, order: { max_score: 'desc' } },
        aggs: light ? {
          max_score: { max: { field: 'vulnerability.score.base' } },
          hosts: { cardinality: { field: 'agent.id' } },
        } : {
          max_score: { max: { field: 'vulnerability.score.base' } },
          severity: { terms: { field: 'vulnerability.severity', size: 1 } },
          hosts: { cardinality: { field: 'agent.id' } },
          agents: { terms: { field: 'agent.id', size: 10 }, aggs: { name: { terms: { field: 'agent.name', size: 1 } } } },
          packages: { terms: { field: 'package.name', size: 5 } },
        },
      },
      cve_total: { cardinality: { field: 'vulnerability.id', precision_threshold: 40000 } },
    },
  });
  const mapCves = (json) => {
    const agg = json && json.aggregations && json.aggregations.by_cve;
    const buckets = agg && agg.buckets;
    if (!Array.isArray(buckets)) return { ok: false, message: 'indexer answer carried no aggregation buckets' };
    const cands = buckets.map((b) => ({
      cve: String(b.key),
      severity: (b.severity && b.severity.buckets && b.severity.buckets[0] && b.severity.buckets[0].key) || null,
      cvss: b.max_score && b.max_score.value >= 0 ? round1(b.max_score.value) : null, // Wazuh stores an unscored CVE as -1: no CVSS, not a score
      agents_affected: (b.hosts && b.hosts.value) || b.doc_count || 0,
      agents: ((b.agents && b.agents.buckets) || []).slice(0, 10).map((a) => ({ id: String(a.key), name: (a.name && a.name.buckets && a.name.buckets[0] && a.name.buckets[0].key) || null })),
      packages: ((b.packages && b.packages.buckets) || []).slice(0, 5).map((pk) => pk.key),
    }));
    const total = json.aggregations.cve_total && Number.isFinite(json.aggregations.cve_total.value) ? json.aggregations.cve_total.value : null;
    return { ok: true, body: { cands, other: Number(agg.sum_other_doc_count) || 0, total }, payload: { cves: cands.length } };
  };
  const rankRead = (light) => wazuhIndexerRead(orgId, {
    logTag: light ? 'Wazuh Vuln Priority (light)' : 'Wazuh Vuln Priority', index: 'wazuh-states-vulnerabilities-*',
    buildBody: () => JSON.stringify(cveAgg(null, light)),
    mapResult: mapCves,
    okIntent: 'quox.wazuh.vulns.priority', failIntent: 'quox.wazuh.vulns.priority.failed',
    okPayload: { agentId, agentName, limit, kev_only: kevOnly, light },
  }, deps);
  let strategy = 'single';
  let r = await rankRead(false);
  if (r.status !== 200 && /too_many_buckets_exception/.test(String((r.body && r.body.message) || ''))) {
    strategy = 'two_pass';
    r = await rankRead(true);
  }
  if (r.status !== 200) return r;
  const feeds = require('./cveExploitFeeds.js');
  const cands = r.body.cands;
  const truncated = r.body.other > 0;
  const kev = await (deps.fetchKev || feeds.fetchKev)(deps);
  const kevStatus = kev.ok ? 'ok' : `unavailable: ${kev.error}`;
  if (kevOnly && !kev.ok) {
    return { status: 502, body: { success: false, error: 'cve_feed_unavailable', message: `--kev-only needs the CISA KEV catalogue and it is ${kevStatus}` }, aee: { type: 'error', intent: 'quox.wazuh.vulns.priority.failed', payload: { error: 'cve_feed_unavailable' } } };
  }
  // KEV sweep: the CVSS cap must never hide an actively exploited CVE, so ask the indexer for every KEV id the first pass missed.
  let kevSweep = 'not_needed'; let sweptIn = 0;
  if (truncated && !kev.ok) kevSweep = `unavailable: ${kevStatus}`;
  else if (truncated) {
    const seen = new Set(cands.map((c) => c.cve.toUpperCase()));
    const missing = [...kev.map.keys()].filter((id) => !seen.has(String(id).toUpperCase()));
    if (!missing.length) kevSweep = 'ok';
    else {
      const sw = await wazuhIndexerRead(orgId, {
        logTag: 'Wazuh Vuln Priority KEV sweep', index: 'wazuh-states-vulnerabilities-*',
        buildBody: () => JSON.stringify(cveAgg(missing, strategy === 'two_pass')),
        mapResult: mapCves,
        okIntent: 'quox.wazuh.vulns.priority', failIntent: 'quox.wazuh.vulns.priority.failed',
        okPayload: { agentId, agentName, kev_sweep: missing.length },
      }, deps);
      if (sw.status === 200) {
        for (const c of sw.body.cands) if (!seen.has(c.cve.toUpperCase())) { cands.push(c); seen.add(c.cve.toUpperCase()); sweptIn += 1; }
        kevSweep = 'ok';
      } else {
        kevSweep = `unavailable: ${(sw.body && (sw.body.message || sw.body.error)) || 'indexer error'}`;
      }
    }
  }
  const epss = await (deps.fetchEpss || feeds.fetchEpss)(cands.map((c) => c.cve), deps);
  const epssStatus = epss.ok ? 'ok' : `unavailable: ${epss.error}`;
  const all = cands.map((c) => {
    const k = kev.ok ? kev.map.get(c.cve.toUpperCase()) : null;
    const e = epss.ok ? epss.map.get(c.cve.toUpperCase()) : null;
    const it = { ...c, epss: e ? e.epss : null, epss_percentile: e ? e.percentile : null, kev: k || null };
    it.why = _why(it);
    return it;
  });
  all.sort(_priorityCompare);
  // rank = the 1-based position the CLI shows, so an answer can quote the order instead of re-sorting it.
  const items = (kevOnly ? all.filter((i) => i.kev) : all).slice(0, limit).map((i, idx) => ({ rank: idx + 1, ...i }));
  let details = 'included';
  if (strategy === 'two_pass' && items.length) {
    const dr = await wazuhIndexerRead(orgId, {
      logTag: 'Wazuh Vuln Priority detail', index: 'wazuh-states-vulnerabilities-*',
      buildBody: () => JSON.stringify(cveAgg(items.map((i) => i.cve))),
      mapResult: mapCves,
      okIntent: 'quox.wazuh.vulns.priority', failIntent: 'quox.wazuh.vulns.priority.failed',
      okPayload: { agentId, agentName, detail: items.length },
    }, deps);
    if (dr.status === 200) {
      const byCve = new Map(dr.body.cands.map((c) => [c.cve.toUpperCase(), c]));
      for (const it of items) {
        const d = byCve.get(it.cve.toUpperCase());
        if (d) { it.severity = d.severity; it.agents = d.agents; it.packages = d.packages; }
      }
      details = 'ok';
    } else {
      details = `unavailable: ${(dr.body && (dr.body.message || dr.body.error)) || 'indexer error'}`;
    }
  }
  const summary = { cves: all.length, in_kev: all.filter((i) => i.kev).length, epss_over_0_1: all.filter((i) => typeof i.epss === 'number' && i.epss > 0.1).length, kev_status: kevStatus, epss_status: epssStatus };
  const coverage = { cves_total: r.body.total, cves_ranked: all.length, truncated, kev_sweep: kevSweep, kev_swept_in: sweptIn, strategy, details };
  return { status: 200, body: { success: true, summary, coverage, items }, aee: { intent: 'quox.wazuh.vulns.priority', payload: { agentId, agentName, limit, kev_only: kevOnly, ...summary, ...coverage } } };
}

/**
 * Alert triage (WAZ-5): the alerts of a window grouped by rule, computed by the indexer (aggregation, size 0),
 * never by scanning alerts client-side. opts: { since ('30m','24h','7d'; default 24h), level (0-15; default 7), limit (1-100 groups; default 20) }.
 * Sorted by level desc, then count desc.
 */
// A triage window in its common spellings (2h, 2 hours, 2H, 120 minutes, 1 day) as the indexer's NNm/NNh/NNd, or
// null when it cannot be read. Never widened silently: an unreadable window is refused, not turned into 24h.
const WINDOW_UNITS = { m: 'm', min: 'm', mins: 'm', minute: 'm', minutes: 'm', h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h', d: 'd', day: 'd', days: 'd' };
function normalizeWindow(since) {
  const m = /^(\d{1,4})\s*([a-z]+)$/i.exec(String(since).trim());
  if (!m || Number(m[1]) < 1) return null;
  const unit = WINDOW_UNITS[m[2].toLowerCase()];
  return unit ? `${Number(m[1])}${unit}` : null;
}

async function triageAlerts(orgId, opts = {}, deps = {}) {
  const given = opts.since;
  const since = given === undefined || given === null || given === '' ? '24h' : normalizeWindow(given);
  if (!since) {
    return { status: 400, body: { success: false, error: 'invalid_window', message: `The triage window "${String(given).slice(0, 40)}" is not one Quox can read. Use a number plus m, h or d, like 30m, 24h or 7d.` }, aee: null };
  }
  const lv = parseInt(opts.level, 10);
  const level = Number.isFinite(lv) ? Math.min(Math.max(lv, 0), 15) : 7;
  const limit = Math.min(Math.max(parseInt(opts.limit, 10) || 20, 1), 100);
  const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
  return wazuhIndexerRead(orgId, {
    logTag: 'Wazuh Triage', index: 'wazuh-alerts-*',
    buildBody: () => JSON.stringify({
      size: 0,
      track_total_hits: true,
      query: { bool: { filter: [{ range: { timestamp: { gte: `now-${since}` } } }, { range: { 'rule.level': { gte: level } } }] } },
      aggs: { by_rule: {
        terms: { field: 'rule.id', size: limit, order: [{ max_level: 'desc' }, { _count: 'desc' }] },
        aggs: {
          agents: { terms: { field: 'agent.name', size: 5 } },
          max_level: { max: { field: 'rule.level' } },
          first_seen: { min: { field: 'timestamp' } },
          last_seen: { max: { field: 'timestamp' } },
          sample: { top_hits: { size: 1, _source: ['rule.description', 'rule.mitre.id', 'rule.mitre.technique', 'rule.groups'] } },
        },
      } },
    }),
    mapResult: (json) => {
      const buckets = json && json.aggregations && json.aggregations.by_rule && json.aggregations.by_rule.buckets;
      if (!Array.isArray(buckets)) return { ok: false, message: 'indexer answer carried no aggregation buckets' };
      const groups = buckets.map((b) => {
        const top = b.sample && b.sample.hits && b.sample.hits.hits && b.sample.hits.hits[0];
        const rule = (top && top._source && top._source.rule) || {};
        return {
          rule_id: String(b.key),
          description: rule.description || '',
          level: b.max_level ? b.max_level.value : null,
          count: b.doc_count,
          agents: ((b.agents && b.agents.buckets) || []).map((a) => ({ name: a.key, count: a.doc_count })),
          first_seen: (b.first_seen && (b.first_seen.value_as_string || b.first_seen.value)) ?? null,
          last_seen: (b.last_seen && (b.last_seen.value_as_string || b.last_seen.value)) ?? null,
          mitre: { ids: arr(rule.mitre && rule.mitre.id), techniques: arr(rule.mitre && rule.mitre.technique) },
          groups: arr(rule.groups),
        };
      }).sort((a, b) => (b.level - a.level) || (b.count - a.count));
      const total = json.hits && json.hits.total ? json.hits.total.value : 0;
      return { ok: true, body: { success: true, window: since, min_level: level, groups, total_alerts: total }, payload: { groups: groups.length } };
    },
    okIntent: 'quox.wazuh.alerts.triage', failIntent: 'quox.wazuh.alerts.triage.failed', okPayload: { since, level, limit },
  }, deps);
}

/**
 * Coverage (WAZ-5): Bastion fleet hosts against Wazuh agents. A fleet host matches an agent by IP first, then by
 * case-insensitive name. A fleet or vulnerability-inventory read that fails is reported (fleet_error / vuln_error)
 * and its numbers are null, never a quiet zero. The manager's own agent 000 is not counted as an agent, but it does
 * cover the manager's own fleet host.
 */
let _fleetAllowanceCheck = null;
/** server.js registers the same bastion-fleet allowance gate the /fleet routes use: (orgId) => Promise<boolean>. */
function setFleetAllowanceCheck(fn) { _fleetAllowanceCheck = typeof fn === 'function' ? fn : null; }
/**
 * The fleet list is instance-wide, so an org may compare against it only when the registered check admits it.
 * -> 'yes' | 'no' (fleet_not_permitted) | 'no_fleet' (the org has no fleet hosts on this instance). Fails closed.
 */
async function _fleetAccess(orgId, deps) {
  if (typeof deps.includeFleet === 'boolean') return deps.includeFleet ? 'yes' : 'no';
  if (!_fleetAllowanceCheck) return 'no';
  try {
    const v = await _fleetAllowanceCheck(orgId);
    return v === true ? 'yes' : v === NO_FLEET_FOR_ORG ? 'no_fleet' : 'no';
  } catch { return 'no'; }
}
const NO_FLEET_FOR_ORG = 'no_fleet_for_org';
const NO_FLEET_NOTE = 'No Quox-managed servers are registered to this organisation on this Quox instance, so there is no server inventory to compare the Wazuh agents against. Disconnected agents and agents with no vulnerability inventory are still reported.';
/**
 * The check server.js registers. The instance fleet belongs to the instance operator (VULCAN
 * FND_01M6M9G55AAPS5DNBMVFRT906Z), so the SAME operator verdict as fleet_status and the /api/v1/fleet doors decides
 * first: another org has no fleet here ('no_fleet_for_org', never the operator's hosts); an unconfirmable verdict
 * fails closed (false). Only the operator org then also needs the bastion-fleet licence allowance.
 */
function fleetAccessCheck({ allowance, operatorVerdict }) {
  return async (orgId) => {
    let v;
    try { v = await operatorVerdict({ orgId }); } catch { return false; }
    if (v && v.verdict === 'not_operator') return NO_FLEET_FOR_ORG;
    if (!v || v.verdict !== 'operator') return false;
    try { return (await allowance(orgId)) === true; } catch { return false; }
  };
}

async function wazuhCoverage(orgId, deps = {}) {
  const failIntent = 'quox.wazuh.coverage.failed';
  const ar = await listAgents(orgId, { limit: '500', select: 'id,name,ip,status,lastKeepAlive' }, deps);
  const up = ar.body && ar.body.data;
  if (ar.status >= 400 || !ar.body || !ar.body.success || (ar.body.status >= 400) || (up && (up.error && up.error !== 0))) {
    if (ar.status >= 400 && ar.body && ar.body.success === false) return ar;
    const message = (up && (up.detail || up.title)) || (ar.body && (ar.body.error || ar.body.message)) || 'Wazuh agents read failed';
    return { status: 502, body: { success: false, error: 'wazuh_manager_error', message: String(message) }, aee: { type: 'error', intent: failIntent, payload: { error: 'wazuh_manager_error' } } };
  }
  const items = (up && up.data && up.data.affected_items) || [];
  const agents = items.filter((a) => String(a.id) !== '000');
  const manager = items.find((a) => String(a.id) === '000');

  let fleet = null; let fleetError; let noFleet = false;
  const access = await _fleetAccess(orgId, deps);
  if (access === 'no_fleet') noFleet = true;
  else if (access !== 'yes') fleetError = 'fleet_not_permitted';
  else {
    try { fleet = await (deps.listFleetAgents || _fleetAgents)(); } catch (err) { fleetError = err.message || String(err); }
  }

  let invIds = null; let vulnError;
  const vr = await wazuhIndexerRead(orgId, {
    logTag: 'Wazuh Coverage', index: 'wazuh-states-vulnerabilities-*',
    buildBody: () => JSON.stringify({ size: 0, aggs: { by_agent: { terms: { field: 'agent.id', size: 500 } } } }),
    mapResult: (json) => {
      const buckets = json && json.aggregations && json.aggregations.by_agent && json.aggregations.by_agent.buckets;
      return Array.isArray(buckets) ? { ok: true, body: buckets.map((b) => String(b.key)) } : { ok: false, message: 'indexer answer carried no aggregation buckets' };
    },
    okIntent: 'quox.wazuh.coverage', failIntent, okPayload: {},
  }, deps);
  if (vr.status === 200) invIds = new Set(vr.body);
  else vulnError = `${vr.body.error || 'wazuh_indexer_error'}: ${vr.body.message || ''}`.trim();

  const lc = (v) => String(v ?? '').toLowerCase();
  const matched = new Set();
  const missing = [];
  if (fleet) {
    for (const h of fleet) {
      const names = [h.host_id, h.hostname, h.name].filter(Boolean).map(lc);
      const hit = agents.find((a) => h.ip && a.ip && a.ip === h.ip) || agents.find((a) => names.includes(lc(a.name)));
      // The manager monitors itself as agent 000 (ip 127.0.0.1), so its own fleet host matches by name only.
      const isManager = !hit && manager && names.includes(lc(manager.name));
      if (hit) matched.add(String(hit.id)); else if (!isManager) missing.push({ host: h.host_id || h.hostname || h.name, ip: h.ip || null });
    }
  }
  const disconnected = agents.filter((a) => a.status === 'disconnected' || a.status === 'never_connected')
    .map((a) => ({ id: a.id, name: a.name, last_seen: a.lastKeepAlive || null }));
  const noVuln = invIds ? agents.filter((a) => !invIds.has(String(a.id))).map((a) => ({ id: a.id, name: a.name })) : [];
  const unknown = fleet ? agents.filter((a) => !matched.has(String(a.id))).map((a) => ({ id: a.id, name: a.name, ip: a.ip || null })) : [];
  const body = {
    success: true,
    summary: {
      fleet_hosts: fleet ? fleet.length : null, wazuh_agents: agents.length,
      covered: fleet ? fleet.length - missing.length : null, missing_agent: fleet ? missing.length : null,
      disconnected: disconnected.length, no_vuln_inventory: invIds ? noVuln.length : null,
    },
    missing_agent: missing, disconnected, no_vuln_inventory: noVuln, unknown_to_fleet: unknown,
  };
  if (fleetError) body.fleet_error = fleetError;
  if (noFleet) { body.no_fleet_for_org = true; body.fleet_note = NO_FLEET_NOTE; }
  if (vulnError) body.vuln_error = vulnError;
  return { status: 200, body, aee: { intent: 'quox.wazuh.coverage', payload: { fleet_hosts: body.summary.fleet_hosts, wazuh_agents: agents.length } } };
}

/**
 * Express handlers for the four routes, so the route and the tools call the same functions above.
 * `emitAEE(req, aee)` is the caller's evidence emitter. Each handler: auth is the caller's middleware;
 * it calls the read, emits the AEE the read returned, and answers with its status and body.
 */
function routeHandler(read, emitAEE) {
  return async (req, res) => {
    // The org is the authenticated principal's only; no fallback org (WAZ-2).
    const orgId = req.user && (req.user.org_id || req.user.orgId);
    if (!orgId) return res.status(403).json({ success: false, error: 'organisation required', error_code: 'org_required' });
    const r = await read(orgId, req.query);
    if (r.aee) emitAEE(req, r.aee);
    return res.status(r.status).json(r.body);
  };
}
const managerStatusRoute = (emitAEE) => routeHandler((orgId) => managerStatus(orgId), emitAEE);
const agentsRoute = (emitAEE) => routeHandler((orgId, q) => listAgents(orgId, sanitizeAgentsQuery(q)), emitAEE);
const alertsRoute = (emitAEE) => routeHandler((orgId, q) => listAlerts(orgId, q), emitAEE);
// WAZ P7: an optional decorate(orgId, body) adds cross-plugin context to a 200 body (lib/wazuhContext.js decorateTriage).
// A decorator failure never fails the read: the plain triage body is returned.
const triageRoute = (emitAEE, decorate) => routeHandler(async (orgId, q) => {
  const r = await module.exports.triageAlerts(orgId, q);
  if (typeof decorate === 'function' && r && r.status === 200) {
    try { return { ...r, body: await decorate(orgId, r.body) }; } catch (err) { console.warn('[Wazuh Triage] context failed (plain triage returned):', err && err.message); }
  }
  return r;
}, emitAEE);
const coverageRoute = (emitAEE) => routeHandler((orgId) => wazuhCoverage(orgId), emitAEE);
/**
 * VULCAN (vuln exceptions, ARGUS review): the exact query that counts CURRENT vulnerability-state rows for one
 * (CVE, package name, package version), term filters only (keyword fields: byte-exact, no analysis), size 0.
 */
function vulnMatchQuery({ cve, packageName, packageVersion }) {
  return JSON.stringify({ size: 0, track_total_hits: true, query: { bool: { filter: [
    { term: { 'vulnerability.id': String(cve) } },
    { term: { 'package.name': String(packageName) } },
    { term: { 'package.version': String(packageVersion) } },
  ] } } });
}

/** hits.total.value of a vulnMatchQuery answer, or { ok:false } for a malformed answer (never read as 0). */
function vulnMatchCount(json) {
  const v = json && json.hits && json.hits.total && json.hits.total.value;
  return Number.isInteger(v) && v >= 0 ? { ok: true, count: v } : { ok: false, message: 'indexer answer had no hits.total.value' };
}

/**
 * How many current vulnerability-state rows in this org exactly match (cve, package name, version), through the same
 * credentialed indexer read `quox wazuh vulns` uses. Resolves { count } or throws with the read's error (never 0 on failure).
 */
async function countVulnerabilityMatches(orgId, q, deps = {}) {
  const r = await wazuhIndexerRead(orgId, {
    logTag: 'Wazuh Vuln Exception Match', index: 'wazuh-states-vulnerabilities-*',
    buildBody: () => vulnMatchQuery(q),
    okIntent: 'quox.wazuh.vulnerability.match_count', failIntent: 'quox.wazuh.vulnerability.match_count.failed',
    okPayload: { cve: q.cve },
    mapResult: (json) => { const m = vulnMatchCount(json); return m.ok ? { ok: true, body: { success: true, count: m.count }, payload: { count: m.count } } : m; },
  }, deps);
  if (r.status !== 200 || !r.body || !Number.isInteger(r.body.count)) {
    throw new Error((r.body && (r.body.message || r.body.error)) || `vulnerability inventory read returned ${r.status}`);
  }
  return { count: r.body.count };
}

/**
 * WAZ P12 verify-to-close for a CVE: is this CVE still reported on these host(s) in the org's vulnerability states
 * (wazuh-states-vulnerabilities-*)? Term filters only: vulnerability.id = cve AND (agent.id in ids OR agent.name in
 * names). Resolves { state: 'present', hosts } | { state: 'gone' } | { state: 'unknown', error }. Any non-2xx, a
 * not-configured org, a malformed answer or a thrown read is 'unknown', never 'gone'. A check with no host is refused
 * (unknown): an org-wide count would answer a different question. Never throws.
 */
const CVE_ID_RE = /^CVE-\d{4}-\d{4,7}$/;
const CVE_PRESENCE_MAX_HOSTS = 500;
async function cvePresence(orgId, { cve, agentIds = [], agentNames = [] } = {}, deps = {}) {
  try {
    const id = String(cve || '').trim().toUpperCase();
    if (!CVE_ID_RE.test(id)) return { state: 'unknown', error: 'not a CVE id' };
    const ids = [...new Set((agentIds || []).map((a) => String(a ?? '').replace(/[^a-zA-Z0-9]/g, '')).filter(Boolean))].slice(0, CVE_PRESENCE_MAX_HOSTS);
    const names = [...new Set((agentNames || []).map((a) => String(a ?? '').replace(/[^a-zA-Z0-9._-]/g, '')).filter(Boolean))].slice(0, CVE_PRESENCE_MAX_HOSTS);
    // A host that had to be rewritten to fit the charset is a different host: checking it would answer 'gone' for a name
    // the indexer never held, and close the incident on a false negative. Refuse instead.
    const raw = [...(agentIds || []), ...(agentNames || [])].map((a) => String(a ?? '')).filter(Boolean);
    if (raw.some((a) => !/^[a-zA-Z0-9._-]+$/.test(a)) || (agentIds || []).some((a) => /[^a-zA-Z0-9]/.test(String(a ?? '')))) {
      return { state: 'unknown', error: 'host outside the agent charset' };
    }
    if (!ids.length && !names.length) return { state: 'unknown', error: 'no host to check' };
    const hostShould = [];
    if (ids.length) hostShould.push({ terms: { 'agent.id': ids } });
    if (names.length) hostShould.push({ terms: { 'agent.name': names } });
    const r = await wazuhIndexerRead(orgId, {
      logTag: 'Wazuh CVE Presence', index: 'wazuh-states-vulnerabilities-*',
      buildBody: () => JSON.stringify({ size: 100, track_total_hits: true, _source: ['agent.id', 'agent.name'], query: { bool: { filter: [
        { term: { 'vulnerability.id': id } },
        { bool: { should: hostShould, minimum_should_match: 1 } },
      ] } } }),
      okIntent: 'quox.wazuh.vulnerability.presence', failIntent: 'quox.wazuh.vulnerability.presence.failed',
      okPayload: { cve: id },
      mapResult: (json) => {
        const m = vulnMatchCount(json);
        if (!m.ok) return m;
        const hits = Array.isArray(json.hits.hits) ? json.hits.hits : [];
        const hosts = [];
        for (const h of hits) {
          const a = (h && h._source && h._source.agent) || {};
          const label = a.name || a.id;
          if (label != null && !hosts.includes(String(label))) hosts.push(String(label));
        }
        return { ok: true, body: { success: true, count: m.count, hosts }, payload: { count: m.count } };
      },
    }, deps);
    if (r.status !== 200 || !r.body || !Number.isInteger(r.body.count)) {
      return { state: 'unknown', error: (r.body && (r.body.message || r.body.error || r.body.code)) || `vulnerability state read returned ${r.status}` };
    }
    if (r.body.count === 0) {
      // VULCAN (2026-11-17): zero CVE docs is only 'gone' if the indexer holds vulnerability state for EVERY host at all.
      // A removed, renamed or never-scanned agent (or one with the module off) has no state docs, so the CVE query
      // would also read 0 and close the incident on nothing. Positive control: one count per host, no CVE term.
      const c = await wazuhIndexerRead(orgId, {
        logTag: 'Wazuh CVE Presence control', index: 'wazuh-states-vulnerabilities-*',
        buildBody: () => JSON.stringify({ size: 0, track_total_hits: false, query: { bool: { filter: [{ bool: { should: hostShould, minimum_should_match: 1 } }] } },
          aggs: { by_id: { terms: { field: 'agent.id', size: CVE_PRESENCE_MAX_HOSTS } }, by_name: { terms: { field: 'agent.name', size: CVE_PRESENCE_MAX_HOSTS } } } }),
        okIntent: 'quox.wazuh.vulnerability.presence', failIntent: 'quox.wazuh.vulnerability.presence.failed',
        okPayload: { cve: id, control: true },
        mapResult: (json) => {
          const a = json && json.aggregations;
          const keys = (agg) => (a && a[agg] && Array.isArray(a[agg].buckets) ? a[agg].buckets.filter((b) => b && b.doc_count > 0).map((b) => String(b.key)) : null);
          const byId = keys('by_id'); const byName = keys('by_name');
          if (!byId || !byName) return { ok: false, message: 'malformed control answer' };
          return { ok: true, body: { success: true, ids: byId, names: byName }, payload: {} };
        },
      }, deps);
      if (c.status !== 200 || !c.body || !Array.isArray(c.body.ids) || !Array.isArray(c.body.names)) {
        return { state: 'unknown', error: (c.body && (c.body.message || c.body.error || c.body.code)) || `vulnerability state control read returned ${c.status}` };
      }
      const missing = [...ids.filter((x) => !c.body.ids.includes(x)), ...names.filter((x) => !c.body.names.includes(x))];
      if (missing.length) return { state: 'unknown', error: `host has no vulnerability state: ${missing.slice(0, 10).join(', ')}` };
      return { state: 'gone' };
    }
    return { state: 'present', hosts: r.body.hosts.length ? r.body.hosts : [...names, ...ids].slice(0, 20) };
  } catch (err) {
    return { state: 'unknown', error: (err && err.message) || String(err) };
  }
}

const vulnerabilitiesRoute = (emitAEE) => routeHandler((orgId, q) => listVulnerabilities(orgId, q), emitAEE);
const vulnerabilityPriorityRoute = (emitAEE) => routeHandler((orgId, q) => vulnerabilityPriority(orgId, q), emitAEE);

module.exports = { vulnMatchQuery, vulnMatchCount, countVulnerabilityMatches, cvePresence, sanitizeAgentsQuery, managerStatusRoute, agentsRoute, alertsRoute, triageRoute, coverageRoute, vulnerabilitiesRoute, vulnerabilityPriorityRoute, vulnerabilityPriority, getWazuhToken, credentialStoreUnavailableBody, managerStatus, listAgents, listAlerts, triageAlerts, wazuhCoverage, setFleetAllowanceCheck, fleetAccessCheck, listVulnerabilities, WAZUH_READ_STATUS, _clearTokenCache };

// ---- WAZ P4: more manager API reads for ARGUS (agent detail, FIM, SCA, rootcheck, summary) ----
// Manager API only (no indexer). Same shape as the reads above: { status, body, aee }, never throws.
// Path segments are validated here, never interpolated raw: an agent id is 1-8 alphanumerics.
const AGENT_ID_RE = /^[a-zA-Z0-9]{1,8}$/;
const POLICY_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

function _badInput(message, failIntent) {
  return { status: 400, body: { success: false, code: 'wazuh_bad_query', error: 'wazuh_bad_query', message }, aee: { type: 'error', intent: failIntent, payload: { error: 'wazuh_bad_query' } } };
}

function _lim(v, dflt, max) { return Math.min(Math.max(parseInt(v, 10) || dflt, 1), max); }

/** One agent in full. opts: { agent_id } or { name }. */
function getAgent(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.agent.get.failed';
  if (opts.agent_id != null && opts.agent_id !== '') {
    if (!AGENT_ID_RE.test(String(opts.agent_id))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
    return _managerRead(orgId, `/agents?${new URLSearchParams({ agents_list: String(opts.agent_id) })}`, 'quox.wazuh.agent.get', fail, () => ({ agent_id: String(opts.agent_id) }), deps);
  }
  if (opts.name) return _managerRead(orgId, `/agents?${new URLSearchParams({ name: String(opts.name).slice(0, 253) })}`, 'quox.wazuh.agent.get', fail, () => ({ name: String(opts.name).slice(0, 253) }), deps);
  return Promise.resolve(_badInput('agent_id or name is required', fail));
}

/** File integrity (syscheck) entries for one agent. opts: { agent_id, limit, search, file }. */
function listSyscheck(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.syscheck.list.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  const q = { limit: String(_lim(opts.limit, 50, 500)) };
  if (opts.search) q.search = String(opts.search).slice(0, 200);
  if (opts.file) q.file = String(opts.file).slice(0, 500);
  return _managerRead(orgId, `/syscheck/${opts.agent_id}?${new URLSearchParams(q)}`, 'quox.wazuh.syscheck.list', fail, () => ({ agent_id: String(opts.agent_id), limit: q.limit }), deps);
}

/** SCA policies for one agent. */
function listSca(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.sca.check.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  return _managerRead(orgId, `/sca/${opts.agent_id}`, 'quox.wazuh.sca.check', fail, () => ({ agent_id: String(opts.agent_id) }), deps);
}

/** Failed SCA checks of one policy on one agent. opts: { agent_id, policy_id, limit }. */
function listScaFailedChecks(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.sca.check.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  if (!POLICY_ID_RE.test(String(opts.policy_id || ''))) return Promise.resolve(_badInput('policy_id has disallowed characters', fail));
  const q = new URLSearchParams({ result: 'failed', limit: String(_lim(opts.limit, 100, 500)) });
  return _managerRead(orgId, `/sca/${opts.agent_id}/checks/${opts.policy_id}?${q}`, 'quox.wazuh.sca.check', fail, () => ({ agent_id: String(opts.agent_id), policy_id: String(opts.policy_id) }), deps);
}

/** Rootcheck findings for one agent. opts: { agent_id, limit }. */
function listRootcheck(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.rootcheck.list.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  return _managerRead(orgId, `/rootcheck/${opts.agent_id}?${new URLSearchParams({ limit: String(_lim(opts.limit, 50, 500)) })}`, 'quox.wazuh.rootcheck.list', fail, () => ({ agent_id: String(opts.agent_id) }), deps);
}

/** Fleet-wide agent counts by connection state. */
function agentsSummaryStatus(orgId, deps = {}) {
  return _managerRead(orgId, '/agents/summary/status', 'quox.wazuh.agents.summary', 'quox.wazuh.agents.summary.failed', () => ({}), deps);
}

/** Agent overview: OS, version and group distribution plus the last registered agent. */
function agentsOverview(orgId, deps = {}) {
  return _managerRead(orgId, '/overview/agents', 'quox.wazuh.agents.summary', 'quox.wazuh.agents.summary.failed', () => ({ view: 'overview' }), deps);
}

Object.assign(module.exports, { getAgent, listSyscheck, listSca, listScaFailedChecks, listRootcheck, agentsSummaryStatus, agentsOverview, AGENT_ID_RE });

// WAZUH-AUDIT 2026-11-15: the agent's own inventory (syscollector), for diagnosing a host the org cannot read over the
// fleet. Manager API only, the org's own credential; nothing runs on the host.
/** Listening ports one agent reported. opts: { agent_id, limit }. */
function listListeningPorts(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.syscollector.read.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  const q = new URLSearchParams({ state: 'listening', limit: String(_lim(opts.limit, 50, 200)) });
  return _managerRead(orgId, `/syscollector/${opts.agent_id}/ports?${q}`, 'quox.wazuh.syscollector.read', fail, () => ({ agent_id: String(opts.agent_id), view: 'ports' }), deps);
}

/** Process names one agent reported (names and owner only, never command lines). opts: { agent_id, limit }. */
function listProcesses(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.syscollector.read.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  const q = new URLSearchParams({ limit: String(_lim(opts.limit, 500, 1000)), select: 'name,euser' });
  return _managerRead(orgId, `/syscollector/${opts.agent_id}/processes?${q}`, 'quox.wazuh.syscollector.read', fail, () => ({ agent_id: String(opts.agent_id), view: 'processes' }), deps);
}

/**
 * WAZ P12 R2: the packages one agent reports installed, filtered by exact name (name, version, architecture, format
 * only). opts: { agent_id, name }. The package name must already be a Debian package name (lib/wazuhPatchProposal.js).
 */
const PACKAGE_NAME_RE = /^[a-z0-9][a-z0-9+.-]{0,127}$/;
function listPackages(orgId, opts = {}, deps = {}) {
  const fail = 'quox.wazuh.syscollector.read.failed';
  if (!AGENT_ID_RE.test(String(opts.agent_id || ''))) return Promise.resolve(_badInput('agent_id must be 1-8 letters or digits', fail));
  if (!PACKAGE_NAME_RE.test(String(opts.name || ''))) return Promise.resolve(_badInput('name must be a Debian package name', fail));
  const q = new URLSearchParams({ name: String(opts.name), select: 'name,version,architecture,format', limit: '20' });
  return _managerRead(orgId, `/syscollector/${opts.agent_id}/packages?${q}`, 'quox.wazuh.syscollector.read', fail, () => ({ agent_id: String(opts.agent_id), view: 'packages' }), deps);
}

Object.assign(module.exports, { listListeningPorts, listProcesses, listPackages });
