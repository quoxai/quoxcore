'use strict';
/**
 * VULCAN FND_01M7RVSJESDV5W4CN74N238ND6 (HIGH, 2026-11-19): three holes around the shell sessions.
 *   1. GET /terminal/shell/sessions listed every active and detached shell (sessionId, user id, host, mode) of every
 *      org to any signed-in caller.
 *   2. /terminal/shell/observe accepted any valid login plus a sessionId: no invite from the session's owner.
 *   3. Its org check passed when either side had no org, so it failed OPEN.
 *
 * The decisions are made here, and server.js calls them, so the tests exercise the real code:
 *   - listShellSessionsFor: a person sees their own sessions in their own org; an org owner/admin sees every session
 *     of THEIR org. No org, or a non-person caller (agent, agent-operated session, attach lease, plugin, service key),
 *     sees nothing: shells are opened only by people (shellWsGate refuses non-human payloads), so an agent never owns
 *     one.
 *   - Observe tokens: the session OWNER's POST /observe mints a random token, held in memory with a short TTL, bound
 *     to the session, the owner and the owner's org, and optionally to a named observer user. The current UI shares a
 *     link with "someone in my org" rather than naming a person, so an unnamed token is SINGLE-CLAIM: the first person
 *     who connects with it binds it to themselves, and anyone else presenting it afterwards is refused. Within the TTL
 *     that same person may reconnect; after it no new connection is accepted (an open socket is not cut).
 *   - authorizeObserver: fails CLOSED. Missing org on either side, a different org, or a missing, unknown, expired,
 *     wrong-session, wrong-owner or someone-else's token is a refusal.
 */
const crypto = require('crypto');
const { isNonHumanPayload } = require('./quoxCliSession.cjs');

const OBSERVE_TOKEN_TTL_MS = 10 * 60 * 1000;
const ADMIN_ROLES = new Set(['owner', 'admin']);
const MAX_TOKENS = 1000;

function orgOf(user) {
  return (user && (user.orgId || user.org_id)) || null;
}
function roleOf(user) {
  return (user && (user.dashboardRole || user.role)) || null;
}
function isPerson(user) {
  return Boolean(user && user.id) && !isNonHumanPayload(user) && !user.holder_user_id;
}

/**
 * The shell sessions the caller may see. req: { user, service }.
 * @returns {Array<object>} rows in the shape the route always returned
 */
function listShellSessionsFor(req, { active, detached, now = Date.now(), graceMs = 0 } = {}) {
  if (!req || req.service === true) return [];
  const user = req.user;
  if (!isPerson(user)) return [];
  const orgId = orgOf(user);
  if (!orgId) return [];
  const seeAll = ADMIN_ROLES.has(roleOf(user));
  const visible = (session) => {
    const owner = session && session.user;
    if (!owner || !owner.id || orgOf(owner) !== orgId) return false;
    return seeAll || owner.id === user.id;
  };
  const rows = [];
  for (const [sessionId, session] of active || []) {
    if (!visible(session)) continue;
    rows.push({
      sessionId,
      mode: session.mode,
      hostId: session.hostId,
      user: session.user.id,
      startedAt: session.startedAt,
      durationMs: now - session.startedAt,
      status: 'active',
    });
  }
  for (const [sessionId, session] of detached || []) {
    if (!visible(session)) continue;
    rows.push({
      sessionId,
      mode: session.mode,
      hostId: session.hostId,
      user: session.user.id,
      startedAt: session.startedAt,
      durationMs: now - session.startedAt,
      status: 'detached',
      detachedAt: session.detachedAt,
      gracePeriodRemainingMs: Math.max(0, graceMs - (now - session.detachedAt)),
    });
  }
  return rows;
}

/** Only the session's own owner, a person, in the session's org, may mint an observe token. */
function canMintObserveToken(session, caller) {
  const owner = session && session.user;
  if (!owner || !owner.id) return { ok: false, status: 403, error: 'This session has no owner who can share it' };
  if (!isPerson(caller)) return { ok: false, status: 403, error: 'Only the session owner can create observer links' };
  if (caller.id !== owner.id) return { ok: false, status: 403, error: 'Only session owner can create observer links' };
  const orgId = orgOf(owner);
  if (!orgId || orgOf(caller) !== orgId) return { ok: false, status: 403, error: 'Observer links need the session and its owner in one organization' };
  return { ok: true, orgId };
}

function createObserveTokenStore({ now = () => Date.now(), ttlMs = OBSERVE_TOKEN_TTL_MS } = {}) {
  const tokens = new Map();

  function sweep() {
    const t = now();
    for (const [k, v] of tokens) if (v.expiresAt <= t) tokens.delete(k);
  }

  function mint({ sessionId, ownerId, orgId, observerUserId = null }) {
    if (!sessionId || !ownerId || !orgId) throw new Error('sessionId, ownerId and orgId are required');
    sweep();
    if (tokens.size >= MAX_TOKENS) {
      const oldest = tokens.keys().next().value;
      tokens.delete(oldest);
    }
    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = now() + ttlMs;
    tokens.set(token, { sessionId, ownerId, orgId, observerUserId: observerUserId || null, claimedBy: null, expiresAt });
    return { token, expiresAt };
  }

  function get(token) {
    if (typeof token !== 'string' || !token) return null;
    const entry = tokens.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= now()) { tokens.delete(token); return null; }
    return entry;
  }

  function revokeSession(sessionId) {
    for (const [k, v] of tokens) if (v.sessionId === sessionId) tokens.delete(k);
  }

  return { mint, get, revokeSession, sweep, size: () => tokens.size };
}

/**
 * May this observer watch this session with this token? Fails closed.
 * -> { ok: true } | { ok: false, code, error, message }
 */
function authorizeObserver({ sessionId, session, observer, token, store }) {
  const owner = session && session.user;
  const sessionOrgId = orgOf(owner);
  const observerOrgId = orgOf(observer);
  if (!observer || !observer.id || !isPerson(observer)) {
    return { ok: false, code: 4001, error: 'authentication_failed', message: 'A signed-in person is required to observe' };
  }
  if (!sessionOrgId || !observerOrgId || sessionOrgId !== observerOrgId) {
    return { ok: false, code: 4009, error: 'org_mismatch', message: 'Observer not in same organization' };
  }
  const refuse = { ok: false, code: 4010, error: 'observe_token_invalid', message: "An observer link from the session's owner is required" };
  const entry = store && store.get(token);
  if (!entry) return refuse;
  if (entry.sessionId !== sessionId || entry.ownerId !== owner.id || entry.orgId !== sessionOrgId) return refuse;
  if (entry.observerUserId && entry.observerUserId !== observer.id) return refuse;
  if (entry.claimedBy && entry.claimedBy !== observer.id) return refuse;
  entry.claimedBy = observer.id;
  return { ok: true };
}

module.exports = {
  listShellSessionsFor,
  canMintObserveToken,
  createObserveTokenStore,
  authorizeObserver,
  OBSERVE_TOKEN_TTL_MS,
};
