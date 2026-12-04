/**
 * LinkedIn plugin dashboard read routes — LI-OVERHAUL P11.
 *
 * Mounted at /linkedin (server.js) behind requireServiceOrUserAuth() +
 * requirePluginEntitlement('linkedin'), the same posture as the /x mount.
 *
 * GET /linkedin/activity — the org's governed LinkedIn write history, read
 * from the REAL approval store (tool_approvals): every publish/comment that
 * was drafted, and whether a human approved, denied, or it errored. This is
 * the evidence surface: the card trail IS the activity ledger, no parallel
 * bookkeeping. Never exposes resume tokens.
 */

const { Router } = require('express');
const { createGovernedActivityHandler } = require('../lib/governedActivityRouter.js');

const router = Router();

// Shared ledger (lib/governedActivityRouter.js, YT-O-5a): org scoping, status
// mapping and resume-token omission live there; this file only names the tool
// prefix and the plugin-specific fields.
router.get('/activity', createGovernedActivityHandler({
  toolPrefix: 'linkedin_',
  label: 'LinkedIn',
  logTag: '[LinkedInRoutes]',
  mapItem: (r, input, result) => {
    return {
      kind: r.tool_name === 'linkedin_create_comment' ? 'comment' : 'post',
      text: String(input.text || '').slice(0, 140),
      author: input.author || input.actor || null,
      post_urn: result.result?.post_urn || result.post_urn || null,
      comment_id: result.result?.comment_id || null,
    };
  },
}));

module.exports = { router };
