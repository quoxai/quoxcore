'use strict';
/**
 * VULCAN (engagement ENG_01M72R5765F2YC6W13D9CS6PW4): step-up gate for governance WRITES that
 * weaken the approval boundary. A human admin login is not proof a person is at the keyboard (an
 * agent can drive `quox -p <owner>`), so these writes need a live, PIN-minted step-up token.
 *
 * Scope: 'override', the existing human-only scope for actions that bypass or widen a control
 * (policy override, admin verify-email). The auth mint (POST /api/auth/me/step-up) already issues
 * it, so the dashboard, CLI and terminal step-up flows can supply it unchanged.
 *
 * Always enforced: the org STEP_UP_ENFORCE setting cannot switch this gate off, otherwise turning
 * enforcement off would be the way around the gate that guards turning it off.
 */
const { requireStepUp } = require('../utils/stepUp.js');

const GOVERNANCE_STEP_UP_SCOPE = 'override';

/**
 * The ONE table of org flags that can switch approvals off: key -> its strict value. Moving a key to
 * any other value weakens it and needs a live step-up token; setting the strict value never does.
 * Anything other than the strict value counts as weakening, so an invalid value is gated (fails
 * closed) before validation rejects it.
 *
 * KNOWN GAP: the instance-scope write (PUT on the instance settings route in server.js, guarded by
 * requireInstanceServiceKey) is NOT gated here. It is service-key only, so there is no human and no
 * PIN possible. Whatever reads the instance scope (configResolver.getInstanceSetting) can therefore
 * be weakened by a service-key holder with no person involved.
 */
const WEAKENING_FLAGS = Object.freeze({
  STEP_UP_ENFORCE: 'true',
  QUOXFLOW_APPROVAL_ENABLED: 'true',
  AOCL_L1_MODE: 'enforce',
  // QLLAMA P6: Ollama cloud models send prompts off the org's own machine.
  QLLAMA_ALLOW_CLOUD_MODELS: 'false',
  // WAZ P12 (VULCAN change 2): turning the optional Wazuh model triage on sends incident log text to a model provider.
  WAZUH_MODEL_TRIAGE_ENABLED: 'false',
});

function flagChangeNeedsStepUp(key, value) {
  if (!Object.prototype.hasOwnProperty.call(WEAKENING_FLAGS, key)) return false;
  return value !== WEAKENING_FLAGS[key];
}

/** Returns true to proceed; otherwise writes 403 step_up_required and returns false. */
function requireGovernanceStepUp(req, res, what = 'This governance change') {
  return requireStepUp(req, res, {
    scope: GOVERNANCE_STEP_UP_SCOPE,
    alwaysEnforce: true,
    message: `${what} must be confirmed by a person with their step-up PIN`,
  });
}

module.exports = { GOVERNANCE_STEP_UP_SCOPE, WEAKENING_FLAGS, flagChangeNeedsStepUp, requireGovernanceStepUp };
