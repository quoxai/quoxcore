'use strict';

/**
 * CO-P3: ContentQ drafting routes (docs/CONTENTQ_P3_CONTRACT.md "Generation").
 *
 *   POST /api/v1/content/drafts               { brand?, format, brief, ingredient?, audience?, channel?, length? }
 *   GET  /api/v1/content/drafts?brand=&format=&limit=
 *   GET  /api/v1/content/drafts/:id
 *   PATCH /api/v1/content/drafts/:id          { body?, title?, change_reason }  (human edit: re-check + revision)
 *   POST /api/v1/content/drafts/:id/discard
 *
 * CO-P3b (docs/CONTENTQ_P3_CONTRACT.md "SCRIBE and briefs"), structured briefs (no model call):
 *   POST /api/v1/content/briefs               { topic, brand?, format?, channel?, audience?, ingredient?, keywords?, length?, cta? }
 *   GET  /api/v1/content/briefs?limit=
 *   GET  /api/v1/content/briefs/:id
 *   POST /api/v1/content/drafts { brief_id, ...overrides } drafts from a stored brief (this org's only).
 *
 * CO-P4 (docs/CONTENTQ_P4_CONTRACT.md), the governed queue over lib/contentq/queue.js:
 *   POST /api/v1/content/slots                { draft_id, channel: x|blog, pillar?, at? }   any org caller; queues only
 *   GET  /api/v1/content/slots?status=&limit=
 *   GET  /api/v1/content/slots/:id
 *   POST /api/v1/content/slots/:id/approve    a PERSON only (deriveActorType human): their own direct approval,
 *                                             receipt approved_by <user>, basis direct; no card is filed
 *   POST /api/v1/content/slots/:id/schedule   { at }  a person only
 *   POST /api/v1/content/slots/:id/cancel     a person only
 *   GET  /api/v1/content/grants?all=
 *   POST /api/v1/content/grants               { brand, channel, pillar }  a human admin/owner only (ORG_MANAGE_SETTINGS)
 *   POST /api/v1/content/grants/:id/revoke    a human admin/owner only
 * An agent's schedule never comes through approve: it is the content_queue tool through the ONE shared gate
 * (lib/contentqQueueTools.js, approvalGate.withApprovalGate). No agent tool reaches approve or the grant routes.
 *
 * Thin router over lib/contentq/draft.js. Mounted in server.js like brand ingest: requireServiceOrUserAuth() +
 * requirePluginEntitlement('contentq'); the handler additionally requires brandq (409 no_brand). The org comes from
 * resolveOrgId (the token's org; a service-key caller names one with org_id). The caller's own bearer (header or
 * access_token cookie, the same token requireServiceOrUserAuth verified) is forwarded to the auth P0 check route, so
 * that route's membership and brandq gates apply to the person, not to the collector.
 */

const express = require('express');
const { createContentDrafting } = require('../lib/contentq/draft.js');
const { createContentBriefs } = require('../lib/contentq/brief.js');
const { resolveOrgId } = require('../lib/feedApiHandlers.js');
const contentQueue = require('../lib/contentq/queue.js');
const { deriveActorType } = require('../utils/actorType.js');
const { isHumanAdmin } = require('../utils/httpAuth.js');

const router = express.Router();
let _audit = null;
let _deps = {};
let _svc = null;
let _b = null; // CO-P3b briefs service

/** Wire in server.js's storeAuditEnvelope. Call once at startup. */
function setAuditFn(fn) {
  if (typeof fn === 'function') { _audit = fn; _svc = null; _q = null; _b = null; contentQueue.setQueueDeps({ ..._queueDeps, audit: _audit }); }
}

let _queueDeps = {};
let _q = null;
/** CO-P4: wire the queue's deps (tests: resolveFacts, store). Also sets the module default the gate and the agent tool use. */
function setQueueDeps(deps) {
  _queueDeps = { ...(deps || {}) };
  _q = null;
  contentQueue.setQueueDeps({ ..._queueDeps, audit: _audit });
}
function qsvc() {
  if (!_q) _q = contentQueue.createContentQueue({ ..._queueDeps, audit: _audit });
  return _q;
}

/** Wire in getClaudeKeys, getProviderKeys, invokeAnthropic, isPluginLicensed; tests may add fetchImpl, authBase, store. */
function setContentDeps(deps) {
  _deps = { ...(deps || {}) };
  _svc = null;
  _b = null;
}

function bsvc() {
  if (!_b) _b = createContentBriefs({ store: _deps.store, audit: _audit });
  return _b;
}

function svc() {
  if (!_svc) _svc = createContentDrafting({ ..._deps, audit: _audit });
  return _svc;
}

/** The verified user JWT this request carried, or null (service key / qmcp callers have none to forward). */
function callerToken(req) {
  if (!req.user || req.mcpToken) return null;
  const h = req.headers.authorization;
  if (typeof h === 'string' && h.startsWith('Bearer ')) return h.slice(7) || null;
  const m = /(?:^|;\s*)access_token=([^;]+)/.exec(req.headers.cookie || '');
  return (req.cookies && req.cookies.access_token) || (m ? decodeURIComponent(m[1]) : null);
}

function ctxOf(req) {
  return {
    orgId: resolveOrgId(req),
    actor: req.user ? `user.${req.user.id || 'unknown'}` : `service.${req.serviceAgent || 'quox'}`,
    token: callerToken(req),
  };
}

function handle(fn, { needsModel = false } = {}) {
  return async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.orgId) return res.status(400).json({ error: 'org_required', message: 'No organisation context: a service caller must name org_id.' });
    if (needsModel && (typeof _deps.invokeAnthropic !== 'function' || typeof _deps.isPluginLicensed !== 'function')) {
      return res.status(503).json({ error: 'drafting_unavailable', message: 'ContentQ drafting is not wired on this collector.' });
    }
    try {
      const r = await fn(req, ctx);
      return res.status(r.status).json(r.body);
    } catch (err) {
      console.error(`[contentq] unexpected failure: ${err.message}`);
      return res.status(500).json({ error: 'contentq_failed', message: 'ContentQ failed unexpectedly.' });
    }
  };
}

// ── CO-P4 queue ─────────────────────────────────────────────────────────────

function initiatedBy(req) {
  const t = deriveActorType(req);
  if (t === 'agent') return `agent:${(req.user && req.user.agent_id) || 'unknown'}`;
  if (t === 'service') return `service:${req.serviceAgent || 'quox'}`;
  return 'person';
}
const personOnly = (message) => ({ status: 403, body: { error: 'person_required', message } });
const qctx = (req, ctx) => ({ ...ctx, userId: (req.user && req.user.id) || null, initiatedBy: initiatedBy(req) });

router.post('/slots', handle((req, ctx) => qsvc().queue(req.body || {}, qctx(req, ctx))));
router.get('/slots', handle((req, ctx) => qsvc().list(req.query || {}, ctx)));
router.get('/slots/:id', handle((req, ctx) => qsvc().get(req.params.id, ctx)));
router.post('/slots/:id/approve', handle(async (req, ctx) => {
  if (deriveActorType(req) !== 'human') return personOnly('Only a person approves a content slot here. An agent asks through its approval card.');
  return qsvc().approve(req.params.id, { ...ctx, approvedBy: req.user.id, basis: 'direct' });
}));
router.post('/slots/:id/schedule', handle(async (req, ctx) => {
  if (deriveActorType(req) !== 'human') return personOnly('Only a person schedules an approved content slot.');
  return qsvc().schedule(req.params.id, req.body || {}, ctx);
}));
// VULCAN FND_01M98S726K92YG9AHXF0BT3NWN: cancel is person-only like approve and schedule, so an agent or a
// service key can never cancel a person's approved post.
router.post('/slots/:id/cancel', handle(async (req, ctx) => {
  if (deriveActorType(req) !== 'human') return personOnly('Only a person cancels a content slot.');
  return qsvc().cancel(req.params.id, ctx);
}));

router.get('/grants', handle((req, ctx) => qsvc().listGrants(req.query || {}, ctx)));
router.post('/grants', handle(async (req, ctx) => {
  if (!isHumanAdmin(req)) return personOnly('Only an organisation owner or admin (manage settings) can create a standing grant, and never an agent.');
  return qsvc().createGrant(req.body || {}, qctx(req, ctx));
}));
router.post('/grants/:id/revoke', handle(async (req, ctx) => {
  if (!isHumanAdmin(req)) return personOnly('Only an organisation owner or admin (manage settings) can revoke a standing grant.');
  return qsvc().revokeGrant(req.params.id, qctx(req, ctx));
}));

router.post('/briefs', handle((req, ctx) => bsvc().create(req.body || {}, ctx)));
router.get('/briefs', handle((req, ctx) => bsvc().list(req.query || {}, ctx)));
router.get('/briefs/:id', handle((req, ctx) => bsvc().get(req.params.id, ctx)));

router.post('/drafts', handle((req, ctx) => svc().draft(req.body || {}, ctx), { needsModel: true }));
router.get('/drafts', handle((req, ctx) => svc().list(req.query || {}, ctx)));
router.get('/drafts/:id', handle((req, ctx) => svc().get(req.params.id, ctx)));
router.patch('/drafts/:id', handle((req, ctx) => svc().edit(req.params.id, req.body || {}, ctx)));
router.post('/drafts/:id/discard', handle((req, ctx) => svc().discard(req.params.id, ctx)));

function contentStats() { return svc().stats(); }

/**
 * CONTENT-OPS: the discard route's own handler, in-process, for the content_discard chat tool's approved effect
 * (lib/contentqDiscardTool.js). The approved resume runs with no bearer, so it cannot call POST /drafts/:id/discard
 * over HTTP; this is the same svc().discard that route runs, with the same audit envelope (quox.content.discard).
 */
function discardDraft(id, { orgId, actor, requestedBy, approvedBy, approvalId } = {}) {
  if (!orgId) return Promise.resolve({ status: 400, body: { error: 'org_required', message: 'No organisation context.' } });
  return svc().discard(id, { orgId, actor, requestedBy, approvedBy, approvalId });
}

module.exports = { router, setAuditFn, setContentDeps, setQueueDeps, contentStats, callerToken, discardDraft };
