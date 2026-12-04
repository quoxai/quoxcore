'use strict';

/**
 * devServersRoutes.js — the org-scoped dev-server registry (DEVFLEET). Behind normal auth (NOT on the
 * default-deny allowlist). The org comes from the verified token only; a body or query org is ignored.
 * Writes emit a quox.devserverregistry.* AEE envelope.
 *   GET    /api/v1/dev-server-registry           -> { servers: { [name]: entry } }
 *   PUT    /api/v1/dev-server-registry/:name     -> upsert one (additive)
 *   DELETE /api/v1/dev-server-registry/:name
 */

function registerDevServerRegistryRoutes(app, { auth, store, audit = () => {} }) {
  const orgOf = (req) => (req.user && req.user.org_id) || null;
  const actorOf = (req) => `human.${(req.user && (req.user.id || req.user.sub)) || 'unknown'}`;
  const emit = (req, intent, name, payload) => {
    try {
      audit({
        type: 'event', from: actorOf(req), to: 'service.collector', intent, corr: (req.headers['x-quox-correlation'] || '').trim() || `DEVSERVERREG_${orgOf(req)}`,
        org_id: orgOf(req), payload: { name, org_id: orgOf(req), ...payload },
      });
    } catch (err) { console.error('[dev-server-registry] audit failed:', err.message); }
  };

  app.get('/api/v1/dev-server-registry', auth(), (req, res) => {
    const orgId = orgOf(req);
    if (!orgId) return res.status(401).json({ error: 'Organisation context required' });
    try { res.json({ servers: store.list({ orgId }) }); } catch (err) {
      console.error('[dev-server-registry] list failed:', err.message);
      res.status(500).json({ error: 'list failed' });
    }
  });

  app.put('/api/v1/dev-server-registry/:name', auth(), (req, res) => {
    const orgId = orgOf(req);
    if (!orgId) return res.status(401).json({ error: 'Organisation context required' });
    try {
      const r = store.upsert({ orgId, name: req.params.name, fields: req.body || {}, updatedBy: actorOf(req) });
      if (!r.ok) return res.status(400).json({ error: 'bad_name', message: r.reason });
      emit(req, 'quox.devserverregistry.upsert', req.params.name, { created: r.created, changedFields: Object.keys(req.body || {}).slice(0, 20), purpose: r.entry.purpose });
      res.json({ name: req.params.name, entry: r.entry, created: r.created });
    } catch (err) {
      console.error('[dev-server-registry] upsert failed:', err.message);
      res.status(500).json({ error: 'upsert failed' });
    }
  });

  app.delete('/api/v1/dev-server-registry/:name', auth(), (req, res) => {
    const orgId = orgOf(req);
    if (!orgId) return res.status(401).json({ error: 'Organisation context required' });
    try {
      const r = store.remove({ orgId, name: req.params.name });
      if (r.removed) emit(req, 'quox.devserverregistry.delete', req.params.name, {});
      res.json({ removed: r.removed });
    } catch (err) {
      console.error('[dev-server-registry] delete failed:', err.message);
      res.status(500).json({ error: 'delete failed' });
    }
  });
}

module.exports = { registerDevServerRegistryRoutes };
