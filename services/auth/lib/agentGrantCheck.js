/**
 * MCP-BOUND: before auth mints a personal qmcp_ token BOUND to an agent, it asks the collector whether the minter
 * already holds every tool in that agent's grant (services/collector/lib/mcpBoundAgent.js agentGrantCheck, served
 * on POST /api/internal/mcp/agent-grant-check). The agent registry and the role cap live in the collector, so this
 * is the one place auth learns them. Throws on any failure: the caller fails the mint closed (503), never open.
 */
function collectorUrl() {
    return process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848';
}

export async function checkAgentGrantWithCollector({ agentId, orgId, userId, role }, { fetchImpl = fetch } = {}) {
    const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
    if (!serviceKey) throw new Error('INTERNAL_SERVICE_KEY not configured');
    const resp = await fetchImpl(`${collectorUrl()}/api/internal/mcp/agent-grant-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Key': serviceKey },
        body: JSON.stringify({ agent_id: agentId, org_id: orgId, user_id: userId, role: role || null }),
        signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) throw new Error(`collector agent-grant-check answered ${resp.status}`);
    const body = await resp.json();
    if (!body || typeof body.known !== 'boolean') throw new Error('collector agent-grant-check gave no verdict');
    if (body.known && !Array.isArray(body.missing)) throw new Error('collector agent-grant-check gave no missing list');
    return body;
}
