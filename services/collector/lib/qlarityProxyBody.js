/**
 * BROWSERQ P0-2: shape the body (and proof header) the collector forwards to
 * qlarity.
 *
 * The proxy used to overwrite body.allowlist only when the org had stored
 * origins, so an org with none forwarded the CALLER'S allowlist untouched and
 * the caller picked its own egress. Rules now:
 *
 *   - `allowlist` is deleted from EVERY forwarded body. A caller never sends
 *     one to qlarity.
 *   - On session create it is set ONLY from the org's server-side store
 *     (originsFor). No stored origins, or a lookup failure, means no list at
 *     all; qlarity then uses its install-wide default.
 *   - Only when a stored list is attached does the collector add
 *     X-Qlarity-Service-Key (QLARITY_SERVICE_KEY), the proof qlarity requires
 *     before it honours a body allowlist.
 *
 * Express routes case-insensitively, so the session-create match does too.
 */
'use strict';

const SESSION_CREATE = /^\/api\/v1\/sessions\/?$/i;

function shapeQlarityForwardBody({ method, path, body, orgId, originsFor, serviceKey, log = console.warn } = {}) {
  if (['GET', 'HEAD'].includes(String(method || '').toUpperCase())) {
    return { body: undefined, headers: {} };
  }
  const out = (body && typeof body === 'object' && !Array.isArray(body)) ? { ...body } : {};
  delete out.allowlist;
  const headers = {};

  const isSessionCreate = String(method).toUpperCase() === 'POST' && SESSION_CREATE.test(String(path || '').split('?')[0]);
  if (isSessionCreate) {
    try {
      const origins = originsFor({ orgId });
      if (Array.isArray(origins) && origins.length) {
        out.allowlist = origins;
        if (serviceKey) headers['X-Qlarity-Service-Key'] = serviceKey;
      }
    } catch (err) {
      // Not fatal: the session opens on the install-wide list. Never fall
      // back to anything the caller sent.
      log('[QLarity] per-org allowlist lookup failed (non-fatal, no list sent):', err && err.message);
    }
  }
  return { body: out, headers };
}

module.exports = { shapeQlarityForwardBody };
