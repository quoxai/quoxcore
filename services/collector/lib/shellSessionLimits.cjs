'use strict';
/**
 * DEVSUITE-TERMINAL P14, owner decision card 01K7QUU9N73N581FCDT2QNH4P2 (option a): the /terminal shell session caps.
 *   - MAX_SHELL_SESSIONS_PER_PERSON: active plus parked (detached, waiting for a reconnect) sessions one person holds.
 *   - MAX_SHELL_SESSIONS_SERVER: every shell session on this collector, everyone's, active plus parked.
 *   - DETACH_GRACE_PERIOD_MS: a parked session is released (its PTY killed) after this long without a reconnect.
 * At either cap the caller's OWN oldest parked session is ended to make room, never anyone else's. With none to end,
 * the refusal names the limit that was hit. The /cli sandbox cap (quox-webterm, 3 per person per org) is separate.
 */

const MAX_SHELL_SESSIONS_PER_PERSON = 3;
const MAX_SHELL_SESSIONS_SERVER = 20;
const DETACH_GRACE_PERIOD_MS = 10 * 60 * 1000;

function ownerId(session) {
  return (session && session.user && session.user.id) || null;
}

/**
 * May this person open one more shell session?
 * -> { ok: true, evict: sessionId|null }  (evict: the caller's own oldest parked session to end first)
 *  | { ok: false, scope: 'person'|'server', limit, active, parked, mine }
 */
function decideShellAdmission({
  userId, active, detached, perPerson = MAX_SHELL_SESSIONS_PER_PERSON, server = MAX_SHELL_SESSIONS_SERVER,
} = {}) {
  const uid = userId || null;
  let mine = 0;
  for (const s of (active || new Map()).values()) if (ownerId(s) === uid) mine++;
  let oldestParked = null;
  for (const [sid, s] of detached || new Map()) {
    if (ownerId(s) !== uid) continue;
    mine++;
    if (!oldestParked || (s.detachedAt || 0) < oldestParked.detachedAt) oldestParked = { sid, detachedAt: s.detachedAt || 0 };
  }
  const activeN = (active && active.size) || 0;
  const parkedN = (detached && detached.size) || 0;
  const total = activeN + parkedN;

  let scope = null;
  if (mine >= perPerson) scope = 'person';
  else if (total >= server) scope = 'server';
  if (!scope) return { ok: true, evict: null };
  // Ending one of the caller's own parked sessions lowers both counts by one, so it makes room under either cap.
  if (oldestParked) return { ok: true, evict: oldestParked.sid };
  return { ok: false, scope, limit: scope === 'person' ? perPerson : server, active: activeN, parked: parkedN, mine };
}

/** The session_limit error frame for a refusal (the fields src/components/terminal/terminalLimits.js reads). */
function refusalFrame(decision, { graceMs = DETACH_GRACE_PERIOD_MS } = {}) {
  const { scope, limit } = decision;
  const message = scope === 'person'
    ? `Maximum ${limit} shell sessions per person (parked sessions count)`
    : `Maximum ${limit} shell sessions on this server`;
  return {
    type: 'error', error: 'session_limit', message, limit, scope, graceMinutes: graceMs / 60000,
    active: decision.active, parked: decision.parked, mine: decision.mine,
  };
}

module.exports = {
  MAX_SHELL_SESSIONS_PER_PERSON, MAX_SHELL_SESSIONS_SERVER, DETACH_GRACE_PERIOD_MS, decideShellAdmission, refusalFrame,
};
