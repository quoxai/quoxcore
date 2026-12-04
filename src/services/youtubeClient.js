/**
 * youtubeClient — the YouTube plugin's data layer. YT-O-3, rewritten on the
 * house pattern (tiktokClient.js / linkedinClient.js): injected authFetch,
 * a YOUTUBE_ROUTES manifest the guard test checks against the collector
 * source, pending-as-data for gated writes, org-scoped credential health.
 *
 * The pre-overhaul client POSTed /collector/tool/execute (no such route),
 * read /collector/connectors/youtube/status (no such route), used bare fetch
 * (401 at the auth gate) and sent file_path for set_thumbnail (the tool
 * wants image_path). All four are fixed here.
 *
 * Auth: every call takes `authFetch` from AuthContext (cookie + CSRF). Tokens
 * never appear in client code or tool inputs; the collector's connector
 * bridge resolves the org's vaulted 'youtube' credential server-side and the
 * connector refreshes the hourly Google access token itself (proactively and
 * on a 401, writing the new token back to the vault).
 */

// The one registered way to drive youtube_* connector tools from the UI.
const EXECUTE_API = (toolName) => `/collector/connectors/youtube/tools/${toolName}/execute`

/**
 * Route manifest — consumed by the route-existence guard test. `registered`
 * lists literal strings that must appear in the named collector source file
 * for the route to exist.
 */
export const YOUTUBE_ROUTES = [
  {
    method: 'POST',
    path: '/collector/connectors/youtube/tools/:toolName/execute',
    templated: true,
    serverFile: 'services/collector/server.js',
    registered: ["app.post('/connectors/:connectorId/tools/:toolName/execute'"],
  },
  {
    // Refresh-state read: AUTH service, the vault owns credential metadata.
    // Masked rows only, never secrets.
    method: 'GET',
    path: '/api/orgs/:orgId/integrations?type=youtube',
    templated: true,
    serverFile: 'services/auth/routes/integrations.js',
    registered: ["router.get('/orgs/:orgId/integrations'"],
  },
  {
    // Activity ledger — the org's governed write history straight from the
    // approval store (shared factory, lib/governedActivityRouter.js).
    method: 'GET',
    path: '/collector/youtube/activity',
    serverFile: 'services/collector/server.js',
    registered: ["app.use('/youtube'"],
    routerFile: 'services/collector/routes/youtubeRoutes.js',
    routerRegistered: ["createGovernedActivityRouter({", "toolPrefix: 'youtube_'"],
  },
]

async function parseOrThrow(res, what) {
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    let detail = text.slice(0, 300)
    try {
      const body = JSON.parse(text)
      if (body?.error) detail = body.error
    } catch {
      if (/<html/i.test(text)) {
        detail = `the server proxy answered with an error page instead of the app (HTTP ${res.status})`
      }
    }
    throw new Error(`${what} failed (${res.status}): ${detail}`)
  }
  return res.json()
}

async function callTool(authFetch, toolName, input = {}) {
  const res = await authFetch(EXECUTE_API(toolName), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
  })
  const data = await parseOrThrow(res, `YouTube tool ${toolName}`)
  if (data.pending) {
    // Gated write: the bridge filed a human approval card and nothing ran.
    // NOT an error; callers render "awaiting approval".
    return {
      pending: true,
      status: 'awaiting_approval',
      approvalId: data.approvalId,
      inboxItemId: data.inbox_item_id || null,
      message: data.message,
    }
  }
  if (!data.success) {
    throw new Error(data.error || `YouTube tool ${toolName} returned failure`)
  }
  return data.result
}

// ── Reads ──────────────────────────────────────────────────

export async function getChannel(authFetch, channelId) {
  return callTool(authFetch, 'get_channel', channelId ? { channel_id: channelId } : {})
}

export async function listVideos(authFetch, count = 20) {
  return callTool(authFetch, 'list_videos', { count })
}

export async function getVideo(authFetch, videoId) {
  return callTool(authFetch, 'get_video', { video_id: videoId })
}

export async function listPlaylists(authFetch, count = 25) {
  return callTool(authFetch, 'list_playlists', { count })
}

export async function getAnalytics(authFetch, { videoId, startDate, endDate, metrics } = {}) {
  return callTool(authFetch, 'get_analytics', {
    video_id: videoId || undefined,
    start_date: startDate || undefined,
    end_date: endDate || undefined,
    // The tool takes a comma-separated string.
    metrics: Array.isArray(metrics) ? metrics.join(',') : (metrics || undefined),
  })
}

/** Comments always belong to an explicit video; there is no channel-wide read. */
export async function getComments(authFetch, videoId, count = 20) {
  if (!videoId) throw new Error('getComments needs a videoId (comments are read per video)')
  return callTool(authFetch, 'get_comments', { video_id: videoId, count })
}

// ── Gated writes (each files a typed approval card; result may be pending) ──

export async function uploadVideo(authFetch, { title, description, tags, privacyStatus, categoryId, filePath }) {
  return callTool(authFetch, 'upload_video', {
    title,
    description: description || '',
    tags: tags || [],
    privacy_status: privacyStatus || 'private',
    category_id: categoryId || '22',
    file_path: filePath,
  })
}

export async function updateVideo(authFetch, { videoId, title, description, tags, privacyStatus, categoryId }) {
  return callTool(authFetch, 'update_video', {
    video_id: videoId,
    title: title || undefined,
    description: description || undefined,
    tags: tags || undefined,
    privacy_status: privacyStatus || undefined,
    category_id: categoryId || undefined,
  })
}

export async function setThumbnail(authFetch, videoId, imagePath) {
  return callTool(authFetch, 'set_thumbnail', { video_id: videoId, image_path: imagePath })
}

export async function addToPlaylist(authFetch, playlistId, videoId) {
  return callTool(authFetch, 'add_to_playlist', { playlist_id: playlistId, video_id: videoId })
}

export async function replyComment(authFetch, parentId, text) {
  return callTool(authFetch, 'reply_comment', { parent_id: parentId, text })
}

export async function moderateComment(authFetch, commentId, status) {
  return callTool(authFetch, 'moderate_comment', { comment_id: commentId, status })
}

export async function uploadCaptions(authFetch, { videoId, language, name, filePath }) {
  return callTool(authFetch, 'upload_captions', {
    video_id: videoId,
    language: language || 'en',
    name: name || undefined,
    file_path: filePath,
  })
}

export async function scheduleVideo(authFetch, videoId, publishAt) {
  return callTool(authFetch, 'schedule_video', { video_id: videoId, publish_at: publishAt })
}

// ── Credential health ──────────────────────────────────────

/**
 * Classify a tool-call failure into an honest credential-health verdict.
 * The connector now refreshes hourly Google access tokens itself, so a hard
 * reject means the REFRESH token (or the OAuth client) is dead, not that an
 * hour passed.
 */
function classifyFailure(message) {
  const msg = String(message || '')
  if (/no youtube credentials|missing credential fields/i.test(msg)) {
    return { connected: false, reason: 'no_credential', error: msg }
  }
  if (/401|expired or invalid|expired or revoked|invalid_grant|re-authori[sz]e/i.test(msg)) {
    return {
      connected: false,
      reason: 'token_rejected',
      error: `${msg} The connector now refreshes the hourly access token automatically, so a hard reject means the refresh token itself is dead (revoked, or expired after 7 days on a Google app in TESTING mode). Re-authorise the YouTube credential in Vault.`,
    }
  }
  return { connected: false, reason: 'check_failed', error: msg }
}

/**
 * Org-scoped credential health. get_channel (the authenticated channel, one
 * quota unit) proves the vaulted credential still works end to end.
 */
export async function checkCredentialHealth(authFetch) {
  try {
    const channel = await getChannel(authFetch)
    return { connected: true, method: 'get_channel', channel }
  } catch (err) {
    return classifyFailure(err.message)
  }
}

/**
 * Masked vault metadata for the org's YouTube credential: when the current
 * access token expires and whether a refresh token is on file. The masked
 * list never carries secrets or per-field presence, so refresh-token
 * presence is inferred from the vault type, which requires refresh_token to
 * save the credential at all. Returns null when no org or no credential.
 */
export async function getRefreshState(authFetch, quoxOrgId) {
  if (!quoxOrgId) return null
  const res = await authFetch(`/api/orgs/${encodeURIComponent(quoxOrgId)}/integrations?type=youtube`)
  const data = await parseOrThrow(res, 'YouTube credential lookup')
  const creds = data.credentials || []
  const cred = creds.find((c) => c.is_default) || creds[0]
  if (!cred) return null
  // expires_at is written back by the connector as epoch ms or an ISO string.
  let expiresAt = null
  let minutesLeft = null
  if (cred.expires_at != null && cred.expires_at !== '') {
    const t = typeof cred.expires_at === 'number' ? cred.expires_at : new Date(cred.expires_at).getTime()
    if (Number.isFinite(t)) {
      expiresAt = new Date(t).toISOString()
      minutesLeft = Math.round((t - Date.now()) / 60000)
    }
  }
  return {
    label: cred.label,
    expiresAt,
    minutesLeft,
    refreshTokenOnFile: true,
    lastUsedAt: cred.last_used_at || null,
  }
}

/** The org's governed YouTube write history from the approval store. */
export async function getActivity(authFetch, { limit = 50 } = {}) {
  const res = await authFetch(`/collector/youtube/activity?limit=${encodeURIComponent(limit)}`)
  const data = await parseOrThrow(res, 'YouTube activity')
  return data.items || []
}

const youtubeClient = {
  YOUTUBE_ROUTES,
  getChannel,
  listVideos,
  getVideo,
  listPlaylists,
  getAnalytics,
  getComments,
  uploadVideo,
  updateVideo,
  setThumbnail,
  addToPlaylist,
  replyComment,
  moderateComment,
  uploadCaptions,
  scheduleVideo,
  checkCredentialHealth,
  getRefreshState,
  getActivity,
}

export default youtubeClient
