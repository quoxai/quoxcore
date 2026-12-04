/**
 * 'mcp.*' endpoints: per-user QuoxMCP tokens and the personalised Claude Desktop bundle.
 *
 *   - mcp.tokens.*   auth service, services/auth/routes/mcp-tokens.js (mounted /api/auth/tokens/mcp, requireAuth,
 *                    scoped to the caller: list/revoke only ever see the caller's own tokens; create needs an org context).
 *   - mcp.bundle     collector, services/collector/routes/mcp-bundle.js (JWT only). POST { token, collector_url, agent_id }
 *                    returns a .mcpb zip whose manifest EMBEDS the token as QUOX_SERVICE_KEY. Binary, read with raw: true.
 */

export const mcp = {
  'mcp.tokens.create': {
    method: 'POST',
    service: 'auth',
    path: () => '/api/auth/tokens/mcp',
    tags: ['live-write'],
  },
  'mcp.tokens.list': {
    method: 'GET',
    service: 'auth',
    path: () => '/api/auth/tokens/mcp',
    tags: ['live-safe'],
  },
  'mcp.tokens.revoke': {
    method: 'DELETE',
    service: 'auth',
    path: ({ id }) => `/api/auth/tokens/mcp/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'mcp.bundle': {
    method: 'POST',
    service: 'collector',
    path: () => '/api/v1/mcp/bundle',
    tags: ['live-write'],
  },
};
