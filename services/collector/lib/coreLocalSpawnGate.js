'use strict';
/**
 * SECURITY containment (2026-10-26, reversible): core-local loops run inside the collector container. The collector's
 * spawn route is the last line of defence behind the tasks-service refusals. Allowlist: auth instance_config
 * 'qloop.core_local_orgs' (edited with `quox loop core-local add|remove`). Fail closed: unreadable -> 503.
 */
const REFUSAL = 'Loops for this workspace need a dev server; in-server loops are limited while a security review is open. Ask your admin.';
const UNAVAILABLE = 'The in-server loop allowlist could not be checked just now, so the loop was not started. Nothing ran. Try again shortly; if it keeps happening, ask your admin to check the auth service.';

async function checkCoreLocalSpawn(orgId, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  let orgs = null;
  try {
    const url = `${process.env.AUTH_SERVICE_URL || 'http://auth:3101'}/api/internal/instance/core-local-orgs`;
    const r = await doFetch(url, { headers: { 'x-service-key': process.env.INTERNAL_SERVICE_KEY || '' }, signal: AbortSignal.timeout(5000) });
    if (r.ok) { const b = await r.json(); if (Array.isArray(b.orgs)) orgs = b.orgs; }
  } catch { orgs = null; }
  if (!orgs) return { ok: false, status: 503, body: { error: UNAVAILABLE, code: 'core_local_unavailable' } };
  if (orgs.includes(orgId)) return { ok: true };
  return { ok: false, status: 403, body: { error: REFUSAL, code: 'core_local_refused', hint: `Ask your admin to run: quox loop core-local add ${orgId}` } };
}

module.exports = { checkCoreLocalSpawn, REFUSAL, UNAVAILABLE };
