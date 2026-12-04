'use strict';

/**
 * `quox fleet bastion approval-key` (HYPERION-NEXT P13 S4, quoxbastion#50).
 *
 *   GET /api/v1/fleet/bastion/approval-key    the caller org's approval-grant PUBLIC key    human org admin
 *
 * An org admin needs their own org's approval-grant signing key (AGSK) public key to switch on the bound Bastion's
 * approval gate (QuoxBastion approval.trusted_public_keys takes base64 Ed25519 public keys). VULCAN conditions:
 *   1. Human org admin only: the same check binding set/clear use (requireHumanAdmin, and never a per-turn
 *      tools/execute token); agents, agent-operated sessions and service keys are refused.
 *   2. The org comes from req.user ONLY. There is no org in the path, and a body or query org_id is never read.
 *      A user with no org is refused 403 no_org.
 *   3. The collector reads auth's internal route (GET /api/internal/approval-grants/public-key) with its OWN service
 *      key, for the caller's org. That route is unchanged. The answer is cut down at once to the public key (base64
 *      of the raw 32 bytes, converted here from auth's hex), its fingerprint (sha256 of the raw key, colon hex) and the
 *      key id. Nothing else auth returns goes any further.
 *   4. A read, AEE-witnessed as quox.fleet.bastion.approval_key_read (who, org, key id, fingerprint). One state change:
 *      auth's getApprovalGrantPublicKey mints the org's approval-grant signing key if it has none yet, so the FIRST read
 *      for such an org creates that key (it would be minted on the first grant anyway; TRUST-LAYER 2026-11-28).
 *   5. An auth failure, or a key that is not 32 bytes of hex, is an honest error: never an empty key.
 * Chat never runs it (quoxCli/policy.js NEVER_PATH_REASONS); the route refuses turn tokens anyway.
 */

const crypto = require('crypto');
const { isTurnToken } = require('./bindingRoutes.js');

const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

function rawKey(hex) {
  if (typeof hex !== 'string' || !HEX_KEY_RE.test(hex)) throw new Error('not a 32-byte Ed25519 public key in hex');
  return Buffer.from(hex, 'hex');
}

/** auth's lowercase hex Ed25519 public key -> base64 of the raw 32 bytes (what QuoxBastion's config takes). */
function hexToBase64Key(hex) {
  return rawKey(hex).toString('base64');
}

/** sha256 of the raw 32-byte key, upper-case colon hex (the same shape as the TLS fingerprints). */
function keyFingerprint(hex) {
  return crypto.createHash('sha256').update(rawKey(hex)).digest('hex').toUpperCase().match(/.{2}/g).join(':');
}

/** The internal auth read, with the collector's own service key. Rejects on a non-2xx (its body is never a key). */
function defaultFetchPublicKey(orgId) {
  const { buildInternalServiceHeaders } = require('../internalServiceHeaders.js');
  const headers = buildInternalServiceHeaders();
  if (!headers['X-Service-Key']) {
    return Promise.reject(Object.assign(new Error('the internal service key is not configured'), { code: 'service_key_missing' }));
  }
  const authUrl = process.env.AUTH_SERVICE_URL || `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}`;
  return fetch(`${authUrl}/api/internal/approval-grants/public-key?org_id=${encodeURIComponent(orgId)}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(5000),
  }).then(async (res) => {
    if (!res.ok) throw Object.assign(new Error(`auth answered ${res.status}`), { status: res.status });
    return res.json();
  });
}

function registerFleetBastionApprovalKeyRoute(app, {
  auth = () => (_q, _s, n) => n(),
  requireHumanAdmin = (req, res, message) => require('../../utils/httpAuth.js').requireHumanAdmin(req, res, message),
  fetchPublicKey = defaultFetchPublicKey,
  emit = null,
} = {}) {
  const WHAT = 'read this org\'s approval-grant public key';

  app.get('/api/v1/fleet/bastion/approval-key', auth(), async (req, res) => {
    if (!req.user) {
      return res.status(403).json({ success: false, error_code: 'user_required', error: `Only a signed-in human org admin can ${WHAT}` });
    }
    if (isTurnToken(req.user)) {
      return res.status(403).json({ success: false, error_code: 'human_admin_required', error: `Only a human org admin can ${WHAT}, from their own terminal` });
    }
    if (!requireHumanAdmin(req, res, `Only a human org admin can ${WHAT}`)) return;
    // The org is the signed-in user's, and nothing else: req.query and req.body are never read here.
    const orgId = req.user.org_id || req.user.orgId || null;
    if (!orgId) return res.status(403).json({ success: false, error_code: 'no_org', error: 'The calling organisation could not be established' });
    const actor = String(req.user.id || req.user.sub || 'unknown');

    let got;
    try {
      got = await fetchPublicKey(String(orgId));
    } catch (e) {
      const why = e && e.status ? `auth answered ${e.status}` : e && e.code === 'service_key_missing' ? 'the internal service key is not configured' : 'auth did not answer';
      console.warn(`[FleetBastion] approval key read failed for an org (${why})`);
      return res.status(502).json({ success: false, error_code: 'approval_key_unavailable', error: `The approval key could not be read from auth (${why})` });
    }

    // Cut the answer down at once: only the public key and its id go any further.
    const hex = got && typeof got === 'object' ? got.public_key_hex : null;
    const authB64 = got && typeof got === 'object' ? got.public_key_base64 : undefined;
    const keyId = got && typeof got === 'object' && typeof got.key_id === 'string' && got.key_id ? got.key_id : null;
    got = null;
    let publicKey; let fingerprint;
    try {
      publicKey = hexToBase64Key(hex);
      fingerprint = keyFingerprint(hex);
      if (authB64 !== undefined && authB64 !== publicKey) throw new Error('auth hex and base64 disagree');
    } catch {
      return res.status(502).json({ success: false, error_code: 'bad_approval_key', error: 'Auth answered without a valid Ed25519 public key, so no key is shown' });
    }

    if (emit) {
      try { emit('quox.fleet.bastion.approval_key_read', orgId, { key_id: keyId, fingerprint }, actor); } catch { /* evidence never blocks */ }
    }
    res.json({ success: true, public_key: publicKey, fingerprint, key_id: keyId });
  });
}

module.exports = { registerFleetBastionApprovalKeyRoute, hexToBase64Key, keyFingerprint, defaultFetchPublicKey };
