'use strict';

/**
 * VULCAN FND_01M6PQZ0CQ3G4PTGQW6NSYT3WA (2026-11-08): the request POST /quoxflow/triggers/webhooks/fire makes.
 *
 * The route used to build `${QUOXFLOW_BASE_URL}/webhooks/${path}` from the body path with the collector's
 * X-Service-Key attached, so `../api/...` reached any QuoxFlow route as the service. QuoxFlow's /webhooks is a
 * PUBLIC path, and its handler copies every request header into the triggered workflow's execution input, so the
 * key also landed in the triggered workflow's data. A test-fire needs no credential at all.
 *
 * Only plain segments are accepted ([A-Za-z0-9._~-], never '.' or '..', no empty segment), each one is encoded,
 * and the request carries Content-Type only.
 */

const SEGMENT = /^[A-Za-z0-9._~-]+$/;

/** -> { ok: true, url, headers } | { ok: false, error } */
function buildWebhookFireRequest(rawPath, baseUrl) {
  if (typeof rawPath !== 'string') return { ok: false, error: 'path must be a string' };
  const trimmed = rawPath.trim().replace(/^\/+/, '');
  if (!trimmed) return { ok: false, error: 'path is required' };
  const segments = trimmed.split('/');
  for (const s of segments) {
    if (!s || s === '.' || s === '..' || !SEGMENT.test(s)) {
      return { ok: false, error: 'path may contain only letters, digits and . _ ~ - between single slashes' };
    }
  }
  const url = `${String(baseUrl).replace(/\/+$/, '')}/webhooks/${segments.map(encodeURIComponent).join('/')}`;
  return { ok: true, url, headers: { 'Content-Type': 'application/json' } };
}

module.exports = { buildWebhookFireRequest };
