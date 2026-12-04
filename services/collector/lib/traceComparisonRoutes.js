'use strict';

/**
 * VULCAN: org-scoped trace comparisons + correlation cache (/traces/comparisons,
 * /traces/correlations).
 *
 * Before this module the statements in server.js had no org filter at all: any
 * authenticated caller could list, read, rename or delete every org's comparisons
 * (which hold full prompts and model outputs), and DELETE /traces/comparisons
 * wiped the whole table. Inserts took org_id/user_id from the request body, which
 * the dashboard client never sends, so stored rows carried org_id NULL.
 *
 * THE RULE here:
 *  - org_id and user_id on insert come from the authenticated caller
 *    (req.user.org_id / req.user.id). A trusted service-key caller (req.service)
 *    may name an org ONLY via the x-org-id / x-quox-org-id header. The body is
 *    never read for org or user.
 *  - every select, count, get, update and delete carries AND org_id = ?, so a
 *    row with NULL org_id (legacy rows written before this fix) is invisible to
 *    everyone. Those rows are neither migrated nor purged here.
 *  - a caller with no resolvable org gets an empty list on list routes, 404 on
 *    single-row reads/updates/deletes, and 400 on writes that create or bulk-delete.
 */

function resolveTraceOrgId(req) {
  const userOrg = req?.user?.org_id;
  if (userOrg) return userOrg;
  if (req?.service) {
    const h = req.headers || {};
    return h['x-org-id'] || h['x-quox-org-id'] || null;
  }
  return null;
}

function resolveTraceUserId(req) {
  return req?.user?.id || null;
}

function createTraceComparisonStore(db) {
  if (!db) return null;
  return {
    insertComparison: db.prepare(`
      INSERT INTO trace_comparisons (id, name, corr_ids, options, result, similarity_score, created_at, org_id, user_id)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?, ?)
    `),
    updateComparison: db.prepare('UPDATE trace_comparisons SET name = ? WHERE id = ? AND org_id = ?'),
    getComparison: db.prepare('SELECT * FROM trace_comparisons WHERE id = ? AND org_id = ?'),
    listComparisons: db.prepare('SELECT * FROM trace_comparisons WHERE org_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    countComparisons: db.prepare('SELECT COUNT(*) as total FROM trace_comparisons WHERE org_id = ?'),
    deleteComparison: db.prepare('DELETE FROM trace_comparisons WHERE id = ? AND org_id = ?'),
    deleteAllComparisons: db.prepare('DELETE FROM trace_comparisons WHERE org_id = ?'),

    // Upsert that can only replace a row the SAME org already owns. A conflicting
    // id held by another org (or by a NULL-org legacy row) changes nothing.
    insertCorrelation: db.prepare(`
      INSERT INTO trace_correlations (id, root_run_id, correlation_id, tree, stats, agent_count, handoff_count, created_at, expires_at, org_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        root_run_id = excluded.root_run_id,
        correlation_id = excluded.correlation_id,
        tree = excluded.tree,
        stats = excluded.stats,
        agent_count = excluded.agent_count,
        handoff_count = excluded.handoff_count,
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
      WHERE trace_correlations.org_id = excluded.org_id
    `),
    getCorrelationByRun: db.prepare('SELECT * FROM trace_correlations WHERE root_run_id = ? AND org_id = ? ORDER BY created_at DESC LIMIT 1'),
    listCorrelations: db.prepare('SELECT * FROM trace_correlations WHERE org_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    countCorrelations: db.prepare('SELECT COUNT(*) as total FROM trace_correlations WHERE org_id = ?'),
    deleteCorrelation: db.prepare('DELETE FROM trace_correlations WHERE root_run_id = ? AND org_id = ?'),
    deleteExpiredCorrelations: db.prepare("DELETE FROM trace_correlations WHERE expires_at IS NOT NULL AND expires_at < datetime('now')"),
  };
}

function parseComparison(row) {
  try { row.corr_ids = JSON.parse(row.corr_ids); } catch {}
  try { row.options = JSON.parse(row.options); } catch {}
  try { row.result = JSON.parse(row.result); } catch {}
  return row;
}

function parseCorrelation(row) {
  try { row.tree = JSON.parse(row.tree); } catch {}
  try { row.stats = JSON.parse(row.stats); } catch {}
  return row;
}

function isUniqueViolation(err) {
  return err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT');
}

/**
 * Mount the routes. Auth is applied by the caller (server.js mounts
 * requireServiceOrUserAuth() on /traces before this runs).
 */
function registerTraceComparisonRoutes(app, { statements, logger = console } = {}) {
  const unavailable = (res) => res.status(503).json({ error: 'Trace storage not available' });

  // ── Trace Comparisons ──

  app.post('/traces/comparisons', (req, res) => {
    if (!statements) return unavailable(res);
    const orgId = resolveTraceOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    try {
      const { id, name, corr_ids, options, result, similarity_score } = req.body || {};
      if (!id || !corr_ids) return res.status(400).json({ error: 'id and corr_ids required' });
      try {
        statements.insertComparison.run(
          id, name || null,
          typeof corr_ids === 'object' ? JSON.stringify(corr_ids) : corr_ids,
          typeof options === 'object' ? JSON.stringify(options) : (options || null),
          typeof result === 'object' ? JSON.stringify(result) : (result || null),
          similarity_score || null,
          orgId, resolveTraceUserId(req)
        );
      } catch (err) {
        if (isUniqueViolation(err)) return res.status(409).json({ error: 'Comparison id already exists' });
        throw err;
      }
      const comparison = statements.getComparison.get(id, orgId);
      res.json({ comparison: parseComparison(comparison) });
    } catch (err) {
      logger.error('[TRV] Create comparison error:', err);
      res.status(500).json({ error: 'Failed to create comparison' });
    }
  });

  app.get('/traces/comparisons', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 30, 200);
      const offset = parseInt(req.query.offset, 10) || 0;
      const orgId = resolveTraceOrgId(req);
      if (!orgId) return res.json({ comparisons: [], total: 0, offset, limit });
      const rows = statements.listComparisons.all(orgId, limit, offset);
      const total = statements.countComparisons.get(orgId).total;
      res.json({ comparisons: rows.map(parseComparison), total, offset, limit });
    } catch (err) {
      logger.error('[TRV] List comparisons error:', err);
      res.status(500).json({ error: 'Failed to list comparisons' });
    }
  });

  app.get('/traces/comparisons/:id', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const orgId = resolveTraceOrgId(req);
      const comparison = orgId ? statements.getComparison.get(req.params.id, orgId) : null;
      if (!comparison) return res.status(404).json({ error: 'Comparison not found' });
      res.json({ comparison: parseComparison(comparison) });
    } catch (err) {
      logger.error('[TRV] Get comparison error:', err);
      res.status(500).json({ error: 'Failed to get comparison' });
    }
  });

  app.put('/traces/comparisons/:id', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const orgId = resolveTraceOrgId(req);
      const existing = orgId ? statements.getComparison.get(req.params.id, orgId) : null;
      if (!existing) return res.status(404).json({ error: 'Comparison not found' });
      const { name } = req.body || {};
      statements.updateComparison.run(name || existing.name, req.params.id, orgId);
      res.json({ updated: true, id: req.params.id });
    } catch (err) {
      logger.error('[TRV] Update comparison error:', err);
      res.status(500).json({ error: 'Failed to update comparison' });
    }
  });

  app.delete('/traces/comparisons/:id', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const orgId = resolveTraceOrgId(req);
      const existing = orgId ? statements.getComparison.get(req.params.id, orgId) : null;
      if (!existing) return res.status(404).json({ error: 'Comparison not found' });
      statements.deleteComparison.run(req.params.id, orgId);
      res.json({ deleted: true, id: req.params.id });
    } catch (err) {
      logger.error('[TRV] Delete comparison error:', err);
      res.status(500).json({ error: 'Failed to delete comparison' });
    }
  });

  app.delete('/traces/comparisons', (req, res) => {
    if (!statements) return unavailable(res);
    const orgId = resolveTraceOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    try {
      statements.deleteAllComparisons.run(orgId);
      res.json({ deleted: true });
    } catch (err) {
      logger.error('[TRV] Clear comparisons error:', err);
      res.status(500).json({ error: 'Failed to clear comparisons' });
    }
  });

  // ── Correlation Cache ──

  app.get('/traces/correlations/:runId', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      // Clean expired correlations first (expiry only, never another org's live rows).
      statements.deleteExpiredCorrelations.run();
      const orgId = resolveTraceOrgId(req);
      const row = orgId ? statements.getCorrelationByRun.get(req.params.runId, orgId) : null;
      if (!row) return res.status(404).json({ error: 'No cached correlation for this run' });
      res.json({ correlation: parseCorrelation(row) });
    } catch (err) {
      logger.error('[TRV] Get correlation error:', err);
      res.status(500).json({ error: 'Failed to get correlation' });
    }
  });

  app.post('/traces/correlations', (req, res) => {
    if (!statements) return unavailable(res);
    const orgId = resolveTraceOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    try {
      const { id, root_run_id, correlation_id, tree, stats, agent_count, handoff_count } = req.body || {};
      if (!id || !root_run_id || !correlation_id) return res.status(400).json({ error: 'id, root_run_id, and correlation_id required' });
      // Default 24h cache TTL
      const expires_at = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      const info = statements.insertCorrelation.run(
        id, root_run_id, correlation_id,
        typeof tree === 'object' ? JSON.stringify(tree) : (tree || '{}'),
        typeof stats === 'object' ? JSON.stringify(stats) : (stats || null),
        agent_count || 0, handoff_count || 0,
        expires_at, orgId
      );
      if (info.changes === 0) return res.status(409).json({ error: 'Correlation id already exists' });
      res.json({ stored: true, id, expires_at });
    } catch (err) {
      logger.error('[TRV] Store correlation error:', err);
      res.status(500).json({ error: 'Failed to store correlation' });
    }
  });

  app.get('/traces/correlations', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 30, 200);
      const offset = parseInt(req.query.offset, 10) || 0;
      const orgId = resolveTraceOrgId(req);
      if (!orgId) return res.json({ correlations: [], total: 0, offset, limit });
      const rows = statements.listCorrelations.all(orgId, limit, offset);
      const total = statements.countCorrelations.get(orgId).total;
      res.json({ correlations: rows.map(parseCorrelation), total, offset, limit });
    } catch (err) {
      logger.error('[TRV] List correlations error:', err);
      res.status(500).json({ error: 'Failed to list correlations' });
    }
  });

  app.delete('/traces/correlations/:runId', (req, res) => {
    if (!statements) return unavailable(res);
    const orgId = resolveTraceOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    try {
      statements.deleteCorrelation.run(req.params.runId, orgId);
      res.json({ deleted: true, runId: req.params.runId });
    } catch (err) {
      logger.error('[TRV] Delete correlation error:', err);
      res.status(500).json({ error: 'Failed to delete correlation' });
    }
  });
}

// ── Replay sessions (same org rule; rows hold the original trace, query,
// layer/mock config and replay result) ──

function createTraceReplaySessionStore(db) {
  if (!db) return null;
  return {
    insertReplaySession: db.prepare(`
      INSERT INTO replay_sessions (id, run_id, status, query, layer_config, mock_config, original_trace, created_at, org_id, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?)
    `),
    updateReplaySession: db.prepare(`
      UPDATE replay_sessions SET status = ?, replay_result = ?, completed_at = datetime('now') WHERE id = ? AND org_id = ?
    `),
    getReplaySession: db.prepare('SELECT * FROM replay_sessions WHERE id = ? AND org_id = ?'),
    listReplaySessions: db.prepare('SELECT * FROM replay_sessions WHERE org_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'),
    countReplaySessions: db.prepare('SELECT COUNT(*) as total FROM replay_sessions WHERE org_id = ?'),
    deleteReplaySession: db.prepare('DELETE FROM replay_sessions WHERE id = ? AND org_id = ?'),
    deleteAllReplaySessions: db.prepare('DELETE FROM replay_sessions WHERE org_id = ?'),
  };
}

function parseReplaySession(row) {
  try { row.layer_config = JSON.parse(row.layer_config); } catch {}
  try { row.mock_config = JSON.parse(row.mock_config); } catch {}
  try { row.original_trace = JSON.parse(row.original_trace); } catch {}
  try { row.replay_result = JSON.parse(row.replay_result); } catch {}
  return row;
}

function registerTraceReplaySessionRoutes(app, { statements, logger = console } = {}) {
  const unavailable = (res) => res.status(503).json({ error: 'Trace storage not available' });

  app.post('/traces/replay-sessions', (req, res) => {
    if (!statements) return unavailable(res);
    const orgId = resolveTraceOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    try {
      const { id, run_id, status, query, layer_config, mock_config, original_trace } = req.body || {};
      if (!id || !run_id) return res.status(400).json({ error: 'id and run_id required' });
      try {
        statements.insertReplaySession.run(
          id, run_id, status || 'pending',
          query || null,
          typeof layer_config === 'object' ? JSON.stringify(layer_config) : (layer_config || null),
          typeof mock_config === 'object' ? JSON.stringify(mock_config) : (mock_config || null),
          typeof original_trace === 'object' ? JSON.stringify(original_trace) : (original_trace || null),
          orgId, resolveTraceUserId(req)
        );
      } catch (err) {
        if (isUniqueViolation(err)) return res.status(409).json({ error: 'Replay session id already exists' });
        throw err;
      }
      const session = statements.getReplaySession.get(id, orgId);
      res.json({ session: parseReplaySession(session) });
    } catch (err) {
      logger.error('[TRV] Create replay session error:', err);
      res.status(500).json({ error: 'Failed to create replay session' });
    }
  });

  app.get('/traces/replay-sessions', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || 30, 200);
      const offset = parseInt(req.query.offset, 10) || 0;
      const orgId = resolveTraceOrgId(req);
      if (!orgId) return res.json({ sessions: [], total: 0, offset, limit });
      const rows = statements.listReplaySessions.all(orgId, limit, offset);
      const total = statements.countReplaySessions.get(orgId).total;
      res.json({ sessions: rows.map(parseReplaySession), total, offset, limit });
    } catch (err) {
      logger.error('[TRV] List replay sessions error:', err);
      res.status(500).json({ error: 'Failed to list replay sessions' });
    }
  });

  app.get('/traces/replay-sessions/:id', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const orgId = resolveTraceOrgId(req);
      const session = orgId ? statements.getReplaySession.get(req.params.id, orgId) : null;
      if (!session) return res.status(404).json({ error: 'Session not found' });
      res.json({ session: parseReplaySession(session) });
    } catch (err) {
      logger.error('[TRV] Get replay session error:', err);
      res.status(500).json({ error: 'Failed to get replay session' });
    }
  });

  app.put('/traces/replay-sessions/:id', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const orgId = resolveTraceOrgId(req);
      const existing = orgId ? statements.getReplaySession.get(req.params.id, orgId) : null;
      if (!existing) return res.status(404).json({ error: 'Session not found' });
      const { status, replay_result } = req.body || {};
      statements.updateReplaySession.run(
        status || existing.status,
        typeof replay_result === 'object' ? JSON.stringify(replay_result) : (replay_result || existing.replay_result),
        req.params.id, orgId
      );
      const updated = statements.getReplaySession.get(req.params.id, orgId);
      try { updated.replay_result = JSON.parse(updated.replay_result); } catch {}
      res.json({ session: updated });
    } catch (err) {
      logger.error('[TRV] Update replay session error:', err);
      res.status(500).json({ error: 'Failed to update replay session' });
    }
  });

  app.delete('/traces/replay-sessions/:id', (req, res) => {
    if (!statements) return unavailable(res);
    try {
      const orgId = resolveTraceOrgId(req);
      const existing = orgId ? statements.getReplaySession.get(req.params.id, orgId) : null;
      if (!existing) return res.status(404).json({ error: 'Session not found' });
      statements.deleteReplaySession.run(req.params.id, orgId);
      res.json({ deleted: true, id: req.params.id });
    } catch (err) {
      logger.error('[TRV] Delete replay session error:', err);
      res.status(500).json({ error: 'Failed to delete replay session' });
    }
  });

  app.delete('/traces/replay-sessions', (req, res) => {
    if (!statements) return unavailable(res);
    const orgId = resolveTraceOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'org_id required' });
    try {
      statements.deleteAllReplaySessions.run(orgId);
      res.json({ deleted: true });
    } catch (err) {
      logger.error('[TRV] Clear replay sessions error:', err);
      res.status(500).json({ error: 'Failed to clear replay sessions' });
    }
  });
}

module.exports = {
  resolveTraceOrgId,
  createTraceComparisonStore,
  registerTraceComparisonRoutes,
  createTraceReplaySessionStore,
  registerTraceReplaySessionRoutes,
};
