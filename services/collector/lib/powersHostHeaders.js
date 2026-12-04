'use strict';

/**
 * FND_01M6V4BM290E1G6AG25QP2B93E: headers for collector -> powers-host calls.
 *
 * powers-host gates every /internal/* route on X-Service-Key
 * (INTERNAL_SERVICE_KEY) and binds /internal/mcp-hosted/:tool_id/{invoke,tools}
 * to the X-Quox-Org that owns the tool. If the key is unset here the header is
 * omitted and powers-host refuses (503), so this never fails open.
 *
 * @param {object} [opts]
 * @param {string} [opts.orgId] calling org; sent as X-Quox-Org when present
 * @param {boolean} [opts.json] add Content-Type: application/json
 * @returns {Record<string,string>}
 */
function powersHostHeaders({ orgId, json = false } = {}) {
  const headers = {};
  if (json) headers['Content-Type'] = 'application/json';
  const key = process.env.INTERNAL_SERVICE_KEY;
  if (typeof key === 'string' && key.length > 0) headers['X-Service-Key'] = key;
  if (typeof orgId === 'string' && orgId.length > 0) headers['X-Quox-Org'] = orgId;
  return headers;
}

module.exports = { powersHostHeaders };
