/**
 * YouTube plugin dashboard read routes — YT-O-5a (mirrors tiktokRoutes.js).
 *
 * Mounted at /youtube (server.js) behind requireServiceOrUserAuth() +
 * requirePluginEntitlement('youtube'), the same posture as /tiktok.
 *
 * GET /youtube/activity — the org's governed YouTube write history, read from
 * the REAL approval store (tool_approvals): every gated youtube_* write
 * (upload_video, update_video, set_thumbnail, add_to_playlist, reply_comment,
 * moderate_comment, upload_captions, schedule_video) that was drafted, and
 * whether a human approved, denied, or it errored. The card trail IS the
 * activity ledger. Never exposes resume tokens or file paths beyond the
 * basename already shown on the card. Built on the shared ledger factory.
 *
 * CAUTION: toolPrefix 'youtube_' must never match another connector's tool
 * names. No other connector id starts with 'youtube'.
 */

const { createGovernedActivityRouter } = require('../lib/governedActivityRouter.js');

const clip = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));
const base = (p) => (p ? String(p).split('/').pop() : null);

const router = createGovernedActivityRouter({
  toolPrefix: 'youtube_',
  label: 'YouTube',
  logTag: '[YouTubeRoutes]',
  mapItem: (r, input, result) => {
    const res = result.result || result;
    return {
      kind: String(r.tool_name).replace(/^youtube_/, ''),
      title: clip(input.title, 140),
      text: clip(input.text, 140),
      privacy_status: input.privacy_status || null,
      file: base(input.file_path || input.image_path),
      video_id: input.video_id || res.video_id || null,
      comment_id: input.comment_id || input.parent_id || res.comment_id || null,
      publish_at: input.publish_at || null,
      url: res.url || null,
    };
  },
});

module.exports = { router };
