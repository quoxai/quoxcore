'use strict';

/**
 * QINTEL phase 1 lens library HTTP surface (what `quox lens add|library|edit` drives).
 *
 *   GET    /api/v1/lens-library                the org's live lenses, newest first
 *   POST   /api/v1/lens-library                { name, question, notes?, produces? }            a person or an agent
 *   GET    /api/v1/lens-library/:idOrName      one lens (by id or case-insensitive name) with every version
 *   PATCH  /api/v1/lens-library/:idOrName      { name?, question?, notes?, produces? }  new version; the creator or a live owner/admin person
 *   DELETE /api/v1/lens-library/:idOrName      soft remove; a person only, the creator or a live owner/admin
 *
 * Same caller rules as the intel routes: the org from resolveCallerOrgId (the verified token), the actor kind from
 * the credential class, and a person must still be a live, active member of the org. A body naming the org or an
 * actor is refused (422). Another org's lens is a 404. 503 when the store is not readable.
 */

const L = require('./store.js');
const { ctxFrom, personLiveGate, liveMemberGate, defaultLiveMembership } = require('../proposals/routes.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const BASE = '/api/v1/lens-library';
const FORBIDDEN = new Set([
  'org_id', 'orgId', 'actor', 'actor_kind', 'actor_id', 'user_id',
  'created_by', 'created_by_kind', 'edited_by', 'edited_by_kind', 'removed_by',
]);
const forbiddenFields = (body) => (body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).filter((k) => FORBIDDEN.has(k)) : []);

function fail(res, err) {
  if (err instanceof L.LensLibraryError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
  console.error('[LensLibrary] error:', err && err.message);
  return res.status(500).json({ error: 'lens_library_failed' });
}

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;

  const prelude = async (req, res) => {
    if (!L.isReady()) { res.status(503).json({ error: 'storage_unavailable' }); return null; }
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) { res.status(401).json({ error: 'actor_required' }); return null; }
    if (!ctx.orgId) { res.status(400).json({ error: 'org_context_required' }); return null; }
    // A person must be a live, active member; their LIVE role (not the token's) decides the owner/admin override.
    if (ctx.actorKind === 'human') {
      if (!ctx.userId) { res.status(401).json({ error: 'actor_required' }); return null; }
      const m = await liveMemberGate(liveMembership, ctx, res, () => true);
      if (!m) return null;
      ctx.role = m.role;
    } else if (!(await personLiveGate(liveMembership, ctx, res))) return null;
    return ctx;
  };
  const handler = (status, fn, { body = false } = {}) => async (req, res) => {
    if (body) {
      const bad = forbiddenFields(req.body);
      if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'the org and the actor are set by the platform', fields: bad });
    }
    const ctx = await prelude(req, res);
    if (!ctx) return undefined;
    try { return res.status(status).json(fn(ctx, req)); } catch (err) { return fail(res, err); }
  };
  const db = () => L.handle();

  app.get(BASE, auth, handler(200, (ctx) => ({ lenses: L.listLenses(db(), ctx) })));
  app.post(BASE, auth, handler(201, (ctx, req) => ({ lens: L.createLens(db(), ctx, req.body || {}) }), { body: true }));
  app.get(`${BASE}/:idOrName`, auth, handler(200, (ctx, req) => ({ lens: L.getLens(db(), ctx, req.params.idOrName) })));
  app.patch(`${BASE}/:idOrName`, auth, handler(200, (ctx, req) => ({ lens: L.editLens(db(), ctx, req.params.idOrName, req.body || {}) }), { body: true }));
  app.delete(`${BASE}/:idOrName`, auth, handler(200, (ctx, req) => ({ lens: L.removeLens(db(), ctx, req.params.idOrName) })));
}

module.exports = { BASE, mount };
