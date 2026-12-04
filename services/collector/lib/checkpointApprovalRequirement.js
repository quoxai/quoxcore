'use strict';

/**
 * checkpointApprovalRequirement.js - LOOPQ-HALT (2026-10-26): the TRUE answer to "what does approving a checkpoint
 * need?", so chat stops guessing. Live, chat told the user "a PIN is needed" while `quox objective approve-checkpoint`
 * took none. The facts, from services/tasks/server.js (POST /api/objectives/:id/checkpoints/:cpid/approve):
 *   - a person must approve: a service key or an agent identity is refused (requireHumanApprover), always;
 *   - a step-up PIN is required for EVERY checkpoint type (before_start and the live loop gates alike, the route does
 *     not branch on risk tier) when the instance enforces step-up (QUOX_STEP_UP_ENFORCE, on unless set to 0/false/off),
 *     and is only logged (not required) when it does not.
 * Same switch the tasks middleware reads, resolved the same way (services/shared/stepUpToken.cjs).
 */

function load() {
  for (const p of ['../../shared/stepUpToken.cjs', '../services-shared/stepUpToken.cjs']) {
    try { return require(p); } catch (_e) { /* try the other layout */ }
  }
  return { stepUpEnforced: (env = process.env) => !/^(0|false|off)$/i.test(String(env.QUOX_STEP_UP_ENFORCE || '').trim()) };
}
const { stepUpEnforced } = load();

// DS-010: orgSetting is the resolved org STEP_UP_ENFORCE value ('true' | 'false'); when given it wins over env.
function checkpointApprovalRequirement(checkpointType = 'before_start', env = process.env, orgSetting = null) {
  const enforced = (orgSetting === 'true' || orgSetting === 'false') ? orgSetting === 'true' : !!stepUpEnforced(env);
  const text = enforced
    ? 'A person must approve it (an agent or service key never can), and this instance requires their step-up PIN for checkpoint approvals: the step-up PIN is required for every checkpoint type, this start approval included.'
    : 'A person must approve it (an agent or service key never can). This instance does not enforce a step-up PIN for checkpoint approvals, so there is no step-up PIN to enter; `quox objective approve-checkpoint` or the Approvals card is enough.';
  return { pin_required: enforced, step_up_enforced: enforced, checkpoint_type: checkpointType, text };
}

module.exports = { checkpointApprovalRequirement };
