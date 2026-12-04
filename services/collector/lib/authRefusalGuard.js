'use strict';
/**
 * Auth-refusal short-circuit (QUOXON coverage loop cycle 1, 2026-10-27).
 *
 * When a tool comes back with an AUTH refusal ("Not authenticated on profile ...", "service key has no
 * organisation", a 401), the model used to retry the same or similar tools 2 to 4 times (33 to 61 s per
 * failed turn). After the first auth refusal in a turn, every further tool call in that turn returns the
 * same refusal without running, and the refusal carries a one-line note telling the model to stop and tell
 * the user how to fix it, naming the profile the CALLER is actually using (never the profile inside the
 * collector's own shim, which is the wrong one to log in to).
 *
 * State is per turn, in memory, with a TTL so a turn that never closes cannot leak.
 */
const TTL_MS = 5 * 60 * 1000;
const MAX_TURNS = 2000;
const AUTH_CODES = new Set(['session_expired', 'not_authenticated', 'unauthenticated', 'auth_required', 'identity_required', 'no_user_session', 'no_organisation', 'no_organization']);
const AUTH_MESSAGE = /not authenticated on profile|service key has no organi[sz]ation|profile has no stored session|service key carries no user|session (?:has )?expired|please log ?in again/i;
// Tools that never touch a user session: still allowed after an auth refusal.
const AUTH_FREE_TOOLS = new Set(['time_now', 'more_tools']);

const refused = new Map(); // turnKey -> { at, refusal, tool }
const profiles = new Map(); // turnKey -> { at, profile }

function prune(now) {
  for (const m of [refused, profiles]) {
    for (const [k, v] of m) if (now - v.at > TTL_MS) m.delete(k);
    while (m.size > MAX_TURNS) m.delete(m.keys().next().value);
  }
}

function turnKeyOf(ctx) {
  if (!ctx) return null;
  const k = ctx.turnId || ctx.turn_id || ctx.conversationId || ctx.session_id;
  return k ? String(k) : null;
}

/** Is this tool result an auth refusal? Structured code/status first, then a conservative message match. */
function isAuthRefusal(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.success === true) return false;
  for (const f of ['code', 'error_code', 'errorCode', 'reason']) {
    if (typeof result[f] === 'string' && AUTH_CODES.has(result[f].toLowerCase())) return true;
  }
  if (result.error && typeof result.error === 'object' && typeof result.error.code === 'string' && AUTH_CODES.has(result.error.code.toLowerCase())) return true;
  for (const f of ['status', 'httpStatus', 'statusCode', 'exit_status']) if (result[f] === 401) return true;
  if (result.success !== false && !result.error) return false;
  const text = [result.error, result.message, result.stderr, result.output]
    .map((v) => (typeof v === 'string' ? v : (v && typeof v.message === 'string' ? v.message : ''))).join(' ');
  return AUTH_MESSAGE.test(text);
}

function setTurnProfile(turnId, profile) {
  if (!turnId || typeof profile !== 'string') return;
  const p = profile.trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(p)) return;
  profiles.set(String(turnId), { at: Date.now(), profile: p });
}

/** The one-line instruction for the model. Names the caller's profile only when it is known. */
function buildAuthStopNote(turnKey) {
  const p = turnKey && profiles.get(turnKey);
  const cmd = p ? `\`quox -p ${p.profile} login\`` : '`quox login` (with the same -p profile they are using)';
  return `STOP: a tool was refused because the user is not signed in. Do not call any more tools this turn. Tell the user to run ${cmd} and then ask again.`;
}

/** Record a refusal if this result is one. Returns the annotated result (or the original). */
function noteResult(ctx, toolName, result) {
  const key = turnKeyOf(ctx);
  if (!key || !isAuthRefusal(result)) return result;
  const now = Date.now();
  prune(now);
  const annotated = { ...result, auth_refused: true, next_step: buildAuthStopNote(key) };
  if (!refused.has(key)) refused.set(key, { at: now, refusal: annotated, tool: toolName });
  return annotated;
}

/** A short-circuit result when this turn already hit an auth refusal; otherwise null. */
function shortCircuit(ctx, toolName) {
  const key = turnKeyOf(ctx);
  if (!key || AUTH_FREE_TOOLS.has(toolName)) return null;
  const hit = refused.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > TTL_MS) { refused.delete(key); return null; }
  return { ...hit.refusal, short_circuited: true, skipped_tool: toolName, next_step: buildAuthStopNote(key) };
}

function endTurn(turnId) { if (turnId) { refused.delete(String(turnId)); profiles.delete(String(turnId)); } }
function _reset() { refused.clear(); profiles.clear(); }

module.exports = { isAuthRefusal, setTurnProfile, buildAuthStopNote, noteResult, shortCircuit, endTurn, _reset, turnKeyOf };
