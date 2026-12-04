'use strict';

/**
 * AGH-CHAIN read handlers: the org leaderboard, one agent's metrics, one agent's drill-through
 * events, and the org's recent corrections.
 *
 * None of them compute on the request path (2026-11-09: an inline cache-miss compute froze the
 * collector 126 s). Each reads only its own cache key (org + agentId + window [+ guard]):
 *   fresh  -> 200 with the usual body
 *   stale  -> 200 with the usual body plus stale: true, while a background refresh runs
 *   miss   -> 202 with the usual body shape, empty, plus status: 'computing' and retry_after_ms
 *   failed -> 500 { error } (the last background refresh failed recently)
 *   busy   -> 503 { error, retry_after_ms } (the refresh queue is full; nothing was queued)
 */

const RETRY_AFTER_MS = 5000;
const WINDOWS = ['24h', '7d', '30d'];

function computing(res, body) {
  if (typeof res.set === 'function') res.set('Retry-After', String(Math.ceil(RETRY_AFTER_MS / 1000)));
  return res.status(202).json({ ...body, status: 'computing', retry_after_ms: RETRY_AFTER_MS });
}

/**
 * Shared skeleton: org + window checks, then answer from peek(). shape(value) maps a cached value
 * to the response body; empty is the body a 202 carries.
 */
function makeHandler({ orgIdOf, defaultWindow, peek, shape, empty }) {
  return function aghChainReadHandler(req, res) {
    try {
      const orgId = orgIdOf(req);
      if (!orgId) return res.status(403).json({ error: 'org_id required' });
      const window = req.query.window || defaultWindow;
      if (!WINDOWS.includes(window)) {
        return res.status(400).json({ error: 'window must be 24h, 7d, or 30d' });
      }
      const r = peek(orgId, window, req);
      if (r.status === 'ready') return res.json(shape(r.value, window, req));
      if (r.status === 'stale') return res.json({ ...shape(r.value, window, req), stale: true });
      if (r.status === 'error') return res.status(500).json({ error: r.error });
      if (r.status === 'busy') {
        if (typeof res.set === 'function') res.set('Retry-After', String(Math.ceil(RETRY_AFTER_MS / 1000)));
        return res.status(503).json({ error: 'busy: too many honesty reads computing, try again shortly', status: 'busy', retry_after_ms: RETRY_AFTER_MS });
      }
      return computing(res, empty(window, req));
    } catch (e) {
      return res.status(500).json({ error: String(e?.message || e) });
    }
  };
}

function createAghChainReadHandlers({ rollup, orgIdOf }) {
  const leaderboard = makeHandler({
    orgIdOf,
    defaultWindow: '24h',
    peek: (orgId, window) => rollup.peekOrgLeaderboardOrKick(orgId, window),
    shape: (v) => v,
    empty: (window) => ({ agents: [], window, computed_at: null }),
  });

  const agentMetrics = makeHandler({
    orgIdOf,
    defaultWindow: '24h',
    peek: (orgId, window, req) => rollup.peekAgentMetricsOrKick(orgId, req.params.agentId, window),
    shape: (v, window) => ({ ...v, window }),
    empty: (window, req) => ({ agent_id: req.params.agentId, window, sparkline: [], computed_at: null }),
  });

  const drillThrough = makeHandler({
    orgIdOf,
    defaultWindow: '24h',
    peek: (orgId, window, req) => rollup.peekDrillThroughOrKick(orgId, req.params.agentId, window, req.query.guard || 'claims_stripped'),
    shape: (v, window, req) => ({ events: v.events, window, agent_id: req.params.agentId, computed_at: v.computed_at }),
    empty: (window, req) => ({ events: [], window, agent_id: req.params.agentId, computed_at: null }),
  });

  const corrections = makeHandler({
    orgIdOf,
    defaultWindow: '7d',
    peek: (orgId, window) => rollup.peekRecentCorrectionsOrKick(orgId, window),
    shape: (v, window, req) => ({
      corrections: v.corrections.slice(0, Math.min(parseInt(req.query.limit) || 20, 100)),
      window,
      computed_at: v.computed_at,
    }),
    empty: (window) => ({ corrections: [], window, computed_at: null }),
  });

  return { leaderboard, agentMetrics, drillThrough, corrections };
}

function createLeaderboardRouteHandler({ rollup, orgIdOf }) {
  return createAghChainReadHandlers({ rollup, orgIdOf }).leaderboard;
}

module.exports = { createAghChainReadHandlers, createLeaderboardRouteHandler, RETRY_AFTER_MS };
