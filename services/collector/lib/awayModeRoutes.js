'use strict';
/**
 * AWAY MODE slice 1 routes (lib/awayMode.js). The org is the verified caller's (resolveOrgId), never the query's.
 *   GET    /api/v1/away/mode      -> { window|null, never: [...], lanes: {id: what} }   (anyone in the org: agents need to know)
 *   PUT    /api/v1/away/mode      { until: ISO, lanes?: ["l1"], note? }  a PERSON only; witnessed quox.away.on
 *   DELETE /api/v1/away/mode      a PERSON only; witnessed quox.away.off
 *   GET    /api/v1/away/digest?since=<iso>  what queued for the person, grouped decide / approve / run / fyi (read)
 * The older GET /api/v1/away (QUOXON E5 activity digest) is unchanged.
 */
const away = require('./awayMode.js');

function registerAwayModeRoutes(app, { getStore, auth, resolveOrgId, audit = () => {}, fetchInbox, fetchInboxFor, getDb }) {
  const ready = (req, res) => {
    if (!getStore()) { res.status(503).json({ error: 'storage unavailable' }); return null; }
    const orgId = resolveOrgId(req);
    if (!orgId) { res.status(400).json({ error: 'org could not be resolved' }); return null; }
    return orgId;
  };
  const witness = (intent, req, orgId, payload) => {
    try {
      audit({ type: 'event', from: `user.${req.user.id}`, to: 'audit.system', intent, corr: payload.window_id, payload: { org_id: orgId, user_id: req.user.id, ...payload } });
    } catch { /* the witness never blocks the write */ }
  };

  app.get('/api/v1/away/mode', auth(), (req, res) => {
    const orgId = ready(req, res); if (!orgId) return;
    try {
      res.set('Cache-Control', 'private, no-store');
      res.json({ window: getStore().current({ orgId }), never: away.NEVER_LIST, lanes: away.LANES, enforced: false });
    } catch (err) { console.error('[Away] read failed:', err.message); res.status(500).json({ error: 'away read failed' }); }
  });

  app.put('/api/v1/away/mode', auth(), (req, res) => {
    const orgId = ready(req, res); if (!orgId) return;
    const b = req.body || {};
    try {
      const r = getStore().start({ orgId, req, until: b.until, lanes: b.lanes, note: b.note });
      if (!r.ok) return res.status(r.status || 400).json({ error: r.error, ...(r.error_code ? { error_code: r.error_code } : {}) });
      witness('quox.away.on', req, orgId, { window_id: r.window.id, until: r.window.until, lanes: r.window.lanes.map((l) => l.id), has_note: Boolean(r.window.note), replaced: r.replaced });
      res.json({ ok: true, window: r.window, never: away.NEVER_LIST, enforced: false });
    } catch (err) { console.error('[Away] set failed:', err.message); res.status(500).json({ error: 'away write failed' }); }
  });

  app.delete('/api/v1/away/mode', auth(), (req, res) => {
    const orgId = ready(req, res); if (!orgId) return;
    try {
      const r = getStore().end({ orgId, req });
      if (!r.ok) return res.status(r.status || 400).json({ error: r.error, ...(r.error_code ? { error_code: r.error_code } : {}) });
      if (r.ended) witness('quox.away.off', req, orgId, { window_id: r.window.id, ended_at: r.window.ended_at });
      res.json({ ok: true, ended: r.ended, window: r.window });
    } catch (err) { console.error('[Away] end failed:', err.message); res.status(500).json({ error: 'away write failed' }); }
  });

  app.get('/api/v1/away/digest', auth(), async (req, res) => {
    const orgId = ready(req, res); if (!orgId) return;
    // VULCAN CHANGES on d621da7f0: read as a person. Org-wide (every run request, quiet sessions) only for a PERSON
    // whose own role is owner or admin; an agent token, even an owner's, sees what that user asked for.
    const userId = req.user && req.user.id;
    if (!userId) return res.status(403).json({ error: 'the away digest is read as a person; a service key names no person', error_code: 'human_required' });
    const orgWide = away.isPersonCaller(req) && ['owner', 'admin'].includes(req.user.dashboardRole);
    try {
      const t = getStore().now();
      const window = getStore().current({ orgId });
      const s = away.digestSince({ since: typeof req.query.since === 'string' ? req.query.since.trim() : '', window, now: t });
      if (!s.ok) return res.status(400).json({ error: s.error });
      res.set('Cache-Control', 'private, no-store');
      res.json(await away.buildAwayModeDigest({ orgId, userId: String(userId), orgWide, sinceMs: s.sinceMs, now: t, window, fetchInbox: fetchInboxFor ? fetchInboxFor(req) : fetchInbox, db: getDb() }));
    } catch (err) { console.error('[Away] digest failed:', err.message); res.status(500).json({ error: 'away digest failed' }); }
  });
}

module.exports = { registerAwayModeRoutes };
