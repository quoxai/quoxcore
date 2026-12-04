/**
 * `quox youtube` — YouTube plugin verbs, YT-O-6 (tiktok/linkedin CLI parity).
 *
 * quox youtube upload "<title>" --file <path-in-media-root> [--description t] [--privacy private|unlisted|public] [--thumbnail <image-path>]
 * quox youtube thumbnail <videoId> --image <path-in-media-root>
 * quox youtube videos [--limit <n>]
 * quox youtube channel
 * quox youtube analytics [--metrics a,b,c] [--video <id>]
 * quox youtube comment <commentId> "<text>"
 *
 * The write verbs (upload, thumbnail, comment) execute the youtube connector
 * tool through the governed collector endpoint (POST /api/v1/tools/execute ->
 * connector bridge). The bridge gates them on requiresApproval: it files an
 * owner approval card and returns { pending:true, status:'awaiting_approval',
 * approvalId, inbox_item_id }. The YouTube API write only happens once an
 * approver says yes (dashboard inbox or `quox inbox respond <id> --action approve`).
 *
 * Honest limit on --thumbnail: YouTube assigns the video id only when the
 * upload actually executes, i.e. AFTER approval. While the upload card is
 * pending there is no id to attach a thumbnail to, so the chained
 * set_thumbnail step runs only if the upload came back executed with a
 * video id; otherwise the CLI says so and names the follow-up verb.
 */

import { formatDetail, printSuccess, printInfo, printWarning } from '../core/output.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { resolveOrgId } from './helpers.js';

const PRIVACY = ['private', 'unlisted', 'public'];

async function executeYouTubeTool({ client, auth, program }, toolName, input) {
  auth.requireAuth();
  const orgId = resolveOrgId(auth, program);
  const ep = resolveEndpoint('v1.tools.execute');
  const body = { tool_name: toolName, input, org_id: orgId };
  const data = await client.post(ep.path, { service: ep.service, body });
  if (data && data.success === false && !data.pending) {
    throw new Error(`${toolName} via POST ${ep.path} returned success:false: ${data.error || 'unknown error'}`);
  }
  return data;
}

function printAwaitingApproval(action, data) {
  const itemRef = data.inbox_item_id || data.approvalId || 'unknown';
  printSuccess(`${action} filed for owner approval - inbox item ${itemRef} (awaiting approval). Nothing is sent to YouTube until an approver says yes.`);
  if (data.inbox_item_id) {
    printInfo(`Review and approve: quox inbox get ${data.inbox_item_id}  (or: quox inbox respond ${data.inbox_item_id} --action approve)`);
  }
}

export function registerYouTubeCommands(program, ctx) {
  const { client, auth } = ctx;
  const run = (tool, input) => executeYouTubeTool({ client, auth, program }, tool, input);
  const asJson = () => program.opts().output === 'json';

  const youtube = program
    .command('youtube')
    .description('YouTube uploads, thumbnails, comments and reads: writes are governed and HITL-approved via HITL Inbox, on your own vaulted Google credential');

  youtube
    .command('upload')
    .description('Upload a video from a file under the org media root. Files an owner approval card and returns immediately; never uploads directly.')
    .argument('<title>', 'video title (max 100 characters)')
    .requiredOption('--file <path>', 'video file path, relative to the org media root')
    .option('--description <text>', 'video description')
    .option('--privacy <status>', `privacy status: ${PRIVACY.join('|')} (default private)`, 'private')
    .option('--thumbnail <path>', 'thumbnail image path (media root); chained set_thumbnail, only possible once the upload has a video id')
    .action(async (title, options) => {
      const privacy = options.privacy || 'private';
      if (!PRIVACY.includes(privacy)) {
        throw new Error(`--privacy must be one of ${PRIVACY.join(', ')} (got ${privacy})`);
      }
      const input = { title, file_path: options.file, privacy_status: privacy };
      if (options.description) input.description = options.description;

      const data = await run('youtube_upload_video', input);
      const videoId = data?.result?.video_id || data?.video_id || null;
      let thumb = null;
      if (options.thumbnail && videoId && !data.pending) {
        thumb = await run('youtube_set_thumbnail', { video_id: videoId, image_path: options.thumbnail });
      }

      if (asJson()) {
        formatDetail(thumb ? { upload: data, thumbnail: thumb } : data, { format: 'json' });
        return;
      }
      if (data.pending) {
        printAwaitingApproval('Upload', data);
        if (options.thumbnail) {
          printWarning(`Thumbnail not filed: the video id does not exist until the upload is approved and runs. After approval run: quox youtube thumbnail <videoId> --image ${options.thumbnail}  (that files a second, separate approval).`);
        }
        return;
      }
      printSuccess(`Upload executed${videoId ? ` - video ${videoId}` : ''}.`);
      if (thumb) {
        if (thumb.pending) printAwaitingApproval('Thumbnail', thumb);
        else printSuccess('Thumbnail set.');
      } else if (options.thumbnail) {
        printWarning(`Upload returned no video id, so the thumbnail was not set. Run: quox youtube thumbnail <videoId> --image ${options.thumbnail}`);
      }
    });

  youtube
    .command('thumbnail')
    .description('Set a custom thumbnail on an existing video from an image under the org media root. Files an owner approval card; never sets it directly.')
    .argument('<videoId>', 'YouTube video id')
    .requiredOption('--image <path>', 'image path (.jpg/.jpeg/.png, max 2MB), relative to the org media root')
    .action(async (videoId, options) => {
      const data = await run('youtube_set_thumbnail', { video_id: videoId, image_path: options.image });
      if (asJson()) { formatDetail(data, { format: 'json' }); return; }
      printAwaitingApproval('Thumbnail', data);
    });

  youtube
    .command('videos')
    .description('List the connected channel\'s recent videos (read-only, no approval needed).')
    .option('--limit <n>', 'max videos to return (max 50)', '20')
    .action(async (options) => {
      const count = Math.min(parseInt(options.limit, 10) || 20, 50);
      const data = await run('youtube_list_videos', { count });
      if (asJson()) { formatDetail(data, { format: 'json' }); return; }
      const videos = data.result?.videos || [];
      if (videos.length === 0) { printInfo('No videos returned.'); return; }
      for (const v of videos) {
        console.log(`${v.video_id}  ${v.title || '(no title)'}  [${v.privacy_status || 'unknown'}]`);
        console.log(`  views: ${v.view_count ?? 0}  likes: ${v.like_count ?? 0}  comments: ${v.comment_count ?? 0}`);
      }
    });

  youtube
    .command('channel')
    .description('Show the connected YouTube channel (also the cheapest live credential check).')
    .action(async () => {
      const data = await run('youtube_get_channel', {});
      if (asJson()) { formatDetail(data, { format: 'json' }); return; }
      const ch = data.result || {};
      if (!ch.channel_id && !ch.title) { printInfo('No channel returned.'); return; }
      console.log(`${ch.title || 'unknown'}  (${ch.channel_id || 'unknown'})`);
      console.log(`  subscribers: ${ch.subscriber_count ?? 'unknown'}  videos: ${ch.video_count ?? 'unknown'}  views: ${ch.view_count ?? 'unknown'}`);
    });

  youtube
    .command('analytics')
    .description('Channel (or single video) analytics totals for the last 28 days.')
    .option('--metrics <list>', 'comma-separated YouTube Analytics metric names (default views,estimatedMinutesWatched,averageViewDuration,likes,subscribersGained)')
    .option('--video <id>', 'restrict to one video id')
    .action(async (options) => {
      const input = {};
      if (options.metrics) input.metrics = options.metrics;
      if (options.video) input.video_id = options.video;
      const data = await run('youtube_get_analytics', input);
      if (asJson()) { formatDetail(data, { format: 'json' }); return; }
      const r = data.result || {};
      const metrics = r.metrics || {};
      const keys = Object.keys(metrics);
      if (keys.length === 0) { printInfo('No analytics returned.'); return; }
      console.log(`${r.start_date || '?'} to ${r.end_date || '?'}${r.video_id ? `  video ${r.video_id}` : ''}`);
      for (const k of keys) console.log(`  ${k}: ${metrics[k]}`);
      if (r.missing_metrics?.length) printWarning(`Not returned by YouTube: ${r.missing_metrics.join(', ')}`);
    });

  youtube
    .command('comment')
    .description('Reply to a comment thread. Files an owner approval card and returns immediately; never posts directly.')
    .argument('<commentId>', 'comment thread id to reply to (the id of the top-level comment)')
    .argument('<text>', 'reply text')
    .action(async (parentId, text) => {
      const data = await run('youtube_reply_comment', { parent_id: parentId, text });
      if (asJson()) { formatDetail(data, { format: 'json' }); return; }
      printAwaitingApproval('Comment reply', data);
    });
}
