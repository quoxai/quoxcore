'use strict';
/**
 * VULCAN FND_01M7GNG91R46QPTGYCDPSS0CT4 (HIGH, 2026-11-15): /ws sent every signed-in user of every org the whole
 * fleet agents map on connect and every fleet heartbeat after (host id, address, system, resources, capabilities),
 * bypassing the instance fleet boundary the HTTP fleet doors enforce (operatorOnlyTools.js instanceFleetRouteGate).
 * Proven live with a scratch-org builder (20 agents on connect, 10 heartbeats in 10 s).
 *
 * The same predicate decides /ws: the instance operator's org or an instance admin gets the fleet stream; anyone
 * else gets an honest empty fleet and is never subscribed to heartbeats. A check that cannot be confirmed, or a
 * socket with no org, is refused the stream (fail closed).
 * -> true (may receive the fleet stream) | false
 */
async function mayReceiveFleetStream(user, { operatorVerdict } = {}) {
  const orgId = user && (user.orgId || user.org_id);
  if (!orgId) return false;
  try {
    const v = await operatorVerdict({ orgId, userId: user.id || null });
    return Boolean(v && v.verdict === 'operator');
  } catch {
    return false;
  }
}

module.exports = { mayReceiveFleetStream };
