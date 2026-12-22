/**
 * sessionLeaseGate.js: who may use the /session-leases routes (VULCAN FND_01M954NREV7F7K9M8SH9J9S2SK).
 *
 * The session leases are the instance operator's dev-box terminal identities (T1..T8): a lease row carries
 * session_id = <host>-<pid>-<epoch>, and an expired lease diverts that terminal's Telegram messages to the HITL
 * inbox. They have no per-org form, so the routes are the instance operator's only, by the one operator predicate
 * (instanceOperatorRouteGate / instanceOperatorVerdict, as lib/buildQueueLive.js uses it):
 *   - a user (JWT) of the operator org, or an instance admin: allowed (the `quox tg leases` CLI);
 *   - a bare X-Service-Key call with no X-Org-Id: allowed. That is the real lease caller, the session-start hook
 *     (~/.claude/hooks/session-start-lease.sh), which acquires, heartbeats and lists with the instance service key;
 *   - a service call carrying X-Org-Id acts for that org and is judged like a user of it;
 *   - anyone else: 403 before the store is read or changed (503 when the operator cannot be confirmed).
 */

'use strict';

const { instanceOperatorRouteGate } = require('../operatorOnlyTools.js');

/** deps go to the operator predicate (tests inject resolveOperatorOrg / isInstanceAdmin). */
function sessionLeaseOperatorGate(deps = {}) {
  return instanceOperatorRouteGate('Session leases', deps);
}

module.exports = { sessionLeaseOperatorGate };
