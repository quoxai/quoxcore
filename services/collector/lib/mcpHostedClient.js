'use strict';

/**
 * POWERS-P2.B: Collector-side client for mcp_hosted tools.
 * Mirrors mcpEndpointClient.js shape but talks HTTP to powers-host
 * instead of directly to an upstream MCP endpoint.
 *
 * Powers-host at POWERS_HOST_URL handles container spawn, stdio, and JSON-RPC.
 */

const { powersHostHeaders } = require('./powersHostHeaders.js');

const DEFAULT_TIMEOUT_MS = 35_000; // Slightly more than powers-host's 30s timeout

function getPowersHostUrl() {
  return process.env.POWERS_HOST_URL || 'http://powers-host:9849';
}

/**
 * Invoke an MCP tool on a hosted (container-managed) MCP process.
 *
 * @param {string} toolId      - powers_hosted.tool_id
 * @param {string} toolName    - MCP tool name (e.g. 'read_file')
 * @param {object} args        - Tool arguments
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {string} opts.orgId  - calling org, sent as X-Quox-Org (required)
 * @returns {Promise<{ ok: boolean, result?: object, error?: string }>}
 */
async function invokeMcpHostedTool(toolId, toolName, args, { timeoutMs = DEFAULT_TIMEOUT_MS, orgId } = {}) {
  // FND_01M6V4BM290E1G6AG25QP2B93E: powers-host binds the invoke to the org
  // that owns the tool. No org means no request (fail closed).
  if (typeof orgId !== 'string' || orgId.length === 0) {
    return { ok: false, error: 'mcp_hosted_no_org: caller org is required' };
  }

  const url = `${getPowersHostUrl()}/internal/mcp-hosted/${encodeURIComponent(toolId)}/invoke`;

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: powersHostHeaders({ orgId, json: true }),
      body: JSON.stringify({ tool: toolName, args: args || {} }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, error: `transport: ${e.message}` };
  }

  let data;
  try {
    data = await resp.json();
  } catch (_) {
    return { ok: false, error: 'invalid_json_response' };
  }

  if (!resp.ok) {
    const errCode = data?.error || `http_${resp.status}`;
    const detail = data?.detail || '';
    return { ok: false, error: detail ? `${errCode}: ${detail}` : errCode };
  }

  return { ok: true, result: data.result };
}

module.exports = { invokeMcpHostedTool };
