'use strict';

/**
 * loopsRoutes.js — QLOOP-LIVE: the collector face of the live loop event stream.
 *
 *   GET  /api/v1/loops                       running + recent loops (org)
 *   GET  /api/v1/loops/:objectiveId          snapshot
 *   GET  /api/v1/loops/:objectiveId/events   SSE; ?since=<event_seq> (or Last-Event-ID) resumes
 *   POST /api/internal/loops/ward-status     service-only: which envelopes WARD has witnessed
 *   POST /api/internal/loops/verify          service-only: run a loop's done_check against its workspace (runner-verified DONE)
 *
 * The events live in the tasks service (they are written by the loop runner, durable, per loop).
 * These routes authenticate the caller, then forward the caller's OWN identity to tasks, which applies
 * exactly the rule `GET /api/objectives/:id` applies (404 unknown, 403 another org). So org isolation and
 * "who may read this loop" are one rule in one place, never re-derived here. A service caller that is not
 * a user forwards its service key and org headers the same way.
 */

const { Readable } = require('node:stream');

/** What a loop started from chat observes by default (design section 2). Frozen: callers copy, never mutate. */
const CHAT_DEFAULT_OBSERVE = Object.freeze({ every_turns: 1, milestones: true, on: Object.freeze(['tool_error', 'approval', 'stall']) });

const FORWARD_HEADERS = ['authorization', 'cookie', 'x-service-key', 'x-org-id', 'x-user-id'];

function forwardHeaders(req, extra = {}) {
  const h = { ...extra };
  for (const k of FORWARD_HEADERS) if (req.headers[k]) h[k] = req.headers[k];
  return h;
}

/**
 * @param {import('express').Application} app
 * @param {object} deps
 * @param {Function} deps.auth             requireServiceOrUserAuth() middleware
 * @param {() => string} deps.tasksUrl
 * @param {(orgId: string, envelopeId: string) => Promise<object>} deps.wardVerify   ward_verify.execute shape
 * @param {Function} [deps.fetchFn]
 */
function registerLoopsRoutes(app, deps) {
  const doFetch = (...a) => (deps.fetchFn || globalThis.fetch)(...a);
  const base = () => String(deps.tasksUrl()).replace(/\/$/, '');

  async function proxyJson(req, res, path) {
    let upstream;
    try {
      upstream = await doFetch(`${base()}${path}`, {
        headers: forwardHeaders(req, { Accept: 'application/json' }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (err) {
      return res.status(502).json({ error: `The loop service could not be reached (${(err && err.code) || (err && err.name) || 'error'}). Nothing was read; try again shortly.` });
    }
    let body = null;
    try { body = await upstream.json(); } catch { body = null; }
    return res.status(upstream.status).json(body == null ? { error: `The loop service answered ${upstream.status} with no body.` } : body);
  }

  app.get('/api/v1/loops', deps.auth, (req, res) => {
    const limit = encodeURIComponent(String(req.query.limit || '20'));
    return proxyJson(req, res, `/api/loops?limit=${limit}`);
  });

  app.get('/api/v1/loops/:id', deps.auth, (req, res) => proxyJson(req, res, `/api/loops/${encodeURIComponent(req.params.id)}`));

  app.get('/api/v1/loops/:id/events', deps.auth, async (req, res) => {
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const qs = req.query.since !== undefined ? `?since=${encodeURIComponent(String(req.query.since))}` : '';
    const headers = forwardHeaders(req, { Accept: 'text/event-stream' });
    if (req.headers['last-event-id']) headers['last-event-id'] = req.headers['last-event-id'];
    let upstream;
    try {
      upstream = await doFetch(`${base()}/api/loops/${encodeURIComponent(req.params.id)}/events${qs}`, { headers, signal: ac.signal });
    } catch (err) {
      if (ac.signal.aborted) return;
      return res.status(502).json({ error: `The loop service could not be reached (${(err && err.code) || (err && err.name) || 'error'}). Nothing was read; try again shortly.` });
    }
    if (upstream.status !== 200 || !upstream.body) {
      let body = null;
      try { body = await upstream.json(); } catch { body = null; }
      return res.status(upstream.status === 200 ? 502 : upstream.status).json(body || { error: `The loop service answered ${upstream.status} with no stream.` });
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => { try { res.end(); } catch { /* gone */ } });
    stream.pipe(res);
  });

  app.post('/api/internal/loops/ward-status', deps.auth, async (req, res) => {
    if (!req.service) return res.status(403).json({ error: 'internal service auth required' });
    const orgId = req.body && req.body.org_id;
    const ids = req.body && req.body.envelope_ids;
    if (!orgId || !Array.isArray(ids) || ids.length === 0 || ids.length > 50 || ids.some((i) => typeof i !== 'string' || !i)) {
      return res.status(400).json({ error: 'org_id and 1-50 envelope_ids are required' });
    }
    const statuses = {};
    for (const id of ids) {
      let r;
      try { r = await deps.wardVerify(orgId, id); } catch (err) { r = { success: false, error: err && err.message }; }
      if (!r || !r.success) {
        // WARD could not be read: that is an error to report, never "not witnessed"
        return res.status(503).json({ error: (r && r.error) || 'WARD could not be read', retryable: !!(r && r.retryable) });
      }
      statuses[id] = r.witnessed ? 'WITNESSED' : (r.status || 'NOT_WITNESSED');
    }
    return res.json({ statuses });
  });

  // QLOOP (2026-10-26): "the model said DONE" is not evidence. The tasks runner asks the collector, which owns the loop's
  // workspace, to check the loop's done_check (file_exists / command_ok) itself. Always 200 with met true/false and the
  // reasons; a check that could not run reads as not met, never as met.
  app.post('/api/internal/loops/verify', deps.auth, async (req, res) => {
    if (!req.service) return res.status(403).json({ error: 'internal service auth required' });
    const ws = deps.workspace || require('./loopWorkspace.js');
    const { org_id: orgId, workspace_key: key, done_check: checks, capability_scope: scope } = req.body || {};
    const v = ws.validateChecks(checks);
    if (!orgId || !v.ok) return res.status(400).json({ error: v.ok ? 'org_id is required' : v.error });
    const dir = ws.workspacePath(orgId, key);
    if (!dir) return res.status(400).json({ error: 'workspace_key is not a usable workspace name' });
    const r = await ws.verifyChecks({ workspace: dir, checks: v.list, capabilityScope: Array.isArray(scope) ? scope : [] });
    return res.json({ met: r.met, results: r.results, workspace: dir });
  });
}

module.exports = { registerLoopsRoutes, forwardHeaders, CHAT_DEFAULT_OBSERVE };
