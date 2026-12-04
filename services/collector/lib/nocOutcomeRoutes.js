'use strict';

/**
 * NQ-5b NOC tool-outcome reads: GET /noc/tool-outcomes and GET /noc/tool-outcomes/stats.
 *
 * VULCAN FND_01M7930AQNEZRDS5SV3DQ13MVM: these took ?orgId from the query with no caller check
 * (and with none named, returned every org), behind a gate that only asks for SOME signed-in
 * caller. Rows carry org_id, user_id, agent_id and free-text errors, so any user of any org could
 * read another org's tool telemetry. The org now comes from the caller only:
 *   - a user (req.user) always reads their own org; an orgId they name is ignored;
 *   - a service call names the org in x-org-id (or orgId when no header), and a header and a
 *     query that disagree are refused (400 org_conflict);
 *   - no org at all is refused (400 org_required), never an instance-wide read.
 */

function nocCallerOrg(req) {
  if (req && req.user) return { orgId: req.user.org_id || req.user.orgId || null };
  if (!req || !req.service) return { orgId: null };
  const hdr = (req.headers && (req.headers['x-org-id'] || req.headers['x-quox-org-id'])) || null;
  const named = (req.query && req.query.orgId) || null;
  if (hdr != null && named != null && String(hdr) !== String(named)) return { conflict: true };
  return { orgId: hdr || named || null };
}

function callerOrgOr400(req, res) {
  const pick = nocCallerOrg(req);
  if (pick.conflict) {
    res.status(400).json({ error: 'orgId in the request does not match the acting org (x-org-id)', error_code: 'org_conflict' });
    return null;
  }
  if (!pick.orgId) {
    res.status(400).json({ error: 'an org is required: tool outcomes are read for one org', error_code: 'org_required' });
    return null;
  }
  return String(pick.orgId);
}

function registerNocOutcomeRoutes(app, { listOutcomes, getStats, validWindows = ['1h', '24h', '7d', '30d'] } = {}) {
  if (typeof listOutcomes !== 'function' || typeof getStats !== 'function') {
    throw new Error('registerNocOutcomeRoutes requires listOutcomes and getStats');
  }

  // List recent NOC tool outcomes for the caller's org, optionally filtered by tool/agent/success/since.
  app.get('/noc/tool-outcomes', (req, res) => {
    const orgId = callerOrgOr400(req, res);
    if (!orgId) return;
    try {
      const { tool, agent, since } = req.query;
      let success;
      if (req.query.success === 'true') success = true;
      else if (req.query.success === 'false') success = false;
      res.json(listOutcomes({
        tool: tool || null,
        agent: agent || null,
        orgId,
        success,
        since: since || null,
        limit: req.query.limit,
        offset: req.query.offset,
      }));
    } catch (err) {
      console.error('[NOC Outcomes] List error:', err);
      res.status(500).json({ error: 'Failed to list tool outcomes' });
    }
  });

  // Per-tool success rate / avg duration / error counts over a rolling window, for the caller's org.
  app.get('/noc/tool-outcomes/stats', (req, res) => {
    const window = req.query.window || '24h';
    if (!validWindows.includes(window)) {
      return res.status(400).json({ error: 'window must be 1h, 24h, 7d, or 30d' });
    }
    const orgId = callerOrgOr400(req, res);
    if (!orgId) return;
    try {
      res.json(getStats({ window, tool: req.query.tool || null, agent: req.query.agent || null, orgId }));
    } catch (err) {
      console.error('[NOC Outcomes] Stats error:', err);
      res.status(500).json({ error: 'Failed to get tool outcome stats' });
    }
  });
}

module.exports = { registerNocOutcomeRoutes, nocCallerOrg };
