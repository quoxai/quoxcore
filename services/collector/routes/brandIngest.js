'use strict';

/**
 * CO-P1: POST /api/v1/brand/ingest (docs/BRAND_CANON_P1_CONTRACT.md "Ingest (collector)").
 *
 * Thin route over lib/brandCanon/ingest.js. Mounted in server.js like quoxlens: requireServiceOrUserAuth() +
 * requirePluginEntitlement('brandq'). The org comes from resolveOrgId (the token's org; a service-key caller names
 * one with org_id). A file can be up to 10 MB decoded (~14 MB base64), past the blanket 1 MB JSON parser, so server.js
 * registers ingestBodyParser for INGEST_PATH BEFORE the blanket parser, behind auth so an anonymous caller never gets
 * a 15 MB parse.
 */

const express = require('express');
const { createBrandIngest } = require('../lib/brandCanon/ingest.js');
const { resolveOrgId } = require('../lib/feedApiHandlers.js');

const INGEST_PATH = '/api/v1/brand/ingest';
const INGEST_BODY_LIMIT = '15mb';

const router = express.Router();
let _audit = null;
let _deps = {};
let _ingest = null;

/** Wire in server.js's storeAuditEnvelope. Call once at startup. */
function setAuditFn(fn) {
  if (typeof fn === 'function') { _audit = fn; _ingest = null; }
}

/** Wire in the model/key deps (getClaudeKeys, getProviderKeys, invokeAnthropic); tests may add fetchImpl etc. */
function setIngestDeps(deps) {
  _deps = { ...(deps || {}) };
  _ingest = null;
}

function getIngest() {
  if (!_ingest) _ingest = createBrandIngest({ ..._deps, audit: _audit });
  return _ingest;
}

function ingestBodyParser(expressLib = express) {
  return expressLib.json({ limit: INGEST_BODY_LIMIT });
}

router.post('/ingest', async (req, res) => {
  const orgId = resolveOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'org_required', message: 'No organisation context: a service caller must name org_id.' });
  if (typeof _deps.invokeAnthropic !== 'function') return res.status(503).json({ error: 'ingest_unavailable', message: 'Brand ingest is not wired on this collector.' });
  const actor = req.user ? `user.${req.user.id || 'unknown'}` : `service.${req.serviceAgent || 'quox'}`;
  try {
    const r = await getIngest()(req.body || {}, { orgId, actor });
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error(`[brandIngest] unexpected failure: ${err.message}`);
    return res.status(500).json({ error: 'ingest_failed', message: 'Brand ingest failed unexpectedly.' });
  }
});

function ingestStats() { return getIngest().stats(); }

module.exports = { router, setAuditFn, setIngestDeps, ingestBodyParser, ingestStats, INGEST_PATH };
