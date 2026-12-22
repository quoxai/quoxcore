'use strict';
/**
 * TUI SESSION LOG routes (owner quox#2310). Keyed by the authenticated USER id, not the org: one window's log spans
 * org switches, and each line records the org it was said in. A user only ever reads or appends their own log.
 *   POST /api/v1/tui/session-log/:key   { lines: [{ kind, text, org_id?, slot?, from?, out?, cid? }] } -> { ok, appended, last_seq }
 *   GET  /api/v1/tui/session-log/:key?after=<seq>&limit=<n<=500>                                     -> { lines, next }
 * Interactive humans only (utils/actorType.js deriveActorType === 'human'), else 403. Over a write cap: 413 / 429.
 * Append-only: there is no route that rewrites or deletes a line.
 */
const { createTuiSessionLogStore, validKey } = require('./tuiSessionLogStore.js');
const { deriveActorType } = require('../utils/actorType.js');

function registerTuiSessionLogRoutes(app, { auth, getStore = null } = {}) {
  const own = createTuiSessionLogStore();
  const store = () => (getStore ? getStore() : own);
  const ready = (req, res) => {
    // An interactive human only: agent JWTs, attach leases, qmcp tokens, plugin principals and the raw service key are refused.
    if (deriveActorType(req) !== 'human') { res.status(403).json({ error: 'the TUI session log is for an interactive human login only' }); return null; }
    if (!store()) { res.status(503).json({ error: 'storage unavailable' }); return null; }
    const userId = req.user && req.user.id != null ? String(req.user.id) : '';
    if (!userId) { res.status(400).json({ error: 'a session log belongs to a user login; this caller has no user id' }); return null; }
    if (!validKey(req.params.key)) { res.status(400).json({ error: 'bad session key' }); return null; }
    return userId;
  };

  app.post('/api/v1/tui/session-log/:key', auth(), async (req, res) => {
    const userId = ready(req, res); if (!userId) return;
    try {
      const r = await store().append({ userId, key: req.params.key, lines: (req.body || {}).lines });
      if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
      res.json(r);
    } catch (err) { console.error('[TuiSessionLog] append failed:', err.message); res.status(500).json({ error: 'session log write failed' }); }
  });

  app.get('/api/v1/tui/session-log/:key', auth(), async (req, res) => {
    const userId = ready(req, res); if (!userId) return;
    try {
      const r = await store().read({ userId, key: req.params.key, after: req.query.after, limit: req.query.limit });
      if (!r.ok) return res.status(r.status || 400).json({ error: r.error });
      res.json({ lines: r.lines, next: r.next });
    } catch (err) { console.error('[TuiSessionLog] read failed:', err.message); res.status(500).json({ error: 'session log read failed' }); }
  });
}

module.exports = { registerTuiSessionLogRoutes };
