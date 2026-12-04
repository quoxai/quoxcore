'use strict';
/**
 * SDK-TEAM 2026-11-15 (quox#1770): the collector holds the caller's access token for a whole chat turn
 * (turnBearerStore.registerTurnBearer) and has no refresh token, so a turn that outlived the JWT failed its late
 * quox_cli calls ("Your session has expired"). A turn starts only when the token outlives the turn budget plus the
 * bearer-hold margin; otherwise the stream route refuses with 401 invalid_token before any SSE frame, which the CLI
 * client and the dashboard answer by refreshing the user's own token and sending again. Never an acting-user proxy.
 * Expiry only, not verification: the auth gates verify; an undecodable token or one without exp is not this check's call.
 */
const DEFAULT_TURN_MS = 285000;   // CLI_TOOLS_TURN_TIMEOUT_MS in claudeCliDispatcher.js
const HOLD_MARGIN_MS = 60000;     // registerTurnBearer holds ttl + 60 s

const TURN_TOKEN_REFUSAL = Object.freeze({
  status: 401,
  body: Object.freeze({
    error: 'invalid_token',
    code: 'token_expires_during_turn',
    message: 'Your sign-in expires before this reply could finish. Refresh your sign-in and send again.',
  }),
});

function claimsOf(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
}

/**
 * -> null when the token lives long enough (or is not a JWT with exp), else { remaining_ms, needed_ms }.
 * VULCAN 2026-11-15: callers pass the CLAMPED turn budget (the turn that really runs), and `needed` is capped at the
 * token's own full lifetime (exp - iat) less 5 s, so a freshly issued token always passes: a refresh can always win.
 */
function turnTokenShortfall(token, { now = Date.now(), turnBudgetMs } = {}) {
  if (!token) return null;
  const c = claimsOf(token);
  if (!c || typeof c.exp !== 'number') return null;
  const exp = c.exp * 1000;
  const turn = Number(turnBudgetMs) > DEFAULT_TURN_MS ? Number(turnBudgetMs) : DEFAULT_TURN_MS;
  let needed = turn + HOLD_MARGIN_MS;
  if (typeof c.iat === 'number' && c.exp > c.iat) needed = Math.min(needed, (c.exp - c.iat) * 1000 - 5000);
  const remaining = exp - now;
  return remaining >= needed ? null : { remaining_ms: remaining, needed_ms: needed };
}

/** The bearer a chat request carries: the access_token cookie first (browser), else Authorization: Bearer. */
function requestToken(req) {
  const cookie = String((req.headers && req.headers.cookie) || '');
  const m = /(?:^|;\s*)access_token=([^;]+)/.exec(cookie);
  if (m) return decodeURIComponent(m[1]);
  const a = String((req.headers && req.headers.authorization) || '');
  return a.startsWith('Bearer ') ? a.slice(7).trim() : '';
}

/** Express gate for POST /chat and /chat/claude: the same check and the same 401 as /chat/stream, before the turn starts. */
function turnTokenGate(req, res, next) {
  const budget = require('./turnBudget.js').clampTurnBudgetMs(req.body && req.body.turn_budget_ms);
  const short = turnTokenShortfall(requestToken(req), { turnBudgetMs: budget });
  if (!short) return next();
  console.log(`[TurnToken] refused: token has ${Math.round(short.remaining_ms / 1000)}s left, turn needs ${Math.round(short.needed_ms / 1000)}s`);
  return res.status(TURN_TOKEN_REFUSAL.status).json(TURN_TOKEN_REFUSAL.body);
}

module.exports = { turnTokenShortfall, turnTokenGate, requestToken, TURN_TOKEN_REFUSAL, DEFAULT_TURN_MS, HOLD_MARGIN_MS };
