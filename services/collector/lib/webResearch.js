'use strict';

/**
 * webResearch.js: provider-agnostic web search and page read for the research
 * agent (SCHOLAR). Backs the web_search and web_read agent tools.
 *
 * Search provider is an org platform setting (RESEARCH_SEARCH_PROVIDER:
 * none | searxng | brave | tavily). Keys come from the org vault through
 * providerKeys, never from process.env, and are never logged. Page reads go
 * through the collector egress guard on EVERY redirect hop, and so does the search
 * provider fetch (FND_01M5AAZNW7E1S4N7RPFFF8J6VP).
 *
 * Evidence: each call emits an AEE envelope (quox.research.search or
 * quox.research.read) carrying provider, query or host and a result count.
 * Page content is never put in evidence.
 */

const configResolver = require('./configResolver.js');
const net = require('node:net');
const { pinnedFetch, pinnedLookup } = require('./pinnedHttp.js');
const { alwaysDeniedIpReason, interfaceCidrs, isSingleLabelHost } = require('./agentFetchEgressPolicy.js');

const NO_PROVIDER = {
  success: false,
  error: 'no_search_provider',
  message: 'Web search is not set up for this organisation. An admin can choose a provider in Settings (RESEARCH_SEARCH_PROVIDER).',
};

const MAX_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10000;
const MAX_HOPS = 3;
const TITLE_MAX = 200;
const SNIPPET_MAX = 400;
const QUERY_MAX = 400;

function clip(v, n) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
}

function normalise(items) {
  return items
    .filter((i) => i && i.url)
    .map((i) => ({ title: clip(i.title, TITLE_MAX), url: String(i.url).trim(), snippet: clip(i.snippet, SNIPPET_MAX) }));
}

// SDK-TEAM #5002: the org agent-fetch allowlist store (same instance as web_fetch_allowlisted), wired once at startup.
let _allowlistStore = null;
// FND_01M5AE7GAQBRAPE798VNYAFS39: the server's audit sink (storeAuditEnvelope), wired once at startup like
// web_fetch_allowlisted's. A normal delegated turn carries no ctx.emitEnvelope, so without this a refused egress
// attempt left no AEE record.
let _audit = null;
function configureWebResearch({ store, audit } = {}) {
  if (store && typeof store.matchEntry === 'function') _allowlistStore = store;
  if (typeof audit === 'function') _audit = audit;
}

function resolveDeps(deps = {}) {
  return {
    allowlistStore: deps.agentFetchAllowlistStore || _allowlistStore,
    resolver: deps.resolver || require('node:dns').promises,
    networkInterfaces: deps.networkInterfaces || undefined,
    fetchImpl: deps.fetchImpl || pinnedFetch,
    getSetting: deps.getSetting || ((orgId, key) => {
      try { const r = configResolver.getSetting(orgId, key); return r && typeof r.value === 'string' ? r.value : ''; } catch { return ''; }
    }),
    getProviderKeys: deps.getProviderKeys || (async () => ({})),
    assertSafeEgressHost: deps.assertSafeEgressHost || ((h) => require('./securityDomainVerification.js').assertSafeEgressHost(h)),
    emit: deps.emit || null,
    // #1381: provenance gate and read hook, wired by the web_read tool; absent (direct callers, tests) means no gate
    authorizeUrl: typeof deps.authorizeUrl === 'function' ? deps.authorizeUrl : null,
    onRead: typeof deps.onRead === 'function' ? deps.onRead : null,
    onContent: typeof deps.onContent === 'function' ? deps.onContent : null,
    onReadRecord: typeof deps.onReadRecord === 'function' ? deps.onReadRecord : null, // QINTEL-3: the durable read row
    agentId: deps.agentId || null,
    userId: deps.userId || null,
  };
}

// DNS pinning: connect to the address the guard just checked. The real guard always returns {ips} (and throws
// when there are none); an injected guard that returns nothing simply yields an unpinned init.
function pinFor(host, checked) {
  const ip = checked && Array.isArray(checked.ips) ? checked.ips[0] : null;
  return ip ? { lookup: pinnedLookup(host, ip) } : {};
}

// QINTEL-3: returns the stored envelope id when the sink reports one ({ stored, id } from storeAuditEnvelope), else null.
const storedId = (r) => (r && typeof r === 'object' && r.stored !== false && (r.id || r.envelope_id)) ? String(r.id || r.envelope_id) : null;
async function emitEvidence(d, intent, payload) {
  if (d.emit) {
    try { return storedId(await d.emit({ intent, payload })); } catch { /* evidence is best-effort */ }
    return null;
  }
  if (!_audit) return null;
  try {
    return storedId(await _audit({
      type: 'event', from: `agent.${d.agentId || 'unknown'}`, to: 'audit.system', intent,
      corr: `RESEARCH_${d.orgId || 'noorg'}`,
      payload: { org_id: d.orgId || null, agent_id: d.agentId || null, ...payload },
    }));
  } catch (err) { console.error(`[webResearch] ${intent} receipt failed: ${err.message}`); }
  return null;
}

// FND_01M5AAZNW7E1S4N7RPFFF8J6VP: the provider fetch goes through the egress guard on EVERY hop, exactly like
// web_read (RESEARCH_SEARXNG_URL is an org setting and could point inside the network): manual redirects re-checked
// up to MAX_HOPS, a timeout per hop, and the body capped at MAX_BYTES before it is parsed.
//
// SDK-TEAM #5002: for the SearXNG provider only, an origin the org's agent fetch allowlist names WITH allow_private
// (instance-admin set) may resolve to a private address. The always-denied set (loopback, link-local/metadata, the
// collector's own CIDRs, Docker bridge, single-label hosts) is refused even then, and a redirect may not leave that origin.
async function assertPrivateOriginHost(d, host) {
  if (isSingleLabelHost(host)) throw new Error(`blocked_host: ${host} is a single-label hostname (a container or service name), always refused`);
  let ips;
  if (net.isIP(host)) ips = [host];
  else {
    try { ips = (await d.resolver.lookup(host, { all: true })).map((r) => r.address); } catch { throw new Error(`dns_resolution_failed: ${host}`); }
  }
  if (!ips.length) throw new Error(`no_dns_records: ${host}`);
  const own = interfaceCidrs(d.networkInterfaces);
  for (const ip of ips) {
    const why = alwaysDeniedIpReason(ip, own);
    if (why) throw new Error(`blocked_host: ${host}: ${why}; always refused, whoever allowlisted it`);
  }
  return { ips };
}

function privateOriginFor(d, orgId, url) {
  if (!d.allowlistStore || !orgId) return null;
  try {
    const entry = d.allowlistStore.matchEntry({ orgId, url: url.toString() });
    return entry && entry.allow_private ? url.origin : null;
  } catch { return null; }
}

async function getJson(d, url, init, opts = {}) {
  let current = new URL(url);
  const privateOrigin = opts.allowPrivateFromAllowlist ? privateOriginFor(d, opts.orgId, current) : null;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('invalid_url: only http and https');
    const bare = current.hostname.replace(/^\[|\]$/g, '');
    if (privateOrigin && current.origin !== privateOrigin) throw new Error(`blocked_host: redirect to ${bare} leaves the admin-named origin`);
    const checked = privateOrigin ? await assertPrivateOriginHost(d, bare) : await d.assertSafeEgressHost(bare);
    const res = await d.fetchImpl(current.toString(), { ...init, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), ...pinFor(bare, checked) });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers && res.headers.get && res.headers.get('location');
      if (!loc) throw new Error('bad_redirect');
      if (hop === MAX_HOPS) throw new Error('too_many_redirects');
      current = new URL(loc, current);
      continue;
    }
    if (!res.ok) throw new Error(`search provider returned HTTP ${res.status}`);
    // a real fetch Response always has a body (capped); a bare { json } object (injected fetch) is parsed as given
    const capped = (res.body && typeof res.body.getReader === 'function') || typeof res.text === 'function';
    return capped ? JSON.parse(await readBodyCapped(res)) : res.json();
  }
  throw new Error('too_many_redirects');
}

const PROVIDERS = {
  async searxng(d, { query, count, orgId }) {
    const base = clip(d.getSetting(orgId, 'RESEARCH_SEARXNG_URL'), 300).replace(/\/+$/, '');
    if (!base) return null;
    const j = await getJson(d, `${base}/search?q=${encodeURIComponent(query)}&format=json`, { headers: { Accept: 'application/json' } }, { orgId, allowPrivateFromAllowlist: true });
    return normalise((j.results || []).slice(0, count).map((r) => ({ title: r.title, url: r.url, snippet: r.content })));
  },
  async brave(d, { query, count, orgId }) {
    const key = (await d.getProviderKeys(orgId))?.brave_api_key;
    if (!key) return null;
    const j = await getJson(d, `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
    });
    return normalise(((j.web && j.web.results) || []).slice(0, count).map((r) => ({ title: r.title, url: r.url, snippet: r.description })));
  },
  async tavily(d, { query, count, orgId }) {
    const key = (await d.getProviderKeys(orgId))?.tavily_api_key;
    if (!key) return null;
    const j = await getJson(d, 'https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query, max_results: count }),
    });
    return normalise((j.results || []).slice(0, count).map((r) => ({ title: r.title, url: r.url, snippet: r.content })));
  },
};

async function webSearch({ query, count = 6 } = {}, { orgId, deps } = {}) {
  const d = resolveDeps(deps);
  d.orgId = orgId || null;
  const q = clip(query, QUERY_MAX);
  if (!q) return { success: false, error: 'query is required' };
  const n = Math.min(Math.max(parseInt(count, 10) || 6, 1), 10);
  const provider = clip(d.getSetting(orgId, 'RESEARCH_SEARCH_PROVIDER'), 20) || 'none';
  const impl = PROVIDERS[provider];
  if (!impl) return { ...NO_PROVIDER };
  let results;
  try {
    results = await impl(d, { query: q, count: n, orgId });
  } catch (err) {
    const msg = clip(err && err.message, 200);
    const blocked = /blocked_host|dns_resolution_failed|no_dns_records/.test(msg);
    await emitEvidence(d, 'quox.research.search', { provider, query: q, resultCount: 0, ok: false, error: blocked ? 'blocked_host' : 'search_failed', reason: msg });
    if (blocked) return { success: false, error: 'blocked_host', message: `Web search refused (${provider}): ${msg}` };
    return { success: false, error: 'search_failed', message: `Web search failed (${provider}): ${msg}` };
  }
  if (results === null) return { ...NO_PROVIDER };
  await emitEvidence(d, 'quox.research.search', { provider, query: q, resultCount: results.length, ok: true });
  return { success: true, provider, query: q, count: results.length, results };
}

let _td = null;
function turndown() {
  if (!_td) {
    const TurndownService = require('turndown'); // lazy: heavy, first use only
    _td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
    _td.remove(['script', 'style', 'nav', 'footer', 'iframe', 'noscript', 'svg', 'form']);
  }
  return _td;
}

function stripBoilerplate(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|nav|footer|noscript|svg)\b[\s\S]*?<\/\1>/gi, '');
}

// maxBytes: per-call cap (CO-P1 brand stylesheets use 500 KB); webRead and getJson keep the 2 MB default.
async function readBodyCapped(res, maxBytes = MAX_BYTES) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } throw new Error('too_large'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text) > maxBytes) throw new Error('too_large');
  return text;
}

async function webRead({ url, maxChars = 12000 } = {}, { orgId, deps } = {}) {
  const d = resolveDeps(deps);
  d.orgId = orgId || null;
  const limit = Math.min(Math.max(parseInt(maxChars, 10) || 12000, 500), 50000);
  let current;
  try { current = new URL(String(url || '').trim()); } catch { return { success: false, error: 'invalid_url' }; }

  // #1381: only a URL with provenance (the user's words, a web_search result, a link on an already-read host)
  if (d.authorizeUrl && !d.authorizeUrl(current.toString())) {
    await emitEvidence(d, 'quox.research.read', { host: current.hostname, ok: false, resultCount: 0, error: 'unsourced_url' });
    return { success: false, error: 'unsourced_url', message: `Refused ${clip(current.toString(), 200)}: not from a search result, a link on a read page, a trusted source or your own message. Search first: call web_search (or delegate to the research agent) and read a result URL.` };
  }

  let res = null;
  let host = current.hostname;
  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      if (current.protocol !== 'http:' && current.protocol !== 'https:') return { success: false, error: 'invalid_url', message: 'Only http and https URLs can be read.' };
      host = current.hostname;
      const checked = await d.assertSafeEgressHost(host);
      res = await d.fetchImpl(current.toString(), {
        redirect: 'manual',
        ...pinFor(host, checked),
        headers: { Accept: 'text/html,text/plain;q=0.9,application/json;q=0.9', 'User-Agent': 'QuoxResearch/1.0' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers && res.headers.get && res.headers.get('location');
        if (!loc) return { success: false, error: 'bad_redirect' };
        if (hop === MAX_HOPS) return { success: false, error: 'too_many_redirects' };
        current = new URL(loc, current);
        continue;
      }
      break;
    }
  } catch (err) {
    const msg = clip(err && err.message, 200);
    const blocked = /blocked_host|dns_resolution_failed|no_dns_records/.test(msg);
    await emitEvidence(d, 'quox.research.read', { host, ok: false, resultCount: 0, error: blocked ? 'blocked_host' : 'fetch_failed', reason: msg });
    if (blocked) return { success: false, error: 'blocked_host', message: msg };
    return { success: false, error: 'fetch_failed', message: msg };
  }

  if (!res.ok) {
    await emitEvidence(d, 'quox.research.read', { host, ok: false, resultCount: 0, error: 'http_error', status: res.status });
    return { success: false, error: 'http_error', message: `The page returned HTTP ${res.status}.` };
  }
  const ctype = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();
  const isHtml = ctype.includes('text/html') || ctype.includes('application/xhtml');
  const isText = ctype.startsWith('text/plain');
  // #1382: JSON feeds (the CISA KEV catalogue) are readable text; application/json and any +json type.
  const isJson = /^application\/(?:[\w.-]+\+)?json\b/.test(ctype);
  if (!isHtml && !isText && !isJson) {
    await emitEvidence(d, 'quox.research.read', { host, ok: false, resultCount: 0, error: 'unsupported_content_type' });
    return { success: false, error: 'unsupported_content_type', message: `Cannot read content type "${clip(ctype, 60) || 'unknown'}".` };
  }

  let raw;
  try { raw = await readBodyCapped(res); } catch (err) {
    await emitEvidence(d, 'quox.research.read', { host, ok: false, resultCount: 0, error: err.message === 'too_large' ? 'too_large' : 'fetch_failed' });
    return err.message === 'too_large'
      ? { success: false, error: 'too_large', message: 'The page is larger than 2 MB.' }
      : { success: false, error: 'fetch_failed', message: clip(err.message, 200) };
  }

  let title = '';
  let md;
  if (isHtml) {
    const m = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    title = clip(m ? m[1] : '', TITLE_MAX);
    md = turndown().turndown(stripBoilerplate(raw)).replace(/\n{3,}/g, '\n\n').trim();
  } else if (isJson) {
    // pretty-printed so a clipped read still breaks at readable boundaries; a body that does not parse is returned as sent
    try { md = JSON.stringify(JSON.parse(raw), null, 2); } catch { md = raw.trim(); }
  } else {
    md = raw.trim();
  }
  const truncated = md.length > limit;
  const envelopeId = await emitEvidence(d, 'quox.research.read', { host, ok: true, resultCount: 1 });
  const fetchedAt = new Date().toISOString();
  // QINTEL-3: the read's provenance row carries the envelope id and a hash of the full extracted text (not the page).
  const contentHash = `sha256:${require('node:crypto').createHash('sha256').update(md).digest('hex')}`;
  if (d.onRead) { try { d.onRead(String(url).trim(), current.toString()); } catch { /* provenance is best-effort */ } }
  if (d.onReadRecord) { try { d.onReadRecord({ url: String(url).trim(), finalUrl: current.toString(), envelopeId, contentHash, fetchedAt, ...(d.userId ? { userId: d.userId } : {}) }); } catch { /* provenance is best-effort */ } }
  if (d.onContent) { try { d.onContent(md); } catch { /* provenance is best-effort */ } }
  return {
    success: true,
    url: String(url).trim(),
    final_url: current.toString(),
    title,
    content_markdown: truncated ? md.slice(0, limit) : md,
    truncated,
    fetched_at: fetchedAt,
    ...(envelopeId ? { envelope_id: envelopeId } : {}),
  };
}

// CO-P1 (Brand Canon ingest): the same guarded hop loop as webRead, but it hands back the RAW body (webRead turns
// HTML into markdown and drops <style>, which the brand palette extraction needs). Every hop: http(s) only, the
// egress guard, a DNS pin to the checked address, manual redirects (MAX_HOPS), a per-hop timeout. The body is read
// only for a 2xx and capped at maxBytes. `sameOrigin` (an origin string) refuses any hop that leaves it (a page's
// stylesheets). `beforeHop(url)` runs on every hop before the egress guard and throws to refuse. Throws on refusal or failure (messages: invalid_url, blocked_host..., cross_origin..., bad_redirect,
// too_many_redirects, too_large, or the fetch error); a non-2xx comes back as { ok: false, status } with no body.
async function fetchGuarded(url, { deps, maxBytes = MAX_BYTES, timeoutMs = FETCH_TIMEOUT_MS, accept = 'text/html,text/plain;q=0.9', sameOrigin = null, userAgent = 'QuoxBrandIngest/1.0', beforeHop = null } = {}) {
  const d = resolveDeps(deps);
  let current;
  try { current = new URL(String(url || '').trim()); } catch { throw new Error('invalid_url'); }
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error('invalid_url: only http and https');
    const bare = current.hostname.replace(/^\[|\]$/g, '');
    if (sameOrigin && current.origin !== sameOrigin) throw new Error(`cross_origin: ${bare} is not ${sameOrigin}`);
    if (typeof beforeHop === 'function') await beforeHop(current); // caller policy (ports, org rules); throws to refuse
    const checked = await d.assertSafeEgressHost(bare);
    const res = await d.fetchImpl(current.toString(), {
      redirect: 'manual',
      ...pinFor(bare, checked),
      headers: { Accept: accept, 'User-Agent': userAgent },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers && res.headers.get && res.headers.get('location');
      if (!loc) throw new Error('bad_redirect');
      if (hop === MAX_HOPS) throw new Error('too_many_redirects');
      current = new URL(loc, current);
      continue;
    }
    const contentType = String((res.headers && res.headers.get && res.headers.get('content-type')) || '').toLowerCase();
    if (!res.ok) return { ok: false, status: res.status, finalUrl: current.toString(), contentType, body: '' };
    const body = await readBodyCapped(res, maxBytes);
    return { ok: true, status: res.status, finalUrl: current.toString(), contentType, body, bytes: Buffer.byteLength(body) };
  }
  throw new Error('too_many_redirects');
}

module.exports = { webSearch, webRead, fetchGuarded, NO_PROVIDER, configureWebResearch };
