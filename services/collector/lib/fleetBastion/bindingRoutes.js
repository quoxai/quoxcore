'use strict';

/**
 * Per-org Bastion binding REST (HYPERION-NEXT P13 S1, quoxbastion#50). STORE ONLY: nothing routes fleet traffic to the
 * bound Bastion yet (S3 does, after S2's resolver + `quox fleet bastion test`).
 *
 *   GET    /api/v1/fleet/bastion/binding                     the caller org's binding, or bound:false   any org member
 *   PUT    /api/v1/fleet/bastion/binding { credential_id }   bind a vault credential of type bastion    human org admin
 *   DELETE /api/v1/fleet/bastion/binding                     clear it                                   human org admin
 *
 * VULCAN review of the P13 plan (conditions):
 *   1. The org comes ONLY from req.user. A body org_id is ignored, a service key (no user) is refused, there is no
 *      instance fallback. The credential is read through the org-verified resolver (auth resolve-by-id with the
 *      caller's org), so another org's credential answers "not found".
 *   2. The instance operator org is REFUSED a binding (it uses this instance's own Bastion), decided by
 *      operatorOnlyTools.operatorOrgVerdict (the org only; an instance admin of another org is not the operator).
 *      Anything but a clear not_operator fails closed.
 *   3. set checks TLS first (lib/fleetBastion/tlsCheck.js): a public chain for the host name, or the pinned fingerprint;
 *      neither = refused. The URL passes the org egress policy too.
 *   4. The token never leaves the vault through here: the resolver's answer is cut down to base_url + tls_fingerprint
 *      at once; no response, error or log line carries any credential field beyond those two.
 *   5. set/clear need a human org admin (requireHumanAdmin: never an agent, a service key or an agent-operated
 *      session) and never a per-turn tools/execute token; both are AEE-witnessed (who, org, base_url host,
 *      fingerprint). Chat never files them (quoxCli/policy.js NEVER_PATH_REASONS).
 */

const { BindingError, parseBastionBaseUrl, validPinOrEmpty } = require('./tlsCheck.js');

const CRED_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATOR_REFUSAL = 'the operator org uses this instance\'s own Bastion; a separate binding is not allowed';
const TURN_TOKEN_AUDIENCE = 'quox:tools-execute';

function callerOrg(req) {
  return (req.user && (req.user.org_id || req.user.orgId)) || null;
}

function isTurnToken(user) {
  if (!user) return false;
  if (user.turn_id) return true;
  const aud = Array.isArray(user.aud) ? user.aud : [user.aud];
  return aud.includes(TURN_TOKEN_AUDIENCE);
}

function colonHex(hex64) {
  return hex64.toUpperCase().match(/.{2}/g).join(':');
}

function hostOfOrigin(origin) {
  try { return new URL(origin).hostname.replace(/^\[|\]$/g, ''); } catch { return null; }
}

/** The org-verified credential read (auth resolve-by-id). Returns { provider, fields } or null when not found. */
function defaultResolveCredential(credentialId, orgId) {
  const { scopedServiceKey } = require('../internalServiceHeaders.js');
  const authUrl = process.env.AUTH_SERVICE_URL || 'http://auth:3101';
  const key = scopedServiceKey('credential');
  if (!key) return Promise.reject(new Error('the credential service key is not configured'));
  return fetch(`${authUrl}/api/setup/internal/resolve-by-id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-service-key': key },
    body: JSON.stringify({ credential_id: credentialId, org_id: orgId }),
    signal: AbortSignal.timeout(5000),
  }).then(async (res) => {
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`auth resolve-by-id answered ${res.status}`);
    const data = await res.json();
    return { provider: data && data.provider, fields: (data && data.fields) || {} };
  });
}

function registerFleetBastionBindingRoutes(app, {
  auth = () => (_q, _s, n) => n(),
  requireHumanAdmin = (req, res, message) => require('../../utils/httpAuth.js').requireHumanAdmin(req, res, message),
  operatorVerdict = (ctx) => require('../operatorOnlyTools.js').operatorOrgVerdict(ctx),
  resolveCredential = defaultResolveCredential,
  verifyTls = (input) => require('./tlsCheck.js').verifyBastionTls(input),
  getStore = () => require('./bindingStore.js'),
  emit = null,
  getNow = () => Date.now(),
} = {}) {
  const actorOf = (req) => String((req.user && (req.user.id || req.user.sub)) || 'unknown');

  function needUserOrg(req, res) {
    const org = req.user ? callerOrg(req) : null;
    if (!req.user) { res.status(403).json({ success: false, error_code: 'user_required', error: 'The org Bastion binding is read and changed by a signed-in person of the org only' }); return null; }
    if (!org) { res.status(400).json({ success: false, error_code: 'org_required', error: 'The calling organisation could not be established' }); return null; }
    return org;
  }

  function needHumanAdmin(req, res, what) {
    if (isTurnToken(req.user)) {
      res.status(403).json({ success: false, error_code: 'human_admin_required', error: `Only a human org admin can ${what}, from their own terminal` });
      return false;
    }
    return requireHumanAdmin(req, res, `Only a human org admin can ${what}`);
  }

  function witness(intent, orgId, payload, actor) {
    if (!emit) return;
    try { emit(intent, orgId, payload, actor); } catch { /* evidence never blocks */ }
  }

  app.get('/api/v1/fleet/bastion/binding', auth(), (req, res) => {
    const org = needUserOrg(req, res); if (!org) return;
    try {
      const binding = getStore().getBinding(org);
      res.json({ success: true, bound: !!binding, binding: binding || null });
    } catch {
      res.status(500).json({ success: false, error_code: 'store_unavailable', error: 'The Bastion binding could not be read' });
    }
  });

  app.put('/api/v1/fleet/bastion/binding', auth(), async (req, res) => {
    if (!needHumanAdmin(req, res, 'bind a Bastion to this org')) return;
    const org = needUserOrg(req, res); if (!org) return;
    const credentialId = req.body && req.body.credential_id;
    if (typeof credentialId !== 'string' || !CRED_ID_RE.test(credentialId)) {
      return res.status(400).json({ success: false, error_code: 'invalid_credential_id', error: 'Give the id of a vault credential of type bastion (quox vault list)' });
    }

    let v;
    try { v = await operatorVerdict({ orgId: org, userId: req.user.id ? String(req.user.id) : null }); } catch { v = { verdict: 'unconfirmed' }; }
    const verdict = v && v.verdict;
    if (verdict === 'operator') return res.status(409).json({ success: false, error_code: 'operator_org_uses_instance_bastion', error: OPERATOR_REFUSAL });
    if (verdict === 'unconfigured') {
      return res.status(409).json({ success: false, error_code: 'fleet_operator_org_not_configured', error: 'The fleet operator org is not configured on this Quox instance, so a binding cannot be checked against it. Ask an instance admin to set instance_config fleet.operator_org_id.' });
    }
    if (verdict !== 'not_operator') {
      return res.status(503).json({ success: false, error_code: 'operator_check_unconfirmed', error: 'Could not confirm whether this org is the instance operator, so nothing was bound' });
    }

    let baseUrl; let pin;
    try {
      let cred;
      try { cred = await resolveCredential(credentialId, org); } catch {
        // Never the error text: it is auth's, and nothing from a credential read is echoed.
        console.warn('[FleetBastion] credential read failed for org binding (auth did not answer)');
        return res.status(503).json({ success: false, error_code: 'vault_unavailable', error: 'The vault could not be read, so nothing was bound' });
      }
      if (!cred) return res.status(404).json({ success: false, error_code: 'credential_not_found', error: 'No vault credential with that id in this org' });
      if (cred.provider !== 'bastion') return res.status(400).json({ success: false, error_code: 'not_a_bastion_credential', error: 'That vault credential is not of type bastion' });
      // Cut the answer down at once: only the two non-secret fields go any further.
      const fields = cred.fields || {};
      const rawUrl = fields.base_url;
      const rawPin = fields.tls_fingerprint;
      cred = null;
      baseUrl = parseBastionBaseUrl(rawUrl);
      pin = validPinOrEmpty(rawPin);
      if (pin === null) throw new BindingError('invalid_tls_fingerprint', 'The credential\'s TLS fingerprint must be SHA-256 in colon hex (32 pairs, AA:BB:...)');
    } catch (e) {
      if (e instanceof BindingError) return res.status(e.status).json({ success: false, error_code: e.code, error: e.message });
      return res.status(500).json({ success: false, error_code: 'bind_failed', error: 'The binding could not be checked' });
    }
    const tlsFingerprint = pin ? colonHex(pin) : null;

    let checked;
    try {
      checked = await verifyTls({ baseUrl, tlsFingerprint, orgId: org });
    } catch (e) {
      const known = e && ['tls_refused', 'egress_refused', 'connect_failed', 'timeout', 'invalid_tls_fingerprint', 'unsupported_scheme', 'invalid_base_url', 'credentials_in_url'].includes(e.code);
      if (known) return res.status(e.status && e.status >= 400 ? e.status : 400).json({ success: false, error_code: e.code, error: String(e.message || e.code) });
      return res.status(502).json({ success: false, error_code: 'tls_check_failed', error: 'The Bastion TLS check could not complete, so nothing was bound' });
    }

    try {
      const binding = getStore().setBinding(org, { credential_id: credentialId, base_url: baseUrl, tls_fingerprint: tlsFingerprint, bound_by: actorOf(req), bound_at: new Date(getNow()).toISOString() });
      witness('quox.fleet.bastion.bound', org, {
        credential_id: credentialId,
        base_url_host: hostOfOrigin(baseUrl),
        tls_fingerprint: tlsFingerprint,
        verified_by: (checked && checked.verified_by) || null,
      }, actorOf(req));
      res.json({ success: true, bound: true, binding, verified_by: (checked && checked.verified_by) || null });
    } catch {
      res.status(500).json({ success: false, error_code: 'store_unavailable', error: 'The Bastion binding could not be saved' });
    }
  });

  app.delete('/api/v1/fleet/bastion/binding', auth(), (req, res) => {
    if (!needHumanAdmin(req, res, 'clear this org\'s Bastion binding')) return;
    const org = needUserOrg(req, res); if (!org) return;
    try {
      const removed = getStore().clearBinding(org);
      if (removed) {
        witness('quox.fleet.bastion.cleared', org, {
          credential_id: removed.credential_id,
          base_url_host: hostOfOrigin(removed.base_url),
          tls_fingerprint: removed.tls_fingerprint || null,
        }, actorOf(req));
      }
      res.json({ success: true, cleared: !!removed });
    } catch {
      res.status(500).json({ success: false, error_code: 'store_unavailable', error: 'The Bastion binding could not be cleared' });
    }
  });
}

module.exports = { registerFleetBastionBindingRoutes, OPERATOR_REFUSAL, isTurnToken, defaultResolveCredential };
