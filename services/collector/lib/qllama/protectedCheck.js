'use strict';
/**
 * QLLAMA watch-only hosts: the one place qllama callers ask lib/protectedHosts.js whether a host may be written to,
 * routed to or registered.
 *
 *   hostCtxFromUrl(url)  -> { hostname, ip }: a literal IPv4/IPv6 URL host (brackets stripped) is `ip`, anything else
 *                           is `hostname`. No DNS lookup here; the protected list matches what it is given.
 *   checkProtected({ url, action, protectedHosts })
 *                        -> { ok:true } | { ok:false, error:'host_protected', label }
 *                           | { ok:false, error:'protected_host_unresolvable' } | { ok:false, error:'protected_list_unavailable' }
 *
 * protectedHosts is the injected module (tests) or lib/protectedHosts.js, required lazily on first use. It calls
 * assertNotProtectedResolved(ctx, action) (async: matches the given name/address, then the name's A/AAAA addresses).
 * A module without it is treated as an unreadable list. A DNS failure ('protected_host_unresolvable') and any throw
 * that is not a protected match fail closed.
 *
 * FAIL CLOSED everywhere: if lib/protectedHosts.js cannot be loaded at all (missing, or its require throws), every
 * guarded check refuses with protected_list_unavailable, exactly like an unreadable list.
 */

const net = require('node:net');

const MODULE_PATH = '../protectedHosts.js';
let _mod = null;
let _loaderOverride = null;

function hostCtxFromUrl(url) {
  let host = '';
  try { host = new URL(String(url || '')).hostname || ''; } catch { host = ''; }
  host = host.replace(/^\[|\]$/g, '');
  if (!host) return { hostname: null, ip: null };
  return net.isIP(host) ? { hostname: null, ip: host } : { hostname: host.toLowerCase(), ip: null };
}

/** -> module; throws when it cannot be loaded (the caller fails closed). */
function loadDefault() {
  if (_loaderOverride) return _loaderOverride();
  if (!_mod) _mod = require(MODULE_PATH);
  return _mod;
}

async function checkProtected({ url, action, protectedHosts = null } = {}) {
  let mod;
  try { mod = protectedHosts || loadDefault(); } catch (e) {
    console.warn('[qllama] protected-host list could not be loaded:', e && e.message);
    return { ok: false, error: 'protected_list_unavailable' };
  }
  if (!mod) return { ok: false, error: 'protected_list_unavailable' };
  if (typeof mod.assertNotProtectedResolved !== 'function') return { ok: false, error: 'protected_list_unavailable' };
  try {
    await mod.assertNotProtectedResolved(hostCtxFromUrl(url), action);
    return { ok: true };
  } catch (e) {
    if (e && e.code === 'protected_host') {
      const label = (e.entry && e.entry.label) || e.label || null;
      return { ok: false, error: 'host_protected', label: typeof label === 'string' ? label : null };
    }
    if (e && e.code === 'protected_host_unresolvable') return { ok: false, error: 'protected_host_unresolvable' };
    return { ok: false, error: 'protected_list_unavailable' };
  }
}

/**
 * The person-named local source (server.js resolveLocalSource, source_id). Naming lifts no_auto_route, never
 * protection: a protected host (or an unreadable list, or an unresolvable name) comes back with `blocked` set and no
 * token, which the chat path already refuses (no fallback to another provider). A missing or already-blocked source
 * is returned unchanged.
 */
async function guardNamedSource(src, { protectedHosts = null } = {}) {
  if (!src || src.blocked) return src;
  const r = await checkProtected({ url: src.baseUrl, action: 'route', protectedHosts });
  if (r.ok) return src;
  const label = src.name || src.id;
  const message = r.error === 'host_protected'
    ? `${label} is a protected host (watch only by the owner's policy); nothing was sent, and nothing was sent to a cloud provider either.`
    : (r.error === 'protected_host_unresolvable'
      ? `The name of ${label} could not be resolved, so it could not be checked against the protected-host list; nothing was sent.`
      : 'The protected-host list could not be read, so nothing was sent. Try again.');
  return { ...src, authToken: null, blocked: { error: r.error, message } };
}

/** Tests only: replace the lazy require of lib/protectedHosts.js (null restores it). */
function _setLoaderForTest(fn) { _loaderOverride = typeof fn === 'function' ? fn : null; }

module.exports = { hostCtxFromUrl, checkProtected, guardNamedSource, _setLoaderForTest };
