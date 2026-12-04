'use strict';

/**
 * researchProvenance.js (#1381): where a web_read URL may come from.
 *
 * The 30-turn web-research benchmark saw the orchestrator call web_read on a GUESSED URL in 13 turns and never
 * search or delegate. The prompt cannot enforce that; this registry can. Per conversation it remembers:
 *   (a) URLs and bare domains the user wrote (any path on a user-named host is fine),
 *   (b) the exact URLs a web_search returned,
 *   (c) hosts of pages already read via (a) or (b) (a link on the same host is fine).
 * web_read consults isSourced() before any egress. Nothing here authorises anything else.
 * Bounded and TTL'd like approvalTurnContext.
 *
 * QINTEL-3: when a durable store is configured (researchProvenanceStore.js, wired by server.js) and the caller
 * passes its org ({ orgId }), every fact is ALSO written org-scoped, and isSourced(conv, url, trusted, orgId)
 * consults the store when memory says no. Same four rules, same conversation, same org: never wider.
 */

const TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CONV = 2000;
const MAX_URLS = 400;
const _byConv = new Map();
let _storeRef = null;
/**
 * Wire the durable store (server.js, at boot). A function is a lazy getter (the collector opens aeeDb after route
 * registration); it may return null. null turns it off (memory only, the pre-QINTEL-3 behaviour).
 */
function configureStore(storeOrGetter) { _storeRef = storeOrGetter || null; }
function currentStore() {
  if (typeof _storeRef !== 'function') return _storeRef;
  try { return _storeRef() || null; } catch { return null; }
}
// A store write is best-effort: a failure leaves memory as the only record (never a wider gate).
function persist(meta, conv, fn) {
  const orgId = meta && meta.orgId;
  const _store = currentStore();
  if (!_store || !orgId || conv == null || conv === '') return;
  try { fn(_store, { orgId: String(orgId), conversationId: String(conv), agentId: (meta && meta.agentId) || null, userId: (meta && meta.userId) || null }); } catch (err) {
    try { console.warn(`[researchProvenance] durable write failed: ${err && err.message}`); } catch { /* logging only */ }
  }
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]]+|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s<>"'`)\]]*)?(?=$|[\s,;:!?)'"`\]])/gi;

const CONTENT_URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;

function hostOf(u) {
  try {
    const x = new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`);
    return x.hostname.toLowerCase().replace(/^www\./, '');
  } catch { return ''; }
}
function norm(u) {
  try {
    const x = new URL(String(u).trim());
    x.hash = '';
    return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}${x.search}`;
  } catch { return ''; }
}
function entry(conv, create) {
  const key = conv == null ? '' : String(conv);
  if (!key) return null;
  const now = Date.now();
  let e = _byConv.get(key);
  if (e && now - e.at > TTL_MS) { _byConv.delete(key); e = undefined; }
  if (!e && create) {
    e = { userHosts: new Set(), urls: new Set(), readHosts: new Set(), searched: false, at: now };
    _byConv.set(key, e);
    while (_byConv.size > MAX_CONV) _byConv.delete(_byConv.keys().next().value);
  }
  if (e) e.at = now;
  return e || null;
}

/** The user's own words: every URL or bare domain in them sources its host. */
function noteUserText(conv, text, meta) {
  const e = entry(conv, true);
  if (!e) return;
  const hosts = [];
  for (const m of String(text || '').match(URL_RE) || []) {
    const h = hostOf(m.replace(/[.,;:!?]+$/, ''));
    if (h && e.userHosts.size < MAX_URLS) { e.userHosts.add(h); hosts.push(h); }
  }
  if (hosts.length) persist(meta, conv, (_store, k) => _store.addSources({ ...k, kind: 'user_host', values: hosts }));
}
/** A web_search result list: the exact URLs it returned. */
function noteSearchResults(conv, results, meta) {
  const e = entry(conv, true);
  if (!e) return;
  e.searched = true; // C3: the curated trusted list only applies once a search has run in this conversation
  const urls = [];
  for (const r of Array.isArray(results) ? results : []) {
    const n = r && r.url ? norm(r.url) : '';
    if (n && e.urls.size < MAX_URLS) { e.urls.add(n); urls.push(n); }
  }
  persist(meta, conv, (_store, k) => { _store.markSearched(k); if (urls.length) _store.addSources({ ...k, kind: 'url', values: urls }); });
}
/** A page that was read: its host (and its final host after redirects) sources same-host links. */
function noteRead(conv, url, finalUrl, meta) {
  const e = entry(conv, true);
  if (!e) return;
  const hosts = [];
  for (const u of [url, finalUrl]) { const h = hostOf(u || ''); if (h && e.readHosts.size < MAX_URLS) { e.readHosts.add(h); hosts.push(h); } }
  if (hosts.length) persist(meta, conv, (_store, k) => _store.addSources({ ...k, kind: 'read_host', values: hosts }));
}
/** #A: every URL in the CONTENT of a page read this conversation (markdown links, bare URLs, any host) is sourced. */
function noteReadContent(conv, content, meta) {
  const e = entry(conv, true);
  if (!e) return;
  const urls = [];
  for (const m of String(content || '').match(CONTENT_URL_RE) || []) {
    if (e.urls.size >= MAX_URLS) break;
    const n = norm(m.replace(/[.,;:!?*_'"]+$/, ''));
    if (n) { e.urls.add(n); urls.push(n); }
  }
  if (urls.length) persist(meta, conv, (_store, k) => _store.addSources({ ...k, kind: 'url', values: urls }));
}
/** QINTEL-3: the reads recorded for one org + conversation ([] without a store, an org or a conversation). */
function listReads({ orgId, userId, conversationId, limit } = {}) {
  const _store = currentStore();
  if (!_store || !orgId || !userId || !conversationId) return [];
  return _store.listUserReads({ orgId, userId, conversationId, limit });
}
/** QINTEL-3: one durable row per successful web_read (org-scoped; no org or no store = nothing recorded). */
function recordRead(row) {
  const _store = currentStore();
  if (!_store || !row || !row.orgId || !row.conversationId) return null;
  try { return _store.recordRead(row); } catch (err) {
    try { console.warn(`[researchProvenance] read record failed: ${err && err.message}`); } catch { /* logging only */ }
    return null;
  }
}
/**
 * C3: the curated trusted research list. An entry is { domain, exact?, paths? }: the domain matches the host exactly or a
 * real subdomain (not subdomains when exact: true) (never a suffix trick like evilnist.gov or nist.gov.evil.com); `paths`, when present, restricts the
 * entry to those path prefixes (hosts that also serve user content, e.g. github.com).
 */
const DEFAULT_TRUSTED = require('./researchTrustedDefaults.js').DEFAULT_TRUSTED_ENTRIES;

/** Parse the RESEARCH_TRUSTED_DOMAINS setting (comma, space or newline separated `host` or `host/path-prefix` tokens). Empty means the default. */
function parseTrustedList(raw) {
  const out = [];
  for (const tok of String(raw == null ? '' : raw).split(/[\s,]+/)) {
    let t = tok.trim().toLowerCase().replace(/^https?:\/\//, '');
    const exact = t.startsWith('=');
    if (exact) t = t.slice(1).replace(/^https?:\/\//, '');
    if (!t) continue;
    const slash = t.indexOf('/');
    const domain = (slash < 0 ? t : t.slice(0, slash)).replace(/\.+$/, '');
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) continue; // a real DNS name; IP literals and junk are dropped
    const path = slash < 0 ? '' : t.slice(slash);
    out.push({ domain, ...(exact ? { exact: true } : {}), ...(path && path !== '/' ? { paths: [path] } : {}) });
  }
  return out.length ? out : null;
}

function pathMatches(path, prefix) {
  if (!path.startsWith(prefix)) return false;
  if (/[\/-]$/.test(prefix)) return true;
  return path.length === prefix.length || path[prefix.length] === '/';
}

function isTrustedResearchUrl(url, list) {
  let x;
  try { x = new URL(String(url).trim()); } catch { return false; }
  if (x.protocol !== 'https:' && x.protocol !== 'http:') return false;
  if (x.username || x.password) return false;
  const host = x.hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host.includes(':') || /^[0-9.]+$/.test(host) || /^\[/.test(host)) return false; // IP literals never match
  const path = x.pathname.toLowerCase();
  for (const t of Array.isArray(list) && list.length ? list : DEFAULT_TRUSTED) {
    const d = String(t.domain || '').toLowerCase();
    if (!d || !(host === d || (!t.exact && host.endsWith('.' + d)))) continue;
    if (!t.paths || !t.paths.length) return true;
    if (t.paths.some((p) => pathMatches(path, String(p).toLowerCase()))) return true;
  }
  return false;
}

function isSourcedInMemory(conv, url, trustedList) {
  const e = entry(conv, false);
  if (!e) return false;
  const h = hostOf(url);
  if (!h) return false;
  if (e.userHosts.has(h) || e.readHosts.has(h)) return true;
  if (e.urls.has(norm(url))) return true;
  return e.searched === true && isTrustedResearchUrl(url, trustedList);
}
// The same four rules against the durable rows of THIS org and THIS conversation. Any store error is a refusal.
function isSourcedDurable(conv, url, trustedList, orgId) {
  const _store = currentStore();
  if (!_store || !orgId || conv == null || conv === '') return false;
  const h = hostOf(url);
  if (!h) return false;
  const k = { orgId: String(orgId), conversationId: String(conv) };
  try {
    if (_store.has({ ...k, kind: 'user_host', value: h }) || _store.has({ ...k, kind: 'read_host', value: h })) return true;
    const n = norm(url);
    if (n && _store.has({ ...k, kind: 'url', value: n })) return true;
    return _store.searched(k) === true && isTrustedResearchUrl(url, trustedList);
  } catch { return false; }
}
function isSourced(conv, url, trustedList, orgId) {
  if (isSourcedInMemory(conv, url, trustedList)) return true;
  return isSourcedDurable(conv, url, trustedList, orgId);
}
/** Test hooks: _reset clears memory and unwires the store; _resetMemory clears memory only (a restart, an expired entry). */
function _reset() { _byConv.clear(); _storeRef = null; }
function _resetMemory() { _byConv.clear(); }

module.exports = { noteUserText, noteSearchResults, noteRead, noteReadContent, recordRead, listReads, isSourced, isTrustedResearchUrl, parseTrustedList, DEFAULT_TRUSTED, hostOf, configureStore, _reset, _resetMemory };
