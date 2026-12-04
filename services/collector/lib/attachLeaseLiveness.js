'use strict';

/**
 * QUOXIDENTITY AS-20 live defect (VULCAN-approved): is the caller's attach lease ACTIVE right now? Lease state lives on
 * the auth service (agent_attach_leases), so a released, expired or taken-over lease still has a valid attach JWT until
 * it runs out; the status write of an attached session must not ride on that. Asks auth's service-key route
 * GET /api/internal/agent-attach/leases/:leaseId?org_id= (routes/internal-attach-leases.js).
 *
 * The lease id and agent id come from the verified credential (req.user.attach_lease_id / agent_id), never the body.
 * FAILS CLOSED: true only for a 200 naming the same lease, org and agent with active === true; a 404, any other status,
 * a network failure or a timeout is false (the write is refused, nothing is claimed about the lease).
 */

const AUTH_URL_DEFAULT = `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}`;
const TIMEOUT_MS = 2000;

async function attachLeaseActive({ orgId, user, fetchFn, authServiceUrl = AUTH_URL_DEFAULT, timeoutMs = TIMEOUT_MS } = {}) {
  const leaseId = user && typeof user === 'object' && typeof user.attach_lease_id === 'string' ? user.attach_lease_id : '';
  const agentId = user && typeof user.agent_id === 'string' ? user.agent_id.toLowerCase() : '';
  if (!orgId || !leaseId || !agentId) return false;
  const doFetch = fetchFn || globalThis.fetch;
  try {
    const resp = await doFetch(`${authServiceUrl}/api/internal/agent-attach/leases/${encodeURIComponent(leaseId)}?org_id=${encodeURIComponent(orgId)}`, {
      headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '', 'X-Org-Id': orgId },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp || !resp.ok || resp.status !== 200) return false;
    const d = await resp.json();
    return !!d && d.active === true && d.id === leaseId && d.org_id === orgId
      && typeof d.agent_id === 'string' && d.agent_id.toLowerCase() === agentId;
  } catch (err) {
    console.warn('[LiveSessions] attach lease check failed (refusing the write):', err && err.message);
    return false;
  }
}

/**
 * AS-25 (2026-11-27, "a session can always set its own status, never another's"): the session the caller's attach lease
 * was attached in and the person holding it (agent_attach_leases.session_label + holder_user_id, recorded on the auth
 * service at attach), so the status write is bound to THAT session's register row and THAT person. Same route with
 * include=session_label, same identity checks as attachLeaseActive. FAILS CLOSED: { session_label, holder_user_id }
 * only for a 200 naming the same lease, org and agent, active === true, and a label shaped like a session name
 * (holder_user_id null when auth gives none); null for everything else (no lease, inactive, 404, error, timeout).
 */
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
async function attachLeaseSession({ orgId, user, fetchFn, authServiceUrl = AUTH_URL_DEFAULT, timeoutMs = TIMEOUT_MS } = {}) {
  const leaseId = user && typeof user === 'object' && typeof user.attach_lease_id === 'string' ? user.attach_lease_id : '';
  const agentId = user && typeof user.agent_id === 'string' ? user.agent_id.toLowerCase() : '';
  if (!orgId || !leaseId || !agentId) return null;
  const doFetch = fetchFn || globalThis.fetch;
  try {
    const resp = await doFetch(`${authServiceUrl}/api/internal/agent-attach/leases/${encodeURIComponent(leaseId)}?org_id=${encodeURIComponent(orgId)}&include=session_label`, {
      headers: { 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '', 'X-Org-Id': orgId },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp || !resp.ok || resp.status !== 200) return null;
    const d = await resp.json();
    const same = !!d && d.active === true && d.id === leaseId && d.org_id === orgId
      && typeof d.agent_id === 'string' && d.agent_id.toLowerCase() === agentId;
    if (!same || typeof d.session_label !== 'string' || !LABEL_RE.test(d.session_label)) return null;
    const holder = typeof d.holder_user_id === 'string' && d.holder_user_id ? d.holder_user_id : null;
    return { session_label: d.session_label, holder_user_id: holder };
  } catch (err) {
    console.warn('[LiveSessions] attach lease session check failed (no session binding):', err && err.message);
    return null;
  }
}

module.exports = { attachLeaseActive, attachLeaseSession };
