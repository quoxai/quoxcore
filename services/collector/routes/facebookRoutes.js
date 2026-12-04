/**
 * Facebook plugin dashboard read routes — FB-3 (mirrors LI-OVERHAUL P11).
 *
 * Mounted at /facebook (server.js) behind requireServiceOrUserAuth() +
 * requirePluginEntitlement('facebook'), the same posture as /linkedin.
 *
 * GET /facebook/activity — the org's governed Facebook write history, read
 * from the REAL approval store (tool_approvals): every publish_page_post
 * that was drafted, and whether a human approved, denied, or it errored.
 * This is the evidence surface: the card trail IS the activity ledger, no
 * parallel bookkeeping. Never exposes resume tokens.
 */

const { Router } = require('express');
const { createGovernedActivityHandler } = require('../lib/governedActivityRouter.js');

const router = Router();

// Shared ledger (lib/governedActivityRouter.js, YT-O-5a): org scoping, status
// mapping and resume-token omission live there; this file only names the tool
// prefix and the plugin-specific fields.
router.get('/activity', createGovernedActivityHandler({
  toolPrefix: 'facebook_pages_',
  label: 'Facebook',
  logTag: '[FacebookRoutes]',
  mapItem: (r, input, result) => {
    return {
      kind: 'post',
      text: String(input.message || '').slice(0, 140),
      page_id: input.page_id || null,
      link: input.link || null,
      image_url: input.image_url || null,
      post_id: result.result?.post_id || result.post_id || null,
      permalink: result.result?.permalink || result.permalink || null,
    };
  },
}));

module.exports = { router };
