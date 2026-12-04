'use strict';
/**
 * DEVSUITE-TERMINAL P14: DELETE /terminal/shell/sessions/:id, end ONE shell session the caller owns.
 *
 * Who owns what is decided by lib/shellObserverAuth.cjs listShellSessionsFor (a person, in an org, sees their own
 * sessions there; non-person and service callers see none), narrowed to the caller's OWN rows: an org owner/admin may
 * see others' sessions in the list, but this ends only their own. Not visible or not theirs answers 404, the same as an
 * unknown id, so the route is no existence oracle.
 *
 * Ending: the PTY is killed, the session leaves the active/parked map, its recording is finished and the normal
 * quox.shell.close audit is emitted (endedBy 'owner'). An active session is marked endedByOwner before its socket is
 * closed, so the socket's close handler does not park the dying PTY again.
 */
const { listShellSessionsFor } = require('./shellObserverAuth.cjs');
const { isNonHumanPayload } = require('./quoxCliSession.cjs');

const NOT_FOUND = 'Shell session not found';

/**
 * @param {{ user?: object, service?: boolean }} req
 * @param {string} sessionId
 * @param {{ active: Map, detached: Map, audit: Function, finishRecording: Function, closeObservers?: Function,
 *   now?: Function }} deps
 * @returns {{ status: number, error?: string, sessionId?: string, was?: string }}
 */
function endOwnShellSession(req, sessionId, { active, detached, audit, finishRecording, closeObservers, now = Date.now } = {}) {
  const user = req && req.user;
  if (req && req.service === true) return { status: 403, error: 'Shell sessions are ended by people, not services' };
  if (!user || !user.id) return { status: 401, error: 'Authentication required' };
  if (isNonHumanPayload(user) || user.holder_user_id) return { status: 403, error: 'Shell sessions are ended by people, not agents' };
  if (typeof sessionId !== 'string' || !sessionId) return { status: 404, error: NOT_FOUND };

  const row = listShellSessionsFor(req, { active, detached, now: now() })
    .find((r) => r.sessionId === sessionId && r.user === user.id);
  if (!row) return { status: 404, error: NOT_FOUND };

  const was = row.status === 'detached' ? 'detached' : 'active';
  const map = was === 'detached' ? detached : active;
  const session = map.get(sessionId);
  if (!session) return { status: 404, error: NOT_FOUND };

  session.endedByOwner = true;
  map.delete(sessionId);
  if (closeObservers) { try { closeObservers(session, 1000, 'Session ended by its owner'); } catch { /* gone */ } }
  try { session.shell && session.shell.kill(); } catch { /* already dead */ }
  if (session.ws) { try { session.ws.close(1000, 'Session ended by its owner'); } catch { /* gone */ } }
  let recording = null;
  try { recording = finishRecording ? finishRecording(session) : null; } catch { recording = null; }

  const orgId = (session.user && (session.user.orgId || session.user.org_id)) || null;
  audit({
    type: 'event',
    from: `human.${user.id}`,
    to: 'audit.system',
    intent: 'quox.shell.close',
    corr: `SHELL_${sessionId}`,
    org_id: orgId,
    payload: {
      sessionId, mode: session.mode, hostId: session.hostId, hostIp: (session.hostInfo && session.hostInfo.ip) || null,
      org_id: orgId, durationMs: now() - (session.startedAt || now()), endedBy: 'owner', was, recording,
    },
  });
  return { status: 200, sessionId, was };
}

module.exports = { endOwnShellSession };
