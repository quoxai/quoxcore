/**
 * Instagram plugin dashboard read routes — IG-3 (mirrors FB-3 / facebookRoutes.js).
 *
 * Mounted at /instagram (server.js) behind requireServiceOrUserAuth() +
 * requirePluginEntitlement('instagram'), the same posture as /facebook.
 *
 * GET /instagram/activity — the org's governed Instagram write history, read
 * from the REAL approval store (tool_approvals): every publish_media and
 * reply_comment that was drafted, and whether a human approved, denied, or
 * it errored. This is the evidence surface: the card trail IS the activity
 * ledger, no parallel bookkeeping. Never exposes resume tokens.
 *
 * CAUTION: toolPrefix 'instagram_' must never match another connector's
 * tool names. No other connector id starts with 'instagram' (checked against
 * services/collector/lib/connectors/registry.js at review time).
 */

const { Router } = require('express');
const { createGovernedActivityHandler } = require('../lib/governedActivityRouter.js');

const router = Router();

// Shared ledger (lib/governedActivityRouter.js, YT-O-5a): org scoping, status
// mapping and resume-token omission live there; this file only names the tool
// prefix and the plugin-specific fields.
router.get('/activity', createGovernedActivityHandler({
  toolPrefix: 'instagram_',
  label: 'Instagram',
  logTag: '[InstagramRoutes]',
  mapItem: (r, input, result) => {
    const kind = r.tool_name === 'instagram_reply_comment' ? 'reply_comment' : 'publish_media';
    return {
      kind,
      ig_user_id: input.ig_user_id || null,
      caption: kind === 'publish_media' ? String(input.caption || '').slice(0, 140) : null,
      media_type: input.media_type || null,
      image_url: input.image_url || null,
      video_url: input.video_url || null,
      comment_id: kind === 'reply_comment' ? (input.comment_id || null) : null,
      message: kind === 'reply_comment' ? String(input.message || '').slice(0, 140) : null,
      media_id: result.result?.media_id || result.media_id || null,
      permalink: result.result?.permalink || result.permalink || null,
      reply_id: result.result?.reply_id || result.reply_id || null,
    };
  },
}));

module.exports = { router };
