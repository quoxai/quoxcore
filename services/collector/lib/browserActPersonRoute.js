'use strict';

/**
 * BROWSERQ-P1 (VULCAN design (b)): the person-only route for the CLI Act plane, POST /api/v1/browser/act/execute.
 *
 * Why: `quox browser session list|close|state|click|type|fill|select|extract|pdf` ran a person's JWT through
 * /api/v1/tools/execute, which runs a plain human as agent quox (lib/agentIdResolver.js); the Act tools are held by
 * agent browser-q only, so every Act verb was refused ("Agent quox is not authorized to use browser_session_list").
 *
 * The bars this file enforces (the reviewer's, all mandatory):
 *   1. Verified human only, fail closed. A service key, a qmcp_ (MCP) token, a per-turn chat token, an agent token
 *      and an attach lease are each 403 human_required (utils/actorType.js deriveActorType is the classifier).
 *   2. The tool runs as agent browser-q, chosen HERE from ACT_PERSON_TOOLS, never from the body or a claim. A tool
 *      not on the list is 400. The receipt names the person (on_behalf_of.user_id) and browser-q (agent_id).
 *   3. Execution is the tools/execute handler itself (server.js toolsExec), handed a derived request that carries
 *      the ACT_PLANE_RUN marker; nothing is reimplemented, so the approval hold, licence gate, hat gate, role cap
 *      and receipts are exactly the ones tools/execute applies.
 *   4. The org is the verified JWT's only; an input session_id that names another org's session is 403
 *      org_mismatch (ScreenCap sessions are namespaced `org:<orgId>:<id>`, lib/screencapExecute.js orgSessionId).
 */

const { deriveActorType } = require('../utils/actorType.js');
const { getRequiredPluginForTool, AGENT_TOOLS } = require('./agentTools.js');

const ACT_PLANE_AGENT = 'browser-q';

// The S3 Act plane verbs' tools (cli/lib/browser/registry.js, plane 'act', slice 'S3', incl. extract's tools_by_kind)
// that browser-q owns in the agentTools owner map (TOOL_REQUIRES_PLUGIN === 'browser-q'). browser_navigate (session
// open) and browser_extract (--kind text) are NOT owner-map tools: quox already holds both, so they stay on
// tools/execute. Pinned against the registry and the owner map by test/browserActPersonRoute.test.js.
const ACT_PERSON_TOOLS = Object.freeze([
  'browser_session_list', 'browser_session_close', 'browser_a11y_snapshot',
  'browser_click', 'browser_type', 'browser_fill_form', 'browser_select',
  'browser_extract_links', 'browser_extract_table', 'browser_extract_metadata', 'browser_extract_template',
  'browser_pdf',
]);
const ACT_PERSON_TOOL_SET = new Set(ACT_PERSON_TOOLS);

// Set only by this module on a derived request; express never maps a body or header onto a Symbol key.
const ACT_PLANE_RUN = Symbol('browserq.actPlanePersonRun');

function humanRequired(why) {
  return { status: 403, body: { success: false, error: 'human_required', message: `The Browser-Q Act route is for a signed-in person only (${why}).` } };
}

/** The refusal for a caller that is not a verified human, or null. Fail closed: any doubt refuses. */
function callerRefusal(req) {
  if (!req || !req.user) return humanRequired(req && req.service === true ? 'service key' : 'no verified person');
  if (req.service === true) return humanRequired('service key');
  if (req.mcpToken) return humanRequired('MCP token');
  const u = req.user;
  if (u.aud || u.turn_id || u.conversation_id) return humanRequired('chat turn token');
  if (u.attach_lease_id || u.attachLeaseId) return humanRequired('attach lease');
  if (deriveActorType(req) !== 'human') return humanRequired('agent token');
  return null;
}

function callerOrg(user) {
  const org = user && (user.orgId || user.org_id);
  return org ? String(org) : null;
}

/** 403 org_mismatch when input.session_id names a session namespaced to a different org. */
function sessionOrgRefusal(input, orgId) {
  const given = input && typeof input === 'object' ? input.session_id : undefined;
  if (given == null || given === '') return null;
  const s = String(given);
  const own = `org:${encodeURIComponent(orgId)}:`;
  if (s.startsWith('org:') && !s.startsWith(own)) {
    return { status: 403, body: { success: false, error: 'org_mismatch', message: 'That browser session belongs to another organisation.' } };
  }
  return null;
}

/**
 * The route handler. `toolsExecute` is server.js toolsExec, the /api/v1/tools/execute handler.
 * @param {{toolsExecute: (req, res) => any}} deps
 */
function createBrowserActPersonHandler({ toolsExecute } = {}) {
  if (typeof toolsExecute !== 'function') throw new Error('browserActPersonRoute: toolsExecute is required');
  return async function browserActPersonExecute(req, res) {
    const who = callerRefusal(req);
    if (who) return res.status(who.status).json(who.body);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const toolName = typeof body.tool_name === 'string' ? body.tool_name : '';
    if (!ACT_PERSON_TOOL_SET.has(toolName)) {
      return res.status(400).json({ success: false, error: 'tool_not_allowed', message: `${toolName || 'tool_name'} is not a Browser-Q Act plane tool on this route.`, allowed: ACT_PERSON_TOOLS });
    }
    const orgId = callerOrg(req.user);
    if (!orgId) return res.status(403).json({ success: false, error: 'org_required', message: 'Your sign-in carries no organisation.' });
    const input = body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input : {};
    const cross = sessionOrgRefusal(input, orgId);
    if (cross) return res.status(cross.status).json(cross.body);

    const userId = String(req.user.id || req.user.user_id || req.user.sub || '');
    // A derived request: the same verified req (user, headers, ip), a body cut to the three accepted fields (no
    // org_id, user_id, agent_id, session_id or auth_token from the caller), and the server-chosen agent.
    const run = Object.create(req);
    run.body = { tool_name: toolName, input, ...(typeof body.reason === 'string' ? { reason: body.reason } : {}) };
    run[ACT_PLANE_RUN] = Object.freeze({
      agentId: ACT_PLANE_AGENT,
      onBehalfOf: Object.freeze({ user_id: userId || null, surface: 'cli', plane: 'act' }),
    });
    return toolsExecute(run, res);
  };
}

/** The server-chosen run for a derived Act request, or null for every other caller of tools/execute. */
function actPlaneRunOf(req) {
  const r = req ? req[ACT_PLANE_RUN] : null;
  return r && r.agentId === ACT_PLANE_AGENT ? r : null;
}

// Per-user budget for the Act route (VULCAN wiring bar, 2026-11-21). The limiter server.js passes (toolLimiter) is keyed
// by client IP, so every CLI call from one host shares a bucket; this one runs AFTER auth and keys by the verified user
// (org + user id), never the IP. A request with no verified user shares one bucket (auth refuses it anyway).
const ACT_PERSON_LIMIT_PER_MIN = 60;
function actPersonLimitKey(req) {
  const u = req && req.user;
  const id = u && (u.id || u.user_id || u.userId || u.sub);
  return id ? `browser-act:${u.org_id || u.orgId || ''}:${id}` : 'browser-act:unverified';
}
let actPersonLimiter = null;
function personLimiter() {
  if (!actPersonLimiter) {
    const rateLimit = require('express-rate-limit');
    actPersonLimiter = rateLimit({
      windowMs: 60_000, max: ACT_PERSON_LIMIT_PER_MIN, keyGenerator: actPersonLimitKey,
      standardHeaders: true, legacyHeaders: false, message: { success: false, error: 'Too many browser Act calls' },
    });
  }
  return actPersonLimiter;
}

function registerBrowserActPersonRoute(app, { auth, limiter, toolsExecute } = {}) {
  if (!app || typeof auth !== 'function') throw new Error('browserActPersonRoute: app and auth are required');
  const chain = [limiter, auth, personLimiter()].filter((m) => typeof m === 'function');
  app.post('/api/v1/browser/act/execute', ...chain, createBrowserActPersonHandler({ toolsExecute }));
}

/** Self-check used by the test: every listed tool is a browser-q owner-map tool and in browser-q's grant. */
function allowlistIsOwnedByBrowserQ() {
  const grant = new Set(AGENT_TOOLS[ACT_PLANE_AGENT] || []);
  return ACT_PERSON_TOOLS.every((t) => getRequiredPluginForTool(t) === ACT_PLANE_AGENT && grant.has(t));
}

module.exports = {
  ACT_PLANE_AGENT,
  ACT_PERSON_TOOLS,
  ACT_PLANE_RUN,
  callerRefusal,
  sessionOrgRefusal,
  createBrowserActPersonHandler,
  registerBrowserActPersonRoute,
  actPlaneRunOf,
  actPersonLimitKey,
  allowlistIsOwnedByBrowserQ,
};
