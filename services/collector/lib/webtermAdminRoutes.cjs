'use strict';
/**
 * DEVSUITE-TERMINAL P8: instance-admin view of the quox-webterm sandbox sessions (`quox admin webterm sessions|kill`).
 *   GET  /terminal/webterm/sessions
 *   POST /terminal/webterm/sessions/:id/kill
 * The collector checks instance admin (requireInstanceAdminMw); the sandbox checks it again with auth, from the
 * caller's own token, forwarded from the Authorization header or the access_token cookie (never a query string).
 */

const { probeWebterm, webtermAdminRequest, webtermProbeStats, WEBTERM_SOCKET_PATH } = require('./webtermProxy.cjs');

const SESSION_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

function webtermCallerToken(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7);
  const m = /(?:^|;\s*)access_token=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch { return ''; }
}

function registerWebtermAdminRoutes(app, { requireAuth, requireInstanceAdminMw, auditOp, socketPath = WEBTERM_SOCKET_PATH }) {
  app.get('/terminal/webterm/sessions', requireAuth({ required: true }), requireInstanceAdminMw, async (req, res) => {
    try {
      const reachable = await probeWebterm({ socketPath });
      if (!reachable) {
        return res.json({ sandbox: 'unreachable', sessions: [], probe: webtermProbeStats(), note: 'The quox-webterm sandbox is not answering, so browser terminals run in the collector (owner and admin only).' });
      }
      const r = await webtermAdminRequest({ socketPath, method: 'GET', path: '/sessions', token: webtermCallerToken(req) });
      if (r.status !== 200) return res.status(r.status === 401 || r.status === 403 ? r.status : 502).json(r.body || { error: 'sandbox_error' });
      return res.json({ sandbox: 'reachable', ...r.body });
    } catch (e) {
      return res.status(502).json({ error: 'sandbox_error', detail: String((e && e.message) || e) });
    }
  });

  app.post('/terminal/webterm/sessions/:id/kill', requireAuth({ required: true }), requireInstanceAdminMw, async (req, res) => {
    try {
      const id = String(req.params.id || '');
      if (!SESSION_ID_RE.test(id)) return res.status(400).json({ error: 'invalid_session_id' });
      const r = await webtermAdminRequest({ socketPath, method: 'POST', path: `/sessions/${encodeURIComponent(id)}/kill`, token: webtermCallerToken(req) });
      if (r.status === 200) {
        auditOp('quox.webterm.session.killed', { session_id: id, actor: req.user && req.user.id }, { from: `human.${(req.user && req.user.id) || 'unknown'}` });
        return res.json(r.body);
      }
      return res.status(r.status === 401 || r.status === 403 || r.status === 404 ? r.status : 502).json(r.body || { error: 'sandbox_error' });
    } catch (e) {
      return res.status(502).json({ error: 'sandbox_error', detail: String((e && e.message) || e) });
    }
  });
}

module.exports = { registerWebtermAdminRoutes, webtermCallerToken };
