'use strict';

/**
 * GET /api/v1/mcp/sessions/:session_id/calls: per-session MCP tool-call history (MCPB-HARDEN-3D).
 *
 * VULCAN FND_01M6V4PZPA6EFN9YSEGEYAND4Z (quox#1610 Gate 0): the query matched envelopes on
 * payload.session_id alone, so any authenticated user of any org read another org's MCP call history,
 * and the default session id MCP_<org>_<user> is guessable. Every read is now filtered by the caller's
 * org (the envelopes.org_id column, or the payload's org_id/orgId: both are written from the server-side
 * ctx.orgId, and ops.tool.executed carries only payload.org_id), resolved by lib/callerOrgScope.js: the authenticated identity's org, or an org a trusted service
 * caller names. No org -> 400, never everyone's rows. json_valid() keeps one malformed stored payload from
 * turning the whole read into a 500.
 *
 * server.js mounts sessionCallsHandler (behind requireServiceOrUserAuth) with the statement this module
 * prepares, so the tests drive the same code the route runs.
 */

const { resolveCallerOrgId } = require('./callerOrgScope.js');

const SESSION_CALLS_SQL = `
  SELECT id, ts, type, intent, payload, "from"
  FROM envelopes
  WHERE intent IN ('aocl.tool.execute', 'ops.tool.executed')
    AND json_valid(payload)
    AND (org_id = ? OR json_extract(payload, '$.org_id') = ? OR json_extract(payload, '$.orgId') = ?)
    AND json_extract(payload, '$.session_id') = ?
  ORDER BY ts DESC
  LIMIT ?
`;

function prepareSessionCalls(aeeDb) {
  return aeeDb.prepare(SESSION_CALLS_SQL);
}

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

function summariseRow(row) {
  let tool_name = null;
  let success = true;
  let duration_ms = null;
  let args_summary = null;
  try {
    const p = JSON.parse(row.payload);
    tool_name = p.tool || p.tool_name || null;
    success = (p.success !== false);
    duration_ms = p.duration_ms != null ? p.duration_ms : (p.duration != null ? p.duration : null);
    const argsRaw = JSON.stringify(p.args || p.input || {});
    args_summary = argsRaw.length > 80 ? argsRaw.slice(0, 80) + '…' : argsRaw;
  } catch (_) {
    // Malformed JSON: keep null fields, still include the row
  }
  return { id: row.id, ts: row.ts, intent: row.intent, tool_name, success, duration_ms, args_summary };
}

/** getStatement() -> the prepared statement, or null when the AEE DB is not initialised. */
function sessionCallsHandler({ getStatement }) {
  return function sessionCalls(req, res) {
    const { session_id } = req.params || {};
    if (!session_id || typeof session_id !== 'string' || session_id.trim().length === 0) {
      return res.status(400).json({ error: 'validation_failed', message: 'session_id is required' });
    }
    if (session_id.length > 256) {
      return res.status(400).json({ error: 'validation_failed', message: 'session_id must be <= 256 characters' });
    }
    const orgId = resolveCallerOrgId(req);
    if (!orgId) {
      return res.status(400).json({ error: 'org_required', message: 'The calling organisation could not be established, so no session calls were read.' });
    }

    let limit = DEFAULT_LIMIT;
    if (req.query && req.query.limit !== undefined) {
      const parsed = parseInt(req.query.limit, 10);
      limit = (!Number.isFinite(parsed) || parsed < 1) ? DEFAULT_LIMIT : Math.min(parsed, MAX_LIMIT);
    }

    const stmt = getStatement();
    if (!stmt) return res.json({ session_id, calls: [], total: 0 });

    let rows;
    try {
      const org = String(orgId);
      rows = stmt.all(org, org, org, session_id, limit);
    } catch (err) {
      console.error('[MCPB-HARDEN-3D] DB query error for session calls:', err.message);
      return res.status(500).json({ error: 'internal_error', message: 'Failed to query session calls' });
    }
    const calls = rows.map(summariseRow);
    return res.json({ session_id, calls, total: calls.length });
  };
}

module.exports = { SESSION_CALLS_SQL, prepareSessionCalls, sessionCallsHandler };
