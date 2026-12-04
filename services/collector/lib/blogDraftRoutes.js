'use strict';

/**
 * blogDraftRoutes.js: BLOG-DRAFT governed entry point, /api/v1/blog/drafts.
 *   POST   /api/v1/blog/drafts                submit a draft and file the hand-off
 *   GET    /api/v1/blog/drafts                list drafts (?status=draft|published)
 *   GET    /api/v1/blog/drafts/:id            show one
 *   POST   /api/v1/blog/drafts/:id/published  publisher side: record the URL, tell the origin
 * Org comes from the authenticated request only. Nothing here publishes anything.
 */

const REQUIRED = ['requireAuth', 'resolveOrgId', 'deriveActorType', 'isHumanAdmin'];

function registerBlogDraftRoutes(app, deps) {
  for (const k of REQUIRED) {
    if (!deps || typeof deps[k] !== 'function') throw new Error(`registerBlogDraftRoutes requires deps.${k}`);
  }
  if (!deps.drafts) throw new Error('registerBlogDraftRoutes requires deps.drafts');
  const { requireAuth, resolveOrgId, deriveActorType, isHumanAdmin, drafts } = deps;
  const B = '/api/v1/blog/drafts';

  const handle = (fn, okStatus = 200) => async (req, res) => {
    try {
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(401).json({ error: 'unauthenticated' });
      const actor = req.user && req.user.agent_ops ? 'agent' : deriveActorType(req);
      const ctx = { orgId, userId: (req.user && req.user.id) || (req.auth && req.auth.userId) || null, isAdmin: isHumanAdmin(req), actor, agentId: (req.user && (req.user.agent_id || req.user.id)) || null };
      const out = await fn(ctx, req);
      if (!out || out.success === false) {
        const status = out && out.notLicensed ? 402 : out && out.forbidden ? 403 : out && out.notFound ? 404 : out && out.conflict ? 409 : (out && out.note_id) ? 502 : 400;
        const { success, notLicensed, forbidden, notFound, conflict, ...rest } = out || {};
        return res.status(status).json({ ...rest, error: (out && out.error) || 'failed' });
      }
      return res.status(okStatus).json(out);
    } catch (e) {
      console.error('[blog-draft] route error:', e && e.message);
      return res.status(500).json({ error: 'internal_error' });
    }
  };

  app.post(B, requireAuth, handle((ctx, req) => {
    const b = req.body || {};
    return drafts.submit(ctx, {
      title: b.title, markdown: b.markdown, hero: b.hero, tags: b.tags,
      origin: { conversationId: b.conversation_id || undefined, objectiveId: b.objective_id || undefined },
    });
  }, 201));
  app.get(B, requireAuth, handle((ctx, req) => drafts.list(ctx, { status: req.query && req.query.status ? String(req.query.status) : undefined })));
  app.get(`${B}/:id`, requireAuth, handle((ctx, req) => drafts.show(ctx, req.params.id)));
  app.post(`${B}/:id/published`, requireAuth, handle((ctx, req) => drafts.markPublished(ctx, req.params.id, { url: req.body && req.body.url })));
}

module.exports = { registerBlogDraftRoutes };
