'use strict';
/**
 * GET /api/v1/wazuh/read/:tool (quoxai/quox#1503). The per-agent Wazuh reads (wazuh_fim, wazuh_sca, wazuh_rootcheck)
 * over a plain org-scoped REST route. Through POST /api/v1/tools/execute a caller whose hat lacks the tool is
 * auto-delegated to its single holder (argus), which answers in prose or times out; this route has no delegation hop.
 *
 * It runs the SAME in-process tool body (lib/wazuhTools.js WAZUH_TOOLS[tool].execute), so agent_ids batching,
 * agent id validation and the quox.wazuh.* AEE stay identical. The org is the authenticated principal's only (WAZ-2);
 * a body or query org is never read. The answer is the tool result, as tools/execute returns it: a tool failure is
 * HTTP 200 with success:false and its code. An unknown or non-read tool is 404.
 */

const READ_ROUTE_TOOLS = new Set(['wazuh_fim', 'wazuh_sca', 'wazuh_rootcheck']);

/** The tool input from the query string: only the tool's declared properties, coerced by their schema type. */
function inputFromQuery(schema, query) {
  const props = (schema && schema.properties) || {};
  const input = {};
  for (const [key, def] of Object.entries(props)) {
    if (!Object.prototype.hasOwnProperty.call(query || {}, key)) continue;
    const raw = query[key];
    if (def && def.type === 'array') {
      input[key] = (Array.isArray(raw) ? raw : String(raw).split(',')).map((v) => String(v).trim()).filter((v) => v !== '');
    } else if (def && (def.type === 'number' || def.type === 'integer')) {
      const v = Array.isArray(raw) ? raw[0] : raw;
      input[key] = /^\d+$/.test(String(v)) ? Number(v) : v;
    } else {
      input[key] = Array.isArray(raw) ? String(raw[0]) : String(raw);
    }
  }
  return input;
}

/**
 * Express handler. `emitAEE(req, { type, intent, payload })` is the caller's evidence emitter (server.js emitWazuhAEE);
 * auth is the caller's middleware (requireServiceOrUserAuth, requireWazuhOrg).
 */
function wazuhToolReadRoute(emitAEE, deps = {}) {
  return async (req, res) => {
    const tools = deps.tools || require('./wazuhTools.js').WAZUH_TOOLS;
    const name = req.params && req.params.tool;
    const tool = READ_ROUTE_TOOLS.has(name) && Object.prototype.hasOwnProperty.call(tools, name) ? tools[name] : null;
    if (!tool) {
      return res.status(404).json({ success: false, error: `unknown read tool: ${String(name).slice(0, 64)}`, error_code: 'unknown_read_tool', tools: [...READ_ROUTE_TOOLS] });
    }
    const orgId = req.user && (req.user.org_id || req.user.orgId);
    if (!orgId) return res.status(403).json({ success: false, error: 'organisation required', error_code: 'org_required' });
    const ctx = {
      orgId,
      userId: req.user.id,
      emitEnvelope: (env) => emitAEE(req, { type: env && env.type, intent: env && env.intent, payload: env && env.payload }),
    };
    let result;
    try {
      result = await tool.execute(inputFromQuery(tool.input_schema, req.query), ctx);
    } catch (err) {
      result = { success: false, error: 'wazuh_unreachable', message: err && err.message ? err.message : String(err) };
    }
    return res.status(200).json(result);
  };
}

module.exports = { wazuhToolReadRoute, inputFromQuery, READ_ROUTE_TOOLS };
