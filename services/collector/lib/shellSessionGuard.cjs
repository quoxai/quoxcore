'use strict';
/**
 * FND_01M7RVSJESDV5W4CN74N238ND6 interim hotfix (VULCAN, 2026-11-19).
 * GET /terminal/shell/sessions listed every org's shell sessions to any signed-in caller, and the observer socket let
 * anyone with a token and a sessionId watch a live shell (with a fail-open org check). Until observing is rebuilt on
 * an owner-minted, short-lived token: the list returns only the caller's own sessions, and observing is refused.
 * The full fix replaced the pause: observing now needs that token (lib/shellObserverAuth.cjs authorizeObserver).
 */
const { listShellSessionsFor } = require('./shellObserverAuth.cjs');

// The full fix (lib/shellObserverAuth.cjs listShellSessionsFor): the caller's own sessions in the caller's org, or, for
// an org owner/admin, every session of THEIR org. No user id, no org, or a non-person caller sees nothing.
function ownShellSessions(active, detached, caller) {
  return listShellSessionsFor({ user: caller }, { active, detached, now: Date.now() });
}

module.exports = { ownShellSessions };
