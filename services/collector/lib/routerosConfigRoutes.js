'use strict';
/**
 * VULCAN FND_01M84P0TYH9PZZH51GWA7DC92D: the write gate for this org's RouterOS
 * connection.
 *
 *   PUT    /api/v1/mikrotik/config   replace host/port/user/password
 *   DELETE /api/v1/mikrotik/config   remove it
 *
 * Both had requireServiceOrUserAuth and NO role gate, so any org member
 * (viewer included) could point the org's router at a host and credentials of
 * their choosing, or delete it. server.js now calls this gate as the first
 * statement of both handlers. It is the same gate the per-org TLS pin routes
 * use (requireHumanAdmin: a human org owner/admin; service keys and agent
 * tokens refused) and it writes the 403 itself.
 *
 * No step-up PIN: the pin routes need one because they change which
 * certificate the org TRUSTS. This config cannot weaken trust: the pin and
 * the egress guard still apply to whatever host is saved, and a new password
 * must pass a live test connect before it is stored.
 */

const ROUTER_CONFIG_ADMIN_MESSAGE = "Only an org admin can change this org's router";

function createRouterosConfigWriteGate({ requireHumanAdmin }) {
  if (typeof requireHumanAdmin !== 'function') throw new TypeError('requireHumanAdmin is required');
  return function routerosConfigWriteGate(req, res) {
    return requireHumanAdmin(req, res, ROUTER_CONFIG_ADMIN_MESSAGE);
  };
}

module.exports = { createRouterosConfigWriteGate, ROUTER_CONFIG_ADMIN_MESSAGE };
