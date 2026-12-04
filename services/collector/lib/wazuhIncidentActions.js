/**
 * WAZ P7 incident actions, mounted beside the WAZ P6 incidents router (same path, same guards in server.js):
 *
 *   POST /api/v1/wazuh/incidents/:id/diagnose   read-only host diagnosis, allowlisted reads only, no approval card (a person)
 *   POST /api/v1/wazuh/incidents/:id/escalate   { engagement?: id|name } file it as a QuoxSecurity finding (a person)
 *
 * The org is always the principal's. Another org's incident or engagement is a 404, and nothing is written.
 * The diagnosis is witnessed by wazuhAlerts.recordDiagnosis, the escalation by wazuhEscalate (both AEE).
 */

'use strict';

const orgOf = (req) => { const o = req.user && (req.user.org_id || req.user.orgId); return typeof o === 'string' && o ? o : null; };
const actorOf = (req) => { const u = req.user || {}; return u.email || u.id || null; };

// journey-wazuh-incident-loop turn 3 (2026-11-15): `quox wazuh incidents diagnose` is a READ leaf (VULCAN's conditions:
// no cards from a read turn, nothing from alert text executable, requireHuman + org scope kept, only the witnessed
// diagnosis record written). A person's diagnosis runs the allowlisted reads only; off-list reads are recorded, never sent.
const MANUAL_DIAGNOSE = Object.freeze({ trigger: 'manual', mode: 'auto' });

function createWazuhIncidentActionsRouter(deps = {}) {
  const express = require('express');
  const router = express.Router();
  const { requireWazuhOrg } = require('../routes/wazuhGuards.js');
  const requireHuman = (req, res, next) => {
    if (!(req.user && req.user.id)) return res.status(403).json({ error: 'a signed-in person is required', error_code: 'human_required' });
    return next();
  };
  const diagnose = deps.diagnose || ((orgId, id) => require('./wazuhDiagnose.js').diagnoseIncident(orgId, id, MANUAL_DIAGNOSE));
  const escalate = deps.escalate || ((orgId, id, opts) => require('./wazuhEscalate.js').escalateIncident(orgId, id, opts));

  router.post('/:id/diagnose', requireWazuhOrg, requireHuman, async (req, res) => {
    const org = orgOf(req);
    try {
      if (!require('./wazuhAlerts.js').getIncident(org, req.params.id)) return res.status(404).json({ error: 'incident not found', error_code: 'not_found' });
      const incident = await diagnose(org, req.params.id);
      if (!incident) return res.status(404).json({ error: 'incident not found', error_code: 'not_found' });
      return res.json({ incident });
    } catch (err) {
      if (err && err.code === 'not_found') return res.status(404).json({ error: 'incident not found', error_code: 'not_found' });
      console.error('[wazuh-actions] diagnose failed:', err && err.message);
      return res.status(503).json({ error: 'diagnosis unavailable', error_code: 'diagnose_unavailable' });
    }
  });

  router.post('/:id/escalate', requireWazuhOrg, requireHuman, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const engagementId = typeof body.engagement === 'string' && body.engagement.trim() ? body.engagement.trim().slice(0, 200) : undefined;
    try {
      const out = await escalate(orgOf(req), req.params.id, { engagementId, actor: actorOf(req), userId: req.user && req.user.id });
      return res.status(201).json(out);
    } catch (err) {
      const code = err && err.code;
      if (code === 'not_found') return res.status(404).json({ error: 'incident not found', error_code: 'not_found' });
      if (code === 'engagement_not_found') return res.status(404).json({ error: `no engagement ${engagementId} in this org`, error_code: 'engagement_not_found' });
      if (code === 'already_escalated') return res.status(409).json({ error: err.message, error_code: 'already_escalated', escalation: err.escalation });
      if (code === 'invalid_input') return res.status(400).json({ error: err.message, error_code: 'invalid_input', ...(err.matches ? { matches: err.matches } : {}) });
      if (code === 'store_unavailable') return res.status(503).json({ error: err.message, error_code: 'store_unavailable' });
      console.error('[wazuh-actions] escalate failed:', err && err.message);
      return res.status(500).json({ error: 'escalation failed', error_code: 'escalate_failed' });
    }
  });

  return router;
}

module.exports = { createWazuhIncidentActionsRouter, MANUAL_DIAGNOSE };
