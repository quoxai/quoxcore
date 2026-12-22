/**
 * quoxboxOperatorGate.js: who may reach the QuoxBox gateway through /api/quoxbox (VULCAN FND_01M9599WFA5QK8E27KMA2335KP).
 *
 * routes/quoxbox-proxy.js forwards to ONE instance-wide gateway (QUOXBOX_GATEWAY_URL): the instance operator's Mac
 * mini. It has no per-org form, and its writes (task/run, approve, deny, mode=actuate) are physical control of that
 * machine, so the plugin entitlement alone is not enough. After the entitlement (kept), the caller must be:
 *   - the operator org, or an instance admin, by the one operator predicate (instanceOperatorRouteGate /
 *     instanceOperatorVerdict, as lib/buildQueueLive.js uses it); AND
 *   - a signed-in person with the admin or owner role. A builder, a member, an agent / agent_ops / attach
 *     credential and a bare service call are refused. (The router itself requires a JWT, so a bare service key
 *     never reached the gateway before either.)
 * Every refusal happens before the gateway is called.
 */

'use strict';

const { isNonHumanPrincipal } = require('../utils/actorType');
const { instanceOperatorRouteGate } = require('./operatorOnlyTools.js');

function requireQuoxboxHumanAdmin(req, res, next) {
  if (!req.user) {
    return res.status(403).json({ success: false, error_code: 'user_required', error: 'QuoxBox is driven by a signed-in admin or owner, not a service call.' });
  }
  if (isNonHumanPrincipal(req)) {
    return res.status(403).json({ success: false, error_code: 'human_admin_required', error: 'QuoxBox is driven by a person, not an agent session.' });
  }
  const role = req.user.dashboardRole;
  if (role !== 'admin' && role !== 'owner') {
    return res.status(403).json({ success: false, error_code: 'admin_required', error: 'QuoxBox is for an admin or owner of the operator organisation.' });
  }
  return next();
}

/** The chain server.js mounts after the entitlement. deps go to the operator predicate (tests inject them). */
function quoxboxOperatorGate(deps = {}) {
  return [
    instanceOperatorRouteGate('QuoxBox (the instance Mac mini)', deps),
    requireQuoxboxHumanAdmin,
  ];
}

module.exports = { quoxboxOperatorGate, requireQuoxboxHumanAdmin };
