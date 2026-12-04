'use strict';

/**
 * quox#1505: chat's read of `quox engagement verify <id>`.
 *
 * Journey journey-security-check-my-website: asked to verify an engagement's WARD witness, chat called ward_verify
 * (one envelope id) with the ENG_ id and reported NOT_WITNESSED, while the CLI said witnessed + pass. This tool runs
 * the SAME function as GET /api/v1/security/engagements/:id/verify (securityReport.verifyEngagementForOrg), so the
 * verification has one implementation (quoxify: no parallel enforcement path). The engagement is resolved by id or
 * exact name through the lifecycle tools' own org-scoped resolver, and org_id comes only from the turn (ctx.orgId).
 *
 * Kept beside, not inside, securityEngagementTools.js: that module is the Phase 1 engagement lifecycle surface (its
 * test pins exactly those six tools); this is a witness read over the report side.
 */

const securityEngagement = require('./securityEngagement.js');
const { resolveEngagement } = require('./securityEngagementTools.js');

let _deps = { db: null, getWardService: undefined };

/** @param {{db, getWardService?: Function}} deps */
function configure(deps) {
  _deps = { ..._deps, ...deps };
}

const SECURITY_ENGAGEMENT_VERIFY_TOOLS = {
  security_verify_engagement: {
    name: 'security_verify_engagement',
    description: 'Verify a security engagement\'s WARD witness: is the engagement record in the tamper-evident chain, does its chain hash recompute, and does the covering tip\'s Ed25519 signature verify. Returns witnessed, pass, seq, chainId and signature status. Read-only; the same check as `quox engagement verify <id>` (it runs the same code). Takes the engagement id (ENG_...) or its exact name. Use this, not ward_verify, for an engagement: ward_verify checks one envelope id.',
    input_schema: {
      type: 'object',
      properties: { engagement_id: { type: 'string', description: 'The engagement id (ENG_...) or its exact name' } },
      required: ['engagement_id'],
    },
    execute: async ({ engagement_id }, ctx) => {
      try {
        if (!ctx || !ctx.orgId) return { success: false, error: 'org_id could not be derived from the calling context (ctx.orgId missing)' };
        if (!_deps.db) return { success: false, error: 'security.db not configured (call configure({db}) at server boot)' };
        const r = resolveEngagement(engagement_id, ctx.orgId, { db: _deps.db });
        if (!r.engagement) return { success: true, ...(r.matches ? { matches: r.matches } : {}), note: r.note };
        // quox#1505: the REST route's own function (GET .../engagements/:id/verify), never a second verifier.
        const result = await require('./securityReport.js').verifyEngagementForOrg({
          engagementId: r.engagement.id, orgId: ctx.orgId, db: _deps.db, securityEngagement, getWardService: _deps.getWardService,
        });
        if (!result) return { success: true, note: 'No engagement in this org matches that id or name.' };
        return { success: true, ...result, command: `quox engagement verify ${result.engagement_id}` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

};

module.exports = { SECURITY_ENGAGEMENT_VERIFY_TOOLS, configure };
