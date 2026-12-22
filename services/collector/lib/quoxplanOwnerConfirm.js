'use strict';

/**
 * quoxplanOwnerConfirm.js: who may send confirm_owner through the QuoxPlan
 * proxy (QUOXPLAN-TERMINAL P15, VULCAN 2026-12-13).
 *
 * QuoxPlan's owner gates (COMPLETE, parking or moving down a protected
 * stream, removing protection) check a caller-set boolean, confirm_owner.
 * Anything that can reach the QuoxPlan server can set it, so on its own the
 * protected lane would be advisory. The governed proxy is where the real
 * check lives: a mutation carrying confirm_owner: true passes only for
 *   1. a person (a user session, never a service key),
 *   2. who is an OWNER of the org the request acts in,
 *   3. with a live step-up PIN token (checked by the caller with the
 *      governance 'override' scope, the same human-only gate as weakening an
 *      approval flag; an agent driving a human login cannot mint one).
 * This function decides 1 and 2 and says whether 3 must run next.
 *
 * Owner COMPLETE cards are not affected: the approvals decide path calls the
 * QuoxPlan server directly after the card was approved by a person.
 *
 * -> { refuse: { status, body } } | { stepUp: true } | null (nothing to check)
 */

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function carriesOwnerConfirm(req) {
  return MUTATING.has(req.method) && !!req.body && req.body.confirm_owner === true;
}

async function ownerConfirmCheck(req, { orgId, verifyOrgRole }) {
  if (!carriesOwnerConfirm(req)) return null;
  if (req.service || !req.user) {
    return { refuse: { status: 403, body: {
      error: 'owner_confirmation_needs_a_person',
      message: 'Owner confirmation on QuoxPlan must come from the owner signed in as themselves, not a service key.',
    } } };
  }
  let role = null;
  try { role = orgId ? await verifyOrgRole(req, orgId) : null; } catch { role = null; }
  if (role !== 'owner') {
    return { refuse: { status: 403, body: {
      error: 'owner_confirmation_owner_only',
      message: 'Only an owner of this organisation can confirm this QuoxPlan change.',
    } } };
  }
  return { stepUp: true };
}

module.exports = { carriesOwnerConfirm, ownerConfirmCheck };
