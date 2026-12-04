'use strict';

/**
 * VULCAN FND_01M79513D7033Q2S1MJPFR7RRT: which org a fleet heartbeat may speak for.
 *
 * A heartbeat names its own org in the body. That claim is believed ONLY when the heartbeat
 * authenticated with the scoped agent key or the internal service key (classifyHeartbeatAuth
 * 'scoped' | 'internal'), the same rule QUOXMIND #1110 already applies to signals. An
 * unauthenticated heartbeat (the belt is open by default: HEARTBEAT_REQUIRE_AGENT_KEY unset) or
 * one with an unknown key speaks for no org: the dev-server registry files it under 'default'
 * and its skill-pack install card goes to the fleet operator's org, never to the org it named.
 *
 * Known residual (SDK-TEAM, owner A/B pending): AGENT_SERVICE_KEY is one key for the whole
 * fleet, so a host holding it can still name any org. Per-host enrol tokens bound to an org fix
 * that; this closes the unauthenticated path.
 */

// 'host' = a per-host, org-bound enrol credential (SDK-TEAM session/sdk-agent-enrol): its org is the credential's,
// rewritten onto the heartbeat before this runs. Nothing returns 'host' until that lands.
const TRUSTED_AUTH = new Set(['scoped', 'internal', 'host']);

/** The org a heartbeat may claim, or null. */
function trustedHeartbeatOrg(heartbeat, authClass) {
  if (!TRUSTED_AUTH.has(authClass)) return null;
  const org = heartbeat && heartbeat.org_id;
  return typeof org === 'string' && org ? org : null;
}

/** A shallow copy of the heartbeat whose org_id is the trusted org, or absent. */
function heartbeatWithTrustedOrg(heartbeat, authClass) {
  if (!heartbeat || typeof heartbeat !== 'object') return heartbeat;
  const org = trustedHeartbeatOrg(heartbeat, authClass);
  const { org_id: _claimed, ...rest } = heartbeat;
  return org ? { ...rest, org_id: org } : rest;
}

/**
 * The heartbeat the skill-pack trigger routes by: the org the dev-server ROW is bound to (an admin's
 * `dev enable`, or an earlier trusted heartbeat) wins; otherwise the trusted heartbeat org; otherwise none
 * (the trigger then falls back to the operator org).
 */
function devHeartbeatForTrigger(trustedHb, devResult) {
  const rowOrg = devResult && devResult.record && devResult.record.org_id;
  if (typeof rowOrg === 'string' && rowOrg && rowOrg !== 'default') return { ...trustedHb, org_id: rowOrg };
  return trustedHb;
}

module.exports = { trustedHeartbeatOrg, heartbeatWithTrustedOrg, devHeartbeatForTrigger };
