'use strict';
// QUOXON-STEPUP: collector-side step-up gate. The verifier lives in services/shared (../../shared in the
// source tree, /app/services-shared in the image). If it cannot be resolved the gate FAILS CLOSED.
function load() {
  for (const p of ['../../shared/stepUpToken.cjs', '../services-shared/stepUpToken.cjs']) {
    try { return require(p); } catch (_e) { /* try next layout */ }
  }
  return { verifyStepUpHeader: () => ({ ok: false, reason: 'verifier_unavailable' }), stepUpEnforced: () => true };
}
const { verifyStepUpHeader, stepUpEnforced } = load();

/** Returns true to proceed; otherwise writes 403 step_up_required and returns false. */
// DS-010: `orgSetting` is the resolved org STEP_UP_ENFORCE value ('true' | 'false'); it wins over env when given.
// VULCAN: `message` lets a governance write (not an approval) say what the PIN is confirming.
function requireStepUp(req, res, { scope = 'approve', alwaysEnforce = false, orgSetting = null, message = 'A person must confirm this approval with their step-up PIN' } = {}) {
  const chk = verifyStepUpHeader(req, {
    userId: req.user && req.user.id, sessionId: (req.user && req.user.session_id) || null,
    orgId: (req.user && req.user.org_id) || null, scope, secret: process.env.JWT_SECRET,
  });
  if (chk.ok) return true;
  const enforced = (orgSetting === 'true' || orgSetting === 'false') ? orgSetting === 'true' : stepUpEnforced();
  if (!alwaysEnforce && !enforced) { console.warn(`[StepUp] would require step-up (not enforced): ${scope}, reason=${chk.reason}`); return true; }
  res.status(403).json({ error: 'step_up_required', reason: chk.reason, scope, message });
  return false;
}

/**
 * QUOXIDENTITY AS-10(e): a step-up check bound to ONE item, with no enforcement switch and no fallback: the token must
 * be live, this person's, this session's, this org's, carry `scope` AND carry exactly `subject` ('<kind>:<id>').
 * Never writes the response. -> { ok: true, jti } | { ok: false, reason }. A missing verifier fails closed.
 */
function verifySubjectStepUp(req, { subject, scope = 'approve' } = {}) {
  if (typeof subject !== 'string' || !subject) return { ok: false, reason: 'no_subject' };
  const chk = verifyStepUpHeader(req, {
    userId: req.user && req.user.id, sessionId: (req.user && req.user.session_id) || null,
    orgId: (req.user && req.user.org_id) || null, scope, secret: process.env.JWT_SECRET, subject,
  });
  if (!chk.ok) return chk;
  if (chk.subject !== subject) return { ok: false, reason: 'wrong_subject' }; // an older verifier that ignored subject
  if (typeof chk.jti !== 'string' || !chk.jti) return { ok: false, reason: 'no_jti' };
  return { ok: true, jti: chk.jti };
}

/** DS-010: this org's resolved STEP_UP_ENFORCE ('true' | 'false'), read in-process; null if unreadable (callers then use env). */
function orgStepUpSetting(orgId) {
  try {
    const cr = require('../lib/configResolver.js');
    if (!cr.isStoreAvailable()) return null;
    const r = cr.getSetting(orgId || null, 'STEP_UP_ENFORCE');
    return r && (r.value === 'true' || r.value === 'false') ? r.value : null;
  } catch (_e) { return null; }
}
module.exports = { requireStepUp, orgStepUpSetting, verifySubjectStepUp };
