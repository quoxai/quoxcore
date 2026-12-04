/**
 * AS-0 (VULCAN review round 2, QuoxSecurity ENG_01M76QMVH836ZD0WKNCAM0BVBX).
 *
 * Ownership of dev-sessions tmux sessions, and the two rules built on it.
 *
 * Why: holder_session / holder_kind / host_id on a slot come from the checkout
 * BODY, so a slot record is caller-written. Pinning a resident's send-keys to
 * "a slot held on this session" let a resident check out a slot naming ANOTHER
 * live session on its host and then type into it. The proof of ownership is
 * now the server-side record of who CREATED the session (new-session route,
 * identity derived from the verified token), never anything the caller writes.
 *
 * Rules:
 *  - residentSessionAccess (send-keys): a resident may type only into a
 *    session IT created on ITS host, and only while no slot held by any other
 *    identity names that session on that host.
 *  - checkResidentCheckout (slot checkout): a resident may only name, as
 *    holder_session on its own host, a tmux session it created. The headless
 *    supervisor's 'resident' kind (holder_session = its own identity string,
 *    no tmux session) is untouched.
 */

/** resident:<resident_host> for a resident token (agent_id + resident_host), else null. */
function residentIdentityFor(req) {
  const u = req && req.user;
  if (!u || !u.agent_id || !u.resident_host || req.service === true) return null;
  return `resident:${u.resident_host}`;
}

function createDevSessionOwnersStore({ getDb }) {
  const db = () => {
    const d = getDb();
    if (!d) throw new Error('devSessionOwners: storage unavailable');
    return d;
  };
  /** First record wins: a session id is owned once and never re-owned. */
  function recordOwner({ orgId, hostId, sessionId, name, ownerIdentity }) {
    if (!orgId || !hostId || !sessionId || !ownerIdentity) {
      throw new Error('devSessionOwners.recordOwner: orgId, hostId, sessionId and ownerIdentity are required');
    }
    db().prepare(`INSERT OR IGNORE INTO dev_session_owners (org_id, host_id, session_id, session_name, owner_identity)
      VALUES (?, ?, ?, ?, ?)`).run(String(orgId), String(hostId), String(sessionId), name ? String(name) : null, String(ownerIdentity));
  }
  function getOwner({ orgId, hostId, sessionId }) {
    if (!orgId || !hostId || !sessionId) return null;
    const row = db().prepare(`SELECT org_id, host_id, session_id, session_name, owner_identity, created_at
      FROM dev_session_owners WHERE org_id = ? AND host_id = ? AND session_id = ?`).get(String(orgId), String(hostId), String(sessionId));
    return row || null;
  }
  return { recordOwner, getOwner };
}

/**
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
function residentSessionAccess({ owner, slots, hostId, sessionId, residentIdentity }) {
  if (!residentIdentity || residentIdentity !== `resident:${hostId}`) {
    return { ok: false, reason: 'not the resident of this host' };
  }
  if (!owner || owner.host_id !== hostId || owner.session_id !== sessionId || owner.owner_identity !== residentIdentity) {
    return { ok: false, reason: 'a resident may only type into a session it created on its own host' };
  }
  // A slot may name the session by id OR by its tmux name (the checkout gate
  // accepts either), so both count as a hold on it (VULCAN round 2).
  const names = new Set([sessionId, owner.session_name].filter(Boolean));
  const holders = (Array.isArray(slots) ? slots : []).filter((s) => s && s.state === 'held'
    && s.host_id === hostId && names.has(s.holder_session));
  if (holders.some((s) => s.holder_identity !== residentIdentity)) {
    return { ok: false, reason: 'another identity holds a slot on this session' };
  }
  return { ok: true };
}

/**
 * Checkout guard. Returns null (allowed) or {status, error, message}.
 * Only a resident caller is checked; every other caller is untouched.
 */
function checkResidentCheckout(req, { holderKind, hostId, holderSession, owner, isSessionsHost = true }) {
  const me = residentIdentityFor(req);
  if (!me) return null;
  // Only a registered dev.sessions host has tmux sessions to steal (and the
  // existing gate already makes interactive checkouts there name a live one).
  // Elsewhere a resident checkout is an ordinary slot hold (a Claude session's
  // display name) and stays untouched.
  if (!isSessionsHost) return null;
  // The headless supervisor holds with kind 'resident' and its own identity
  // string as holder_session: no tmux session is named, nothing to own.
  if (holderKind === 'resident' && holderSession === me) return null;
  const residentHost = req.user.resident_host;
  if (hostId && hostId !== residentHost) {
    return { status: 403, error: 'resident_wrong_host', message: `a resident may only hold sessions on its own host (${residentHost})` };
  }
  if (!owner || owner.owner_identity !== me || owner.host_id !== residentHost || owner.session_id !== holderSession) {
    return { status: 403, error: 'resident_session_not_owned', message: `a resident may only check out a session it created on ${residentHost}` };
  }
  return null;
}

/**
 * AS-0 (VULCAN round 2, name aliasing): quoxagent drives tmux by NAME, and an
 * older agent never drops a dead id, so a stale id can resolve to a newer
 * session that reused its name. Before a by-id send, prove from the agent's
 * own list-sessions output that the id names exactly ONE tracked session,
 * that the name is live on the tmux server (when tmux truth is reported), and
 * that it is the name recorded when the session was created.
 * @returns {{ok: true, name: string} | {ok: false, code: string, message: string}}
 */
function checkListedSession(listOutput, sessionId, recordedName) {
  const out = listOutput || {};
  if (out.tmux_error) {
    return { ok: false, code: 'session_unverified', message: `the host could not report its tmux sessions (${String(out.tmux_error).slice(0, 120)})` };
  }
  const tracked = Array.isArray(out.sessions) ? out.sessions : [];
  const entry = tracked.find((s) => s && s.session_id === sessionId);
  if (!entry) return { ok: false, code: 'session_gone', message: `session ${sessionId} is not live on the host` };
  const name = entry.name;
  if (tracked.filter((s) => s && s.name === name).length !== 1) {
    return { ok: false, code: 'session_name_ambiguous', message: `more than one session id maps to tmux name ${name}; refusing so keys cannot reach the wrong session` };
  }
  if (Array.isArray(out.tmux) && !out.tmux.some((t) => t && t.name === name)) {
    return { ok: false, code: 'session_gone', message: `tmux session ${name} is no longer live` };
  }
  if (recordedName && recordedName !== name) {
    return { ok: false, code: 'session_name_changed', message: `session ${sessionId} was created as ${recordedName} but now maps to ${name}` };
  }
  return { ok: true, name };
}

/**
 * VULCAN round 2b: the send-keys target verifier the server uses. Agents older
 * than SLOTS-TMUX step D omit tmux truth, and then a dead id would pass the
 * listing check, so no tmux truth = session_unverified (fail closed, 503).
 * checkListedSession keeps its narrower, listing-only contract.
 */
function verifyListedTarget(listOutput, sessionId, recordedName) {
  const out = listOutput || {};
  if (!out.tmux_error && !Array.isArray(out.tmux)) {
    return { ok: false, code: 'session_unverified', message: 'the host agent does not report tmux liveness (update quoxagent); refusing to send to an unproven session' };
  }
  return checkListedSession(out, sessionId, recordedName);
}

/**
 * Every guard the slot CHECKOUT route runs before checkoutSlot(), in one place
 * so a route test can pin that it is called (VULCAN round 2):
 *  1. the live-session gate (devSlotsResidentGate), FAIL CLOSED (503) when it
 *     could not verify or threw, 409 for a session that is not live;
 *  2. a resident may only name, on its own dev.sessions host, a tmux session
 *     it created (checkResidentCheckout), 503 when ownership cannot be read.
 * deps: { getServer, listSessions, getOwner, checkResidentSessionGate }
 * Returns null (proceed) or {status, body}.
 */
async function checkoutGuards({ req, orgId, body, deps }) {
  const { checkoutGateRefusal, isDevSessionsHost } = require('./devSlotsResidentGate.js');
  const { holder_session: holderSession, holder_kind: holderKind, host_id: hostId } = body || {};
  let gate = null;
  let thrown = null;
  try {
    gate = await deps.checkResidentSessionGate(
      { getServer: deps.getServer, listSessions: deps.listSessions },
      { orgId, hostId, holderKind, holderSession }
    );
  } catch (err) {
    thrown = err;
  }
  const gateRefusal = checkoutGateRefusal(gate, thrown);
  if (gateRefusal) {
    return { status: gateRefusal.status, body: { ...gateRefusal.body, detail: { ...(gateRefusal.body.detail || {}), host_id: hostId, holder_session: holderSession } } };
  }
  try {
    const isSessionsHost = isDevSessionsHost(deps.getServer, hostId);
    const owner = isSessionsHost && holderSession ? deps.getOwner({ orgId, hostId, sessionId: holderSession }) : null;
    const refusal = checkResidentCheckout(req, { holderKind, hostId, holderSession, owner, isSessionsHost });
    return refusal ? { status: refusal.status, body: { error: refusal.error, message: refusal.message } } : null;
  } catch (err) {
    return residentIdentityFor(req)
      ? { status: 503, body: { error: 'session_owner_unverified', message: `could not check who owns ${holderSession}: ${err.message}` } }
      : null;
  }
}

module.exports = {
  createDevSessionOwnersStore, residentSessionAccess, checkResidentCheckout, residentIdentityFor,
  checkListedSession, verifyListedTarget, checkoutGuards,
};
