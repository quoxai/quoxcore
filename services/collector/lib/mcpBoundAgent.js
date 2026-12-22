'use strict';

/**
 * mcpBoundAgent.js (MCP-BOUND, owner card 01M9ZKQYRPTJE1CW6C588T7KYN): personal qmcp_ tokens BOUND to one agent.
 *
 * A bound token (mcp_tokens.agent_id set, minted by `quox mcp token create --agent <id>` or the admin
 * agent-identity mint) acts as its user, through that one agent, and nothing wider:
 *   - tools: the bound agent's grant INTERSECTED with the user's own rights (executeTool's agent grant check plus
 *     the role cap, lib/roleToolCap.js); tools/list shows only that intersection;
 *   - a client-supplied agent id (QUOX_AGENT_ID reaches the collector as agent_id in the body or the query; aliases
 *     agentId, selected_agent and the x-agent-id header count too) that differs from the bound agent is REFUSED with
 *     403 before any handler runs, and the refusal is witnessed;
 *   - routes: deny by default. Only the QuoxMCP surface in BOUND_TOKEN_MCP_ROUTES is reachable; every other route
 *     is refused 403 before any handler (createBoundTokenRouteGuard), witnessed;
 *   - MCP resources and prompts follow the bound agent: deny by default, only what BOUND_AGENT_MCP_SCOPE lists for
 *     that agent, never the org-wide set;
 *   - minting one needs the minter to already hold every tool in the agent's grant (agentGrantCheck, asked by auth
 *     over POST /api/internal/mcp/agent-grant-check).
 */

const { isCappedRole } = require('./roleToolCap.js');

/**
 * Explicit per-agent MCP resource and prompt allowlist for bound tokens. An agent with no entry gets NO resources
 * and NO prompts. Names are the `name` field of lib/mcpResources.js buildResourceDefs / buildPromptDefs.
 * Widening an entry is a governance decision: review it like a tool grant.
 */
const BOUND_AGENT_MCP_SCOPE = Object.freeze({
  // MCP-BOUND readers for Claude Desktop and Codex: tool reads only (lib/agentTools.js). Explicit deny of every
  // resource and prompt.
  'claude-desktop-reader': Object.freeze({ resources: Object.freeze([]), prompts: Object.freeze([]) }),
  'codex-reader': Object.freeze({ resources: Object.freeze([]), prompts: Object.freeze([]) }),
});

function normaliseAgentId(id) {
  if (typeof id !== 'string') return null;
  const t = id.trim();
  if (!t) return null;
  const { aliasAgentId } = require('./agentTools.js');
  return String(aliasAgentId(t)).toLowerCase();
}

/** The agent a qmcp_ token is bound to (set by utils/httpAuth.js from auth validate), or null. */
function boundAgentOf(req) {
  const a = req && req.mcpToken && req.mcpToken.agent_id;
  return typeof a === 'string' && a ? a : null;
}

/**
 * Alias fields a route may read an agent id from (VULCAN, MCP-BOUND): the connector execute route reads body.agentId,
 * chat routes read selected_agent. agent_id keeps its historic source label ('body' / 'query'); aliases are labelled
 * 'body.<field>' / 'query.<field>'.
 */
const AGENT_ID_ALIAS_FIELDS = Object.freeze(['agentId', 'selected_agent']);
const AGENT_ID_HEADERS = Object.freeze(['x-agent-id', 'x-quox-agent-id']);

function pushId(out, source, v) {
  if (v === undefined || v === null || v === '') return;
  out.push({ source, value: Array.isArray(v) ? v.join(',') : String(v) });
}

/** Every agent id the client named on this request: agent_id and its aliases in body and query, and agent headers. */
function clientAgentIds(req) {
  const out = [];
  const body = req && req.body && typeof req.body === 'object' ? req.body : null;
  const query = req && req.query && typeof req.query === 'object' ? req.query : null;
  if (body) pushId(out, 'body', body.agent_id);
  if (query) pushId(out, 'query', query.agent_id);
  for (const f of AGENT_ID_ALIAS_FIELDS) {
    if (body) pushId(out, `body.${f}`, body[f]);
    if (query) pushId(out, `query.${f}`, query[f]);
  }
  const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : null;
  if (headers) for (const h of AGENT_ID_HEADERS) pushId(out, `header.${h}`, headers[h]);
  return out;
}

/** null = no conflict; otherwise { bound, requested, source } for the first client agent id that is not the bound one. */
function boundAgentMismatch(req) {
  const bound = boundAgentOf(req);
  if (!bound) return null;
  const want = normaliseAgentId(bound);
  for (const c of clientAgentIds(req)) {
    if (normaliseAgentId(c.value) !== want) return { bound, requested: c.value.slice(0, 64), source: c.source };
  }
  return null;
}

function mismatchMessage(m) {
  return `This MCP token is bound to agent ${m.bound}, but the request named agent ${m.requested}. A bound token only ever acts as its own agent, so nothing ran. Set QUOX_AGENT_ID=${m.bound} in your MCP client, or mint a token for the other agent.`;
}

/**
 * Express middleware: refuse a bound token whose request names another agent. Register right after the auth gate
 * (so before every handler) and again on routes that re-run auth. Witnessed through storeAuditEnvelope.
 */
function createBoundAgentGuard({ storeAuditEnvelope } = {}) {
  return function boundAgentGuard(req, res, next) {
    const m = boundAgentMismatch(req);
    if (!m) return next();
    try {
      if (typeof storeAuditEnvelope === 'function') {
        storeAuditEnvelope({
          type: 'error',
          from: `human.${(req.user && req.user.id) || 'unknown'}`,
          to: 'audit.system',
          intent: 'quox.mcp_token.agent_mismatch_refused',
          corr: `MCPBOUND_${Date.now()}`,
          org_id: (req.user && req.user.org_id) || null,
          payload: {
            token_id: (req.mcpToken && req.mcpToken.id) || null,
            bound_agent: m.bound,
            requested_agent: m.requested,
            source: m.source,
            method: req.method,
            path: req.path,
            user_id: (req.user && req.user.id) || null,
          },
        });
      }
    } catch { /* evidence is best effort; the refusal stands either way */ }
    return res.status(403).json({ success: false, error: 'mcp_token_agent_mismatch', message: mismatchMessage(m), bound_agent: m.bound, requested_agent: m.requested });
  };
}

/**
 * MCP-BOUND route containment (VULCAN blocker 1): the ONLY collector routes a bound token may reach. This is exactly
 * the surface QuoxMCP calls (quoxmcp lib/collector-client.js: listTools, executeTool, listResources, listPrompts).
 * Everything else (connector execute, REST reads and writes, admin) is refused 403 before any handler, so the
 * grant intersection enforced on the MCP tool path cannot be walked around through another route. Widening this list
 * is a governance decision: each new entry must enforce the bound agent's grant itself.
 */
const BOUND_TOKEN_MCP_ROUTES = Object.freeze([
  Object.freeze({ method: 'GET', path: '/api/v1/tools/list' }),       // collector-client.js listTools
  Object.freeze({ method: 'POST', path: '/api/v1/tools/execute' }),   // collector-client.js executeTool
  Object.freeze({ method: 'GET', path: '/api/v1/resources/list' }),   // collector-client.js listResources
  Object.freeze({ method: 'GET', path: '/api/v1/prompts/list' }),     // collector-client.js listPrompts
]);
const _boundRouteKeys = new Set(BOUND_TOKEN_MCP_ROUTES.map((r) => `${r.method} ${r.path}`));

/**
 * Is this request on the bound-token MCP surface? Express matches routes case-insensitively and with an optional
 * trailing slash, so those forms are normalised; anything else (missing method or path included) is not allowed.
 */
function boundRouteAllowed(req) {
  const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : '';
  const raw = req && typeof req.path === 'string' ? req.path : '';
  if (!method || !raw) return false;
  const path = raw.length > 1 ? raw.replace(/\/+$/, '').toLowerCase() : raw.toLowerCase();
  return _boundRouteKeys.has(`${method} ${path}`);
}

// Witness sink for refusals made inside utils/httpAuth.js, which has no storeAuditEnvelope of its own; server.js sets
// it at boot. null = no witness (tests, or before boot wiring).
let _routeWitness = null;
function setBoundRouteWitness(fn) { _routeWitness = typeof fn === 'function' ? fn : null; }

/**
 * Refuse a bound token that is off the MCP surface: witness it (once per request) and send 403. Returns true when it
 * responded, false when the request may proceed (unbound, or an allowed MCP route).
 */
function refuseBoundRoute(req, res, storeAuditEnvelope) {
  const b = boundAgentOf(req);
  if (!b || boundRouteAllowed(req)) return false;
  const method = req && typeof req.method === 'string' ? req.method : null;
  const path = req && typeof req.path === 'string' ? req.path.slice(0, 256) : null;
  const witness = typeof storeAuditEnvelope === 'function' ? storeAuditEnvelope : _routeWitness;
  if (!req._boundRouteRefusalWitnessed) {
    req._boundRouteRefusalWitnessed = true;
    try {
      if (typeof witness === 'function') {
        witness({
          type: 'error',
          from: `human.${(req.user && req.user.id) || 'unknown'}`,
          to: 'audit.system',
          intent: 'quox.mcp_token.route_refused',
          corr: `MCPBOUND_${Date.now()}`,
          org_id: (req.user && req.user.org_id) || null,
          payload: {
            token_id: (req.mcpToken && req.mcpToken.id) || null,
            bound_agent: b,
            method,
            path,
            user_id: (req.user && req.user.id) || null,
          },
        });
      }
    } catch { /* evidence is best effort; the refusal stands either way */ }
  }
  res.status(403).json({
    success: false,
    error: 'mcp_token_route_not_allowed',
    message: `This MCP token is bound to agent ${b} and only reaches the MCP tool surface (tools/list, tools/execute, resources/list, prompts/list), so ${method || '?'} ${path || '?'} was refused and nothing ran. Use a dashboard session or an unbound token for anything else.`,
    bound_agent: b,
  });
  return true;
}

/**
 * Express middleware: a bound token is refused on every route outside BOUND_TOKEN_MCP_ROUTES (deny by default).
 * Unbound tokens, service keys and JWT callers pass untouched. The primary check is inside utils/httpAuth.js's qmcp_
 * branch (it holds on gate-allowlisted routes that run their own auth); this app.use guard is the second belt.
 */
function createBoundTokenRouteGuard({ storeAuditEnvelope } = {}) {
  return function boundTokenRouteGuard(req, res, next) {
    if (refuseBoundRoute(req, res, storeAuditEnvelope)) return undefined;
    return next();
  };
}

/** The bound agent's explicit scope, or the empty (deny) scope. */
function scopeFor(agentId, scope = BOUND_AGENT_MCP_SCOPE) {
  const k = normaliseAgentId(agentId);
  const s = k && Object.prototype.hasOwnProperty.call(scope, k) ? scope[k] : null;
  return { resources: (s && Array.isArray(s.resources)) ? s.resources : [], prompts: (s && Array.isArray(s.prompts)) ? s.prompts : [] };
}

function filterResourcesForBoundAgent(resources, agentId, scope = BOUND_AGENT_MCP_SCOPE) {
  const allow = new Set(scopeFor(agentId, scope).resources);
  return (Array.isArray(resources) ? resources : []).filter((r) => r && allow.has(r.name));
}

function filterPromptsForBoundAgent(prompts, agentId, scope = BOUND_AGENT_MCP_SCOPE) {
  const allow = new Set(scopeFor(agentId, scope).prompts);
  return (Array.isArray(prompts) ? prompts : []).filter((p) => p && allow.has(p.name));
}

/**
 * Does this org role hold this tool at all? viewer/runner hold only tools with a read form: a listed plan read
 * (a multi-action read tool's write actions stay refused per call by lib/roleToolCap.js) or the terminal
 * suggestion offer (a write suggestion is refused per call the same way). Every other role holds every tool.
 */
function roleMayHold(toolName, role) {
  if (!isCappedRole(role)) return true;
  const name = String(toolName || '');
  if (name === require('./turnToolSelection.js').TERMINAL_SUGGEST_TOOL) return true;
  return require('./planMode.js').isPlanRead(name);
}

/** tools/list for a bound token: the grant minus what the user's role does not hold (the intersection). */
function capToolsForRole(tools, role) {
  const list = Array.isArray(tools) ? tools : [];
  if (!isCappedRole(role)) return list;
  return list.filter((t) => t && roleMayHold(t.name, role));
}

/**
 * Does the minter already hold every tool in the agent's grant? Core registry agents only (AGENT_TOOLS keys).
 * -> { known: false } | { known: true, agent_id, tools: [...], missing: [{ tool, why }] }
 * A tool is missing when the minter's role does not hold it (roleMayHold), or when it is an instance
 * operator tool (operator-only, operator Prometheus, instance host exec) and the minter is not that operator.
 * deps: { resolveOperatorOrg, isInstanceAdmin } for lib/operatorOnlyTools.js.
 */
async function agentGrantCheck({ agentId, role, orgId, userId } = {}, deps = {}) {
  const { AGENT_TOOLS } = require('./agentTools.js');
  const k = normaliseAgentId(agentId);
  if (!k || !Object.prototype.hasOwnProperty.call(AGENT_TOOLS, k)) return { known: false, agent_id: k };
  const tools = Array.from(new Set(AGENT_TOOLS[k] || []));
  const ops = require('./operatorOnlyTools.js');
  const ctx = { orgId: orgId || null, userId: userId || null };
  const missing = [];
  for (const tool of tools) {
    if (!roleMayHold(tool, role)) { missing.push({ tool, why: 'role_read_only' }); continue; }
    if (ops.OPERATOR_ONLY_TOOLS.has(tool) && await ops.operatorOnlyRefusal(tool, ctx, deps)) { missing.push({ tool, why: 'operator_only' }); continue; }
    if (ops.OPERATOR_ONLY_PROMETHEUS_TOOLS.has(tool) && await ops.operatorOnlyPrometheusRefusal(tool, ctx, deps)) { missing.push({ tool, why: 'operator_only' }); continue; }
    if (ops.INSTANCE_HOST_EXEC_TOOLS.has(tool) && await ops.instanceHostExecRefusal(tool, ctx, deps)) { missing.push({ tool, why: 'instance_fleet' }); continue; }
  }
  return { known: true, agent_id: k, tools, missing };
}

module.exports = {
  BOUND_AGENT_MCP_SCOPE,
  BOUND_TOKEN_MCP_ROUTES,
  AGENT_ID_ALIAS_FIELDS,
  AGENT_ID_HEADERS,
  boundRouteAllowed,
  createBoundTokenRouteGuard,
  refuseBoundRoute,
  setBoundRouteWitness,
  boundAgentOf,
  clientAgentIds,
  boundAgentMismatch,
  createBoundAgentGuard,
  filterResourcesForBoundAgent,
  filterPromptsForBoundAgent,
  roleMayHold,
  capToolsForRole,
  agentGrantCheck,
};
