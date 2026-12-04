/**
 * BROWSERQ P0: `quox qlarity key rotate` (POST /api/v1/qlarity-key/rotate).
 *
 * The key is INSTANCE-wide state (one qlarity per install), so an org admin
 * is not enough: the caller must be an install admin (auth confirms it, the
 * same checkInstanceAdmin the agent fetch allowlist uses), then confirm with
 * a step-up PIN (scope 'override', always enforced). The AEE envelope carries
 * only the fingerprints old -> new, never the key.
 */
'use strict';

const K = require('./qlarityServiceKey.js');

const STEP_UP_OPTS = Object.freeze({
  scope: 'override',
  alwaysEnforce: true,
  message: 'Rotating the Qlarity service key must be confirmed by a person with their step-up PIN',
});

function defaultRequireStepUp(...a) {
  return require('../utils/stepUp.js').requireStepUp(...a);
}

function createQlarityKeyHandlers({
  dir = K.KEY_DIR, gid = K.SHARED_GID, env = process.env,
  checkInstanceAdmin, requireStepUp = defaultRequireStepUp, audit,
} = {}) {
  async function rotate(req, res) {
    let instance;
    try { instance = await checkInstanceAdmin(req); } catch { instance = 'unavailable'; }
    if (instance === 'unavailable') {
      return res.status(503).json({ error: 'instance_admin_unverifiable', message: 'Could not confirm install admin right now; nothing was changed. Try again.' });
    }
    if (instance !== 'yes') {
      return res.status(403).json({ error: 'install_admin_required', message: 'Rotating the Qlarity service key needs an install admin (an org admin is not enough)' });
    }
    if (!requireStepUp(req, res, STEP_UP_OPTS)) return undefined;
    let r;
    try {
      r = K.rotateKey({ dir, gid });
    } catch (err) {
      console.error(`[QLarity] service key rotation failed (${err.code || 'error'})`);
      return res.status(500).json({ error: 'rotate_failed', message: 'The key file could not be written; the old key is still in force.' });
    }
    const actor = `human.${req.user?.id || 'unknown'}`;
    audit({
      type: 'event', from: actor, to: 'audit.qlarity', intent: 'qlarity.service_key.rotated',
      corr: 'QLARITY_SERVICE_KEY',
      payload: { old_fingerprint: r.old_fingerprint, new_fingerprint: r.new_fingerprint, rotated_at: r.rotated_at, actor_id: req.user?.id || null },
    });
    const status = K.createKeySource({ dir, env }).status();
    const body = { rotated: true, old_fingerprint: r.old_fingerprint, fingerprint: r.new_fingerprint, rotated_at: r.rotated_at };
    if (status.env_override_active) body.env_override_active = true;
    return res.json(body);
  }
  return { rotate };
}

module.exports = { createQlarityKeyHandlers, STEP_UP_OPTS };
