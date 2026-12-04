'use strict';

/**
 * `quox fleet bastion test` (HYPERION-NEXT P13 S2, quoxbastion#50).
 *
 *   POST /api/v1/fleet/bastion/test    test the caller org's own Bastion    any signed-in member of the org
 *
 * Running the test is a READ (it changes nothing on the Bastion), so any signed-in person or agent of the org may run
 * it; set/clear stay human org admin (bindingRoutes.js). A service key with no user is refused. The org comes from
 * req.user ONLY (resolver.js); a body is never read.
 *
 * What it does, through the S2 resolver + pinned client (client.js): GET /api/v1/health (QuoxBastion's liveness route,
 * no auth on that side), then GET /api/v1/hosts (the authenticated "read" scope host list; its count is the host
 * count, and a bad token shows up here as "Bastion answered 401"). The result is recorded on the binding as last_test
 * and returned:
 *   ok:    { ok: true,  at, host_count, verified_by }
 *   fails: { ok: false, at, error_code, error }  error in plain words: "TLS pin mismatch: ...", "egress refused: ...",
 *          "Bastion answered 401", "unreachable: ...", "timeout: ...". A failure NEVER carries a host_count, so it can
 *          never read as an empty fleet.
 * Not bound = 404 not_bound; the operator org = 409 (it uses the instance Bastion); neither calls anything.
 * AEE-witnessed as quox.fleet.bastion.tested (actor, org, base_url host, ok, host count or error code). The token is
 * in no response, log line or event: only the client's Authorization header ever sees it.
 */

const { resolveOrgBastionVerdict, ResolverError, orgFromCtx } = require('./resolver.js');
const { bastionGet } = require('./client.js');

const NOTE = 'Quox does not check what the token is allowed to do on your Bastion; mint a read-only token if your Bastion supports one.';

function hostOfOrigin(origin) {
  try { return new URL(origin).hostname.replace(/^\[|\]$/g, ''); } catch { return null; }
}

function hostCountOf(body) {
  if (!body || typeof body !== 'object') return null;
  if (Number.isInteger(body.count) && body.count >= 0) return body.count;
  if (Array.isArray(body.hosts)) return body.hosts.length;
  return null;
}

function registerFleetBastionTestRoute(app, {
  auth = () => (_q, _s, n) => n(),
  getStore = () => require('./bindingStore.js'),
  resolverDeps = {},
  call = bastionGet,
  emit = null,
  getNow = () => Date.now(),
} = {}) {
  function witness(orgId, payload, actor) {
    if (!emit) return;
    try { emit('quox.fleet.bastion.tested', orgId, payload, actor); } catch { /* evidence never blocks */ }
  }

  function record(orgId, binding, test, actor) {
    const detail = test.ok
      ? `${test.host_count} host${test.host_count === 1 ? '' : 's'}`
      : test.error;
    try {
      getStore().recordTest(orgId, { credential_id: binding.credential_id, base_url: binding.base_url, ok: test.ok, at: test.at, detail });
    } catch { /* the answer still goes back; the record is best effort */ }
    witness(orgId, {
      credential_id: binding.credential_id,
      base_url_host: hostOfOrigin(binding.base_url),
      ok: test.ok,
      ...(test.ok ? { host_count: test.host_count, verified_by: test.verified_by || null } : { error_code: test.error_code }),
    }, actor);
  }

  app.post('/api/v1/fleet/bastion/test', auth(), async (req, res) => {
    if (!req.user) {
      return res.status(403).json({ success: false, error_code: 'user_required', error: 'The org Bastion test is run by a signed-in person of the org only' });
    }
    let who;
    try { who = orgFromCtx({ user: req.user }); } catch (e) {
      return res.status((e && e.status) || 400).json({ success: false, error_code: (e && e.code) || 'org_required', error: 'The calling organisation could not be established' });
    }
    const orgId = who.orgId;
    const actor = who.userId || 'unknown';
    const at = new Date(getNow()).toISOString();

    let v;
    try {
      v = await resolveOrgBastionVerdict({ user: req.user }, resolverDeps);
    } catch (e) {
      if (e instanceof ResolverError && e.aboutBinding) {
        let binding = null;
        try { binding = getStore().getBinding(orgId); } catch { binding = null; }
        const test = { ok: false, at, error_code: e.code, error: e.message };
        if (binding) record(orgId, binding, test, actor);
        return res.json({ success: true, base_url: binding ? binding.base_url : null, test, note: NOTE });
      }
      const known = e instanceof ResolverError;
      return res.status(known ? e.status : 500).json({ success: false, error_code: known ? e.code : 'test_failed', error: known ? e.message : 'The Bastion test could not start' });
    }
    if (v.kind === 'operator') {
      return res.status(409).json({ success: false, error_code: 'operator_org_uses_instance_bastion', error: 'This org is the instance operator: it uses this instance\'s own Bastion, so there is no org binding to test' });
    }
    if (v.kind !== 'bound') {
      return res.status(404).json({ success: false, error_code: 'not_bound', error: 'No Bastion is bound to this org. Bind one with quox fleet bastion set --credential <id>' });
    }

    const { conn, binding } = v;
    let test;
    try {
      const health = await call(conn, '/api/v1/health', { orgId });
      const hs = health && health.body && health.body.status;
      if (hs !== undefined && hs !== 'healthy') {
        const said = String(hs).replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 40) || 'not healthy';
        test = { ok: false, at, error_code: 'bastion_unhealthy', error: `Bastion reports itself ${said}` };
      } else {
        const hosts = await call(conn, '/api/v1/hosts', { orgId });
        const count = hostCountOf(hosts && hosts.body);
        test = count === null
          ? { ok: false, at, error_code: 'bad_response', error: 'bad response: the Bastion host list has no count' }
          : { ok: true, at, host_count: count, verified_by: (hosts && hosts.verified_by) || (health && health.verified_by) || null };
      }
    } catch (e) {
      const ours = e && e.name === 'BastionCallError' && typeof e.code === 'string' && typeof e.message === 'string';
      test = ours
        ? { ok: false, at, error_code: e.code, error: e.message }
        : { ok: false, at, error_code: 'test_failed', error: 'the test could not complete' };
    }
    record(orgId, binding, test, actor);
    res.json({ success: true, base_url: binding.base_url, test, note: NOTE });
  });
}

module.exports = { registerFleetBastionTestRoute, TEST_NOTE: NOTE };
