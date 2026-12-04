'use strict';
/**
 * VULCAN FND_01M7GP2EEM5GM30AJ321Y3N6MA (CRITICAL, 2026-11-15): /api/v1/stream/events needed no login (WebSocket
 * upgrades skip the Express auth gate and its handler never authenticated) and broadcast every org's envelopes in
 * clear. The upgrade is decided here first: a verified token (query, Bearer or the access_token cookie the
 * dashboard's same-origin socket carries; audience tokens are refused by verifyToken) with an org. The org and user
 * come from the token only, never from the query. Refused requests get no socket.
 * -> { ok: true, scope: { orgId, userId } } | { ok: false, status, error }
 */
function authorizeEventStreamUpgrade(req, { extractToken, verifyToken } = {}) {
  const token = extractToken(req);
  if (!token) return { ok: false, status: 401, error: 'Authentication required' };
  const v = verifyToken(token);
  if (!v || !v.valid || !v.payload || !v.payload.sub) return { ok: false, status: 401, error: 'Authentication required' };
  const orgId = v.payload.org_id || null;
  if (!orgId) return { ok: false, status: 403, error: 'An organisation is required to read its event stream' };
  return { ok: true, scope: { orgId: String(orgId), userId: String(v.payload.sub) } };
}

module.exports = { authorizeEventStreamUpgrade };
