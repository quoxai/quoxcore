'use strict';

/**
 * QUOXON receipts/refuse-fabricate-chain (run ev_mwdfl1kl_2979fb): per-turn tool PRESENTATION needs to know whether the
 * caller is an instance admin, so a non-admin WARD chain ask is told ward_verify_chain is not for them. This answers
 * that from the caller's VERIFIED identity only. It never authorizes anything: the tool's own gate
 * (lib/wardVerifyAdminCheck.js, auth's instance-admin answer) still decides every call.
 *
 * true only when ALL hold:
 *  - the turn's access token verifies (verify(token).valid) and is a human login (no actor_type, a login session_id);
 *  - the token's subject is the turn's authenticated user id;
 *  - auth's instance-admin answer for that user is yes (operatorOnlyTools.isInstanceAdminUser, the same check the
 *    ward_verify_chain route asks through wardInstanceAdminCheck).
 * Anything else (no token, an agent/resident token, a mismatch, auth down) is false. Nothing is read from the request
 * body, so a spoofed field (instance_admin, is_admin, role) cannot move it.
 * -> Promise<boolean>
 */
async function resolveTurnInstanceAdmin({ token, userId, verify, isInstanceAdminUser } = {}) {
  if (!token || !userId || typeof verify !== 'function') return false;
  let decoded;
  try { decoded = verify(token); } catch { return false; }
  const p = decoded && decoded.valid === true ? decoded.payload || {} : null;
  if (!p || p.actor_type || !p.session_id || String(p.sub || '') !== String(userId)) return false;
  const check = isInstanceAdminUser || require('./operatorOnlyTools.js').isInstanceAdminUser;
  try { return (await check(String(userId))) === true; } catch { return false; }
}

/**
 * The same, but only asked when this turn's presentation depends on it (a route whose offer is caller-dependent fired
 * for the message); every other turn skips the auth round-trip and gets false, today's default.
 */
async function turnInstanceAdminFor({ message, ...identity } = {}) {
  if (!require('./turnToolSelection.js').offerDependsOnInstanceAdmin(message)) return false;
  return resolveTurnInstanceAdmin(identity);
}

module.exports = { resolveTurnInstanceAdmin, turnInstanceAdminFor };
