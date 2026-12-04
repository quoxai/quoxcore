/**
 * Map /collector/youtube/activity items to GovernedActivityPanel rows.
 * Kind labels name the gated write; the link goes to the video when the
 * ledger knows its id (an upload's id exists only once approved and run).
 */

const KIND_LABELS = {
  upload_video: 'Upload video',
  update_video: 'Update video',
  set_thumbnail: 'Set thumbnail',
  add_to_playlist: 'Add to playlist',
  reply_comment: 'Reply to comment',
  moderate_comment: 'Moderate comment',
  upload_captions: 'Upload captions',
  schedule_video: 'Schedule video',
}

export function activityToRows(items = []) {
  return items.map((item) => {
    const lines = []
    if (item.privacy_status) lines.push(`Privacy: ${item.privacy_status}`)
    if (item.file) lines.push(`File: ${item.file}`)
    if (item.video_id) lines.push(`video_id: ${item.video_id}`)
    if (item.comment_id) lines.push(`comment: ${item.comment_id}`)
    if (item.publish_at) lines.push(`Publish at: ${item.publish_at}`)
    return {
      approval_id: item.approval_id,
      status: item.status,
      kind_label: KIND_LABELS[item.kind] || item.kind || item.tool,
      title: item.title || item.text || item.video_id || null,
      lines,
      error: item.error || null,
      agent_id: item.agent_id || null,
      created_at: item.created_at || null,
      link: item.url || (item.video_id ? `https://www.youtube.com/watch?v=${encodeURIComponent(item.video_id)}` : null),
    }
  })
}
