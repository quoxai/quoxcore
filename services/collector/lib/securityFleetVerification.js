'use strict';

/**
 * QUOX-SECURITY Phase 0: production checkFleetMembership implementation,
 * injected as verifyTarget()'s dep at the API layer for the quoxagent_install
 * verification method (securityEngagement.js itself stays pure and
 * dependency-injected, see that file's own header).
 *
 * Proof of control for a private/internal target that dns_txt/well_known_file
 * can never reach (assertSafeEgressHost in securityDomainVerification.js
 * correctly blocks any fetch to a private-LAN address, and that guard is not
 * weakened for this): a target that is already a known, governed member of
 * the real QuoxAgent fleet is, by construction, under the owner's control.
 * This performs a local, same-process read of fleet state, it never installs
 * or configures anything on the target host itself.
 */

const agentTools = require('./agentTools.js');

/**
 * VULCAN FND_01M6M9G55AAPS5DNBMVFRT906Z: the fleet is the instance OPERATOR's, so membership is read through the
 * org-scoped door: only the engagement's org, when it is the operator org, can prove control of a fleet host. Another
 * org (or no org) is never a member, so it cannot verify the operator's hosts as its own targets and scan them.
 * @param {string} targetValue - a target's `value` field: hostname or IP.
 * @param {{getFleetStatus?: Function, orgId?: string}} deps
 * @returns {Promise<{member: boolean, hostId?: string, ip?: string, health?: string}>}
 */
async function checkFleetMembership(targetValue, deps = {}) {
  const getStatus = deps.getFleetStatus || (() => operatorFleetStatus(deps.orgId));
  const status = await getStatus();
  // HYPERION-NEXT P13 S3 (TRUST-LAYER second review): a bound org's OWN Bastion inventory is whatever that org's Bastion
  // says, so it is never proof of control; an answer marked as from an org Bastion is never a membership.
  if (status && status.org_bastion) return { member: false };
  const hosts = Array.isArray(status?.hosts) ? status.hosts : [];
  const needle = String(targetValue || '').trim().toLowerCase();
  const match = hosts.find(
    (h) => (h.host && String(h.host).toLowerCase() === needle) || (h.ip && String(h.ip).toLowerCase() === needle)
  );
  if (!match) return { member: false };
  return { member: true, hostId: match.host, ip: match.ip, health: match.health };
}

/**
 * The OPERATOR fleet only (HYPERION-NEXT P13 S3, TRUST-LAYER second review): getFleetStatusForCaller now sends a bound
 * org to its OWN Bastion, and a tenant could bind a Bastion it controls, list any host or IP there and "prove" control
 * of a host it does not own. So membership never goes through that door: the engagement's org must BE the operator org
 * (operatorOrgVerdict, the org only, never the person), then the instance fleet is read; anyone else has no hosts.
 */
async function operatorFleetStatus(orgId) {
  const v = await require('./operatorOnlyTools.js').operatorOrgVerdict({ orgId });
  if (!v || v.verdict !== 'operator') return { hosts: [] };
  return agentTools.getFleetStatusLocal({});
}

module.exports = { checkFleetMembership };
