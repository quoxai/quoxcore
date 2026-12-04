'use strict';
/**
 * QUOXON-IDENTITY: per-turn scoped credential for the Claude CLI "CLI-TOOLS"
 * dispatch path (QUOX_TOOL_MODE=cli).
 *
 * Before: the model-driven `quox tool exec` subprocess carried the collector's
 * service key (QUOX_SERVICE_KEY + QUOX_FORCE_SERVICE_KEY=1) and NO user token.
 * Two defects: tools reading ctx.token (org_directory ...) failed "No
 * authenticated user session", and /api/v1/tools/execute trusted body
 * org_id/user_id for service-key callers, so a model-driven Bash could name
 * another org or user.
 *
 * Now: the turn gets a short-lived JWT for the CALLER (sub = user, org_id,
 * conversation_id, agent_id, turn_id), audience 'quox:tools-execute', expiry =
 * turn timeout + margin. The audience is enforced by wsAuth.verifyToken: any
 * audience-bearing token is REJECTED unless the route opts in, and only
 * /api/v1/tools/execute does. The service key is stripped from the env.
 * The token is never logged.
 */
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const TURN_TOKEN_AUDIENCE = 'quox:tools-execute';
const TURN_TOKEN_MARGIN_SEC = 60;
const TURN_TOKEN_MAX_TTL_SEC = 3600;

function mintTurnToken({ userId, orgId, conversationId, agentId, turnIntent, turnMode, ttlMs, turnId, turnDeadlineAt, secret = process.env.JWT_SECRET, noShell, systemActor, toolsGated, orgRole, delegatedHop } = {}) {
  if (!secret) throw new Error('turn token: JWT_SECRET not configured');
  // RunActor slice 2 (quox#1274): a workflow/scheduled turn has no user. It may run as a named
  // SYSTEM actor (never a human), only with the agent and the org. A real user always wins.
  let system = null;
  if (!userId && systemActor !== undefined && systemActor !== null) {
    const { isValidSystemActor, SYSTEM_PREFIX } = require('./systemActor.js');
    if (!isValidSystemActor(systemActor)) throw new Error('turn token: malformed system actor');
    if (!agentId || !orgId) throw new Error('turn token: a system actor needs agentId and orgId');
    system = `${SYSTEM_PREFIX}${systemActor}`;
  }
  if (!system && (!userId || !orgId)) throw new Error('turn token: userId and orgId are required');
  const ttlSec = Math.min(
    TURN_TOKEN_MAX_TTL_SEC,
    Math.max(30, Math.ceil((Number(ttlMs) || 0) / 1000) + TURN_TOKEN_MARGIN_SEC),
  );
  const claims = {
    sub: system || String(userId),
    ...(system ? { actor_type: 'system' } : {}),
    org_id: String(orgId),
    type: 'access',
    aud: TURN_TOKEN_AUDIENCE,
    scope: 'tools.execute',
    // QUOXON-ASK J2: the caller may pin turn_id so the collector can hold the caller's
    // bearer for this turn (lib/turnBearerStore.js) without it ever reaching the env.
    turn_id: turnId ? String(turnId) : crypto.randomBytes(8).toString('hex'),
  };
  if (conversationId) claims.conversation_id = String(conversationId);
  if (agentId) claims.agent_id = String(agentId);
  // QUOXON-ENGINE class 3 (quox#842): 'read' or 'act', from the user's own message, so
  // /api/v1/tools/execute applies the same read-turn rule as the API offer.
  if (turnIntent === 'read' || turnIntent === 'act') claims.turn_intent = turnIntent;
  // 2026-10-16: a security read with no shell ask; /api/v1/tools/execute drops ssh_exec on it (no shell sweep)
  if (noShell === true) claims.no_shell = true;
  // 2026-10-19: the turn registered the tools its prompt lists (lib/turnToolGate.js); tools/execute runs only those
  if (toolsGated === true) claims.tools_gated = true;
  // Q-ORCH GW-P0 (VULCAN follow-up 2): a verified delegate_to_agent hop's turn. tools/execute fails a marked token CLOSED when
  // its invocation binding is gone (never bound, evicted, expired), instead of running it as a root turn.
  if (delegatedHop === true) claims.delegated_hop = true;
  // VULCAN MCP-02 (owner decision 2a): the human caller's org role, so tools/execute caps a viewer's or runner's
  // CLI-backend turn to read tools (lib/roleToolCap.js). Only for a real user; a system actor has no org role.
  if (!system && typeof orgRole === 'string' && orgRole.trim()) claims.org_role = orgRole.trim().toLowerCase();
  if (turnMode === 'plan') claims.turn_mode = 'plan'; // PLAN MODE: /api/v1/tools/execute refuses state-changing calls
  // quox#1090: the END of the turn (from the caller's turn budget), signed, so a delegation hop may wait
  // past this short token's own expiry. It never lengthens the token: exp stays ttl + margin.
  { const at = Number(turnDeadlineAt); const now = Date.now(); if (Number.isFinite(at) && at > now) claims.turn_deadline_at = Math.min(Math.floor(at), now + 900000); }
  return jwt.sign(claims, secret, { algorithm: 'HS256', expiresIn: ttlSec });
}

/**
 * Build the subprocess env for a CLI-tools turn. Strips every service
 * credential inherited from the collector's own env, then (if a caller
 * identity exists) adds QUOX_AUTH_TOKEN. With no identity or no secret the
 * env carries NO credential at all (tools fail closed; never the service key).
 */
function applyTurnCredential(baseEnv, ident, { mint = mintTurnToken, log = console } = {}) {
  const env = { ...baseEnv };
  delete env.QUOX_SERVICE_KEY;
  delete env.QUOX_FORCE_SERVICE_KEY;
  delete env.QUOX_AUTH_TOKEN;
  delete env.QUOX_TOKEN;
  try {
    env.QUOX_AUTH_TOKEN = mint(ident);
  } catch (e) {
    log.warn(`[CLI-TOOLS] no turn credential minted (${e.message}); tools will fail closed`);
  }
  return env;
}

// QUOXON-IDENTITY: the model-driven subprocess gets an ALLOWLISTED slice of the
// collector env, never `...process.env` (JWT_SECRET / INTERNAL_SERVICE_KEY /
// provider API keys must not be readable from the model's Bash).
const CLI_TOOLS_ENV_ALLOW = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ', 'TMPDIR',
  'NODE_EXTRA_CA_CERTS', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'CLAUDE_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'QUOX_SUPERVISOR_TURN',
]);
function pickCliToolsEnv(parentEnv) {
  const out = {};
  for (const [k, v] of Object.entries(parentEnv || {})) {
    if (CLI_TOOLS_ENV_ALLOW.has(k) || k.startsWith('LC_')) out[k] = v;
  }
  return out;
}

module.exports = { mintTurnToken, applyTurnCredential, pickCliToolsEnv, TURN_TOKEN_AUDIENCE };
