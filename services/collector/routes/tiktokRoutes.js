/**
 * TikTok plugin dashboard read routes — TT-4 (mirrors IG-3 / instagramRoutes.js).
 *
 * Mounted at /tiktok (server.js) behind requireServiceOrUserAuth() +
 * requirePluginEntitlement('tiktok'), the same posture as /instagram.
 *
 * GET /tiktok/activity — the org's governed TikTok write history, read from
 * the REAL approval store (tool_approvals): every publish_video and
 * upload_draft that was drafted, and whether a human approved, denied, or it
 * errored. This is the evidence surface: the card trail IS the activity
 * ledger, no parallel bookkeeping. Never exposes resume tokens or file paths
 * beyond the basename already shown on the card.
 *
 * CAUTION: toolPrefix 'tiktok_' must never match another connector's tool
 * names. No other connector id starts with 'tiktok' (checked against
 * services/collector/lib/connectors/registry.js at review time).
 */

const { Router } = require('express');
const { createGovernedActivityHandler } = require('../lib/governedActivityRouter.js');

const router = Router();

// Shared ledger (lib/governedActivityRouter.js, YT-O-5a): org scoping, status
// mapping and resume-token omission live there; this file only names the tool
// prefix and the plugin-specific fields.
router.get('/activity', createGovernedActivityHandler({
  toolPrefix: 'tiktok_',
  label: 'TikTok',
  logTag: '[TikTokRoutes]',
  mapItem: (r, input, result) => {
    const kind = r.tool_name === 'tiktok_upload_draft' ? 'upload_draft' : 'publish_video';
    return {
      kind,
      title: String(input.title || '').slice(0, 140) || null,
      privacy_level: kind === 'publish_video' ? (input.privacy_level || 'SELF_ONLY') : null,
      file: input.video_path ? String(input.video_path).split('/').pop() : null,
      publish_id: result.result?.publish_id || result.publish_id || null,
      note: result.result?.note || result.note || null,
    };
  },
}));

module.exports = { router };
