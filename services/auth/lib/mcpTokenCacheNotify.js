/**
 * MCP-07 (FND_01M6V4Q4PX374N2SGA477X4EZY): tell the collector a qmcp_ token was revoked, so its 60 s positive
 * validation cache drops that token at once instead of honouring it until the entry expires. Same shape as
 * connectorToolsCacheNotify.js: best effort, never blocks or fails the revoke, nothing sent under a test runner
 * unless forced. The token id is not secret; the raw token never leaves auth.
 */
function collectorUrl() {
    return process.env.COLLECTOR_URL || process.env.QUOX_COLLECTOR_URL || 'http://collector:9848';
}

export async function notifyMcpTokenRevoked(tokenId, { fetchImpl = fetch, force = false } = {}) {
    if (!force && (process.env.VITEST || process.env.NODE_ENV === 'test')) return { sent: false, reason: 'test' };
    if (!tokenId) return { sent: false, reason: 'no_token_id' };
    const serviceKey = process.env.INTERNAL_SERVICE_KEY || '';
    try {
        const resp = await fetchImpl(`${collectorUrl()}/api/internal/mcp/tokens/invalidate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(serviceKey ? { 'X-Service-Key': serviceKey } : {}) },
            body: JSON.stringify({ token_id: String(tokenId) }),
            signal: AbortSignal.timeout(3000),
        });
        if (!resp.ok) console.warn(`[mcp-tokens] collector cache invalidate returned ${resp.status} (cache TTL still bounds it)`);
        return { sent: true, status: resp.status };
    } catch (err) {
        console.warn(`[mcp-tokens] collector cache invalidate failed: ${err.message} (cache TTL still bounds it)`);
        return { sent: false, reason: 'error' };
    }
}
