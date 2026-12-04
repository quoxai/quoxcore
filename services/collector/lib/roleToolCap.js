'use strict';

/**
 * roleToolCap.js — VULCAN MCP-02 (FND_01M6V4Q2DQ239804SNQMJKEY6X, quox#1610), owner decision 2a (2026-11-09):
 * "a member's org role caps what any agent does for them: viewer and runner get only READ tools of whatever agent
 * they drive; builder, admin, owner unchanged".
 *
 * executeTool asks this on every dispatch, before any side effect. ctx.orgRole is the HUMAN caller's org role,
 * threaded from: a user JWT (req.user.dashboardRole), the CLI-backend per-turn token and qmcp_ tokens
 * (req.user.org_role), and dashboard chat (the verified login JWT's role). Callers with no human org role (agents,
 * service-key calls, system actors) carry none and are unchanged.
 *
 * A read is the plan-mode read allowlist (lib/planMode.js isPlanBlocked): one list, fail closed. A tool not on it,
 * or a write action of a listed multi-action tool, counts as a write for a capped role (connector tools included).
 */

const CAPPED_ROLES = new Set(['viewer', 'runner']);

function normaliseRole(role) {
  if (typeof role !== 'string') return null;
  const r = role.trim().toLowerCase();
  return r || null;
}

function isCappedRole(role) {
  return CAPPED_ROLES.has(normaliseRole(role));
}

/** The human org role of an authenticated request, lower-cased; null for a service-key caller or no role. */
function callerOrgRole(req) {
  const u = req && req.user;
  if (!u) return null;
  return normaliseRole(u.org_role) || normaliseRole(u.dashboardRole);
}

/** null = allowed; otherwise the result to return INSTEAD of running the tool. */
function roleToolRefusal(toolName, input, ctx) {
  const role = normaliseRole(ctx && ctx.orgRole);
  if (!CAPPED_ROLES.has(role)) return null;
  if (!require('./planMode.js').isPlanBlocked(toolName, input || {})) return null;
  return {
    success: false,
    error: `Your role in this organisation (${role}) can use read tools only, so ${toolName} was not run. Ask an admin to raise your role or to do this for you.`,
    error_code: 'role_read_only',
    role,
  };
}

module.exports = { CAPPED_ROLES, isCappedRole, callerOrgRole, roleToolRefusal };
