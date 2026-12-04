'use strict';
/**
 * WAZ live failure (main 834927eb0, 2026-11-16): quox delegated a silence to metrics with no expect_tool, so the
 * invocation recorded expect_tool null and the person's own direct ask was carded at the metrics hop.
 *
 * resolveExpectTool: the specialist tool a delegation hop exists to use, for the server-minted invocation.
 *  - the model named one on delegate_to_agent (expect_tool): that one, source 'model';
 *  - else derived from the PERSON's own words this turn (the server turn record, approvalTurnContext.getTurn, same
 *    person only, exactly as delegationBody.js reads personWords), routed by turnToolSelection.routedToolNames and
 *    kept to tools the child holds itself and that a direct ask can authorize (approvalGate DIRECT_REQUEST_OK_TOOLS,
 *    the only reader of a derived value); set only when exactly ONE tool results, source 'person_ask';
 *  - else { tool: null, source: null }.
 * Never derived from the model's task or context text. Any error is null (the hop is then carded as before).
 */
function resolveExpectTool({ input = {}, ctx = {}, childAgent } = {}) {
  const named = input && typeof input.expect_tool === 'string' ? input.expect_tool.trim() : '';
  if (named) return { tool: named, source: 'model' };
  try {
    const conv = ctx.session_id || ctx.conversationId;
    if (!conv || !ctx.orgId || !ctx.userId) return { tool: null, source: null };
    const t = require('./approvalTurnContext.js').getTurn(conv, ctx.orgId);
    if (!t || !t.text || !t.userId || String(t.userId) !== String(ctx.userId)) return { tool: null, source: null };
    const at = require('./agentTools.js');
    const key = typeof at.canonicalAgentId === 'function' ? at.canonicalAgentId(childAgent) : childAgent;
    const pool = at.AGENT_TOOLS && at.AGENT_TOOLS[key];
    if (!Array.isArray(pool)) return { tool: null, source: null };
    const okTools = require('./approvalGate.js').DIRECT_REQUEST_OK_TOOLS;
    const routed = require('./turnToolSelection.js').routedToolNames(String(t.text));
    const hits = [...new Set(routed)].filter((n) => pool.includes(n) && okTools && okTools.has(n));
    return hits.length === 1 ? { tool: hits[0], source: 'person_ask' } : { tool: null, source: null };
  } catch { return { tool: null, source: null }; }
}

module.exports = { resolveExpectTool };
