'use strict';

/**
 * QUOXIDENTITY AS-10(e): live org-role reads for run requests decided by an org OWNER. The collector cannot read
 * org_memberships (auth DB), so both reads go to auth's internal routes with the service key. A token carries a role
 * for up to an hour, so a person demoted or removed since it was minted must not decide: these are read live, at open
 * and again at claim. Any failure THROWS; callers turn that into 503 (fail closed, never decide unverified).
 */
function authBase() {
  return process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'quox-auth'}:${process.env.AUTH_PORT || '3101'}`;
}

/**
 * -> { role, active, membershipActive, userActive, actorType } | null (not a member of this org).
 * `active` is person-only (unchanged). QUOXIDENTITY AS-20: membershipActive, userActive and actorType ('human' |
 * 'agent' | 'other') let a caller judge an agent author; an auth that predates them reads as false/false/null.
 */
async function memberRole(orgId, userId, { fetchImpl = fetch } = {}) {
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders.js');
  const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}?with=status`, {
    headers: buildInternalServiceHeaders({ 'x-actor-type': 'service', 'x-actor-id': 'run-request-owner' }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`auth member lookup ${res.status}`);
  const body = await res.json();
  if (!body || body.user_id !== userId || body.org_id !== orgId) throw new Error('auth member lookup returned another member');
  const actorType = ['human', 'agent', 'other'].includes(body.actor_type) ? body.actor_type : null;
  return { role: body.role, active: body.active === true, membershipActive: body.membership_active === true, userActive: body.user_active === true, actorType };
}

/** -> the number of active human owners of the org (0 = nobody can decide). */
async function activeOwnerCount(orgId, { fetchImpl = fetch } = {}) {
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders.js');
  const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/owners/count`, {
    headers: buildInternalServiceHeaders({ 'x-actor-type': 'service', 'x-actor-id': 'run-request-owner' }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return 0;
  if (!res.ok) throw new Error(`auth owner count ${res.status}`);
  const body = await res.json();
  if (!body || body.org_id !== orgId || !Number.isInteger(body.active_owners)) throw new Error('auth owner count returned another org');
  return body.active_owners;
}

/**
 * QINTEL-R1: the number of active human owners AND admins of the org (the people who can decide a proposal). Read
 * live from auth's org_memberships; agents, service identities and non-admin members never count. An unknown org (or
 * an auth that predates the route) is 404 -> 0, which keeps the old refusal. Any other failure THROWS (fail closed).
 */
async function activeDeciderCount(orgId, { fetchImpl = fetch } = {}) {
  const { buildInternalServiceHeaders } = require('./internalServiceHeaders.js');
  const res = await fetchImpl(`${authBase()}/api/internal/orgs/${encodeURIComponent(orgId)}/deciders/count`, {
    headers: buildInternalServiceHeaders({ 'x-actor-type': 'service', 'x-actor-id': 'proposals-solo-owner' }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return 0;
  if (!res.ok) throw new Error(`auth decider count ${res.status}`);
  const body = await res.json();
  if (!body || body.org_id !== orgId || !Number.isInteger(body.active_deciders)) throw new Error('auth decider count returned another org');
  return body.active_deciders;
}

module.exports = { memberRole, activeOwnerCount, activeDeciderCount };
