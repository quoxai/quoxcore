'use strict';

/**
 * LUCID-INTELLIGENCE LI-4: the Herald settings view and the plan-checked update, shared by the HTTP routes
 * (GET /api/v1/lucid/herald, POST /api/v1/lucid/herald/settings in routes.js) and the lucid_settings chat tool
 * (agentTools.js), so chat and the CLI read the same switches and get the same Pro refusal.
 *
 * Goal ranking (value_scorer) and the interruption budget (focus_budget, focus_daily_budget) are Pro
 * (planGate.js). Turning them on in an org without the plan is refused with planGate.refusalFor's body;
 * turning them off is always allowed. Role checks stay with each caller (the route's isAdminish, the tool's
 * org role), since a route caller and a chat caller carry their role differently.
 */

const herald = () => require('./herald.js');
const planGate = () => require('./planGate.js');

/** { settings, plan: { pro, value_scorer: {available, note?}, focus_budget: {...} } } for this org. */
async function view(orgId) {
  const verdict = await planGate().refresh(orgId);
  return { settings: herald().getSettings(orgId), plan: { pro: verdict.entitled, ...planGate().features(verdict) } };
}

/**
 * The plan refusal for this update, or null when it may go ahead. Throws bad_request (herald.validateSettings)
 * on an invalid update. Returns { status, body } exactly as planGate.refusalFor builds it.
 */
async function planRefusal(orgId, body) {
  const proKeys = planGate().proKeysRequested(herald().validateSettings(body));
  if (!proKeys.length) return null;
  const verdict = await planGate().refresh(orgId);
  return verdict.entitled ? null : planGate().refusalFor(proKeys, verdict);
}

/** Plan-checked update: { refused: { status, body } } or { settings } (the full settings after the change). */
async function apply(orgId, body) {
  const refused = await planRefusal(orgId, body);
  if (refused) return { refused };
  return { settings: herald().updateSettings(orgId, body) };
}

module.exports = { view, planRefusal, apply };
