/**
 * YouTube Connector
 *
 * Tools for the YouTube Data API v3.
 * Requires: access_token, refresh_token, client_id, client_secret, channel_id (optional)
 *
 * API docs: https://developers.google.com/youtube/v3/docs
 */

const fs = require('fs')
const path = require('path')

const YOUTUBE_API = 'https://www.googleapis.com/youtube/v3'
const YOUTUBE_UPLOAD_API = 'https://www.googleapis.com/upload/youtube/v3'
const DEFAULT_ANALYTICS_METRICS = 'views,estimatedMinutesWatched,averageViewDuration,likes,subscribersGained'
const READ_TIMEOUT = 30000
const UPLOAD_TIMEOUT = 300000

const ALLOWED_VIDEO_EXTENSIONS = ['.mp4', '.mov', '.webm', '.avi', '.mkv']
const ALLOWED_THUMBNAIL_EXTENSIONS = ['.jpg', '.jpeg', '.png']
const ALLOWED_CAPTION_EXTENSIONS = ['.srt', '.vtt']
const MAX_VIDEO_SIZE = 256 * 1024 * 1024 // 256 MB
const MAX_THUMBNAIL_SIZE = 2 * 1024 * 1024 // 2 MB
const MAX_CAPTION_SIZE = 1024 * 1024 // 1 MB

// YT-O-4: the org media root every file-taking tool must resolve inside. Same
// symlink-safe containment pattern as tiktok.js resolveOrgVideoPath (original:
// xPostingStore.resolveOrgMediaPath): realpath the org root and the candidate,
// refuse anything whose relative path escapes. Test-injectable so tests never
// need root-owned /var/lib access.
const DEFAULT_MEDIA_ROOT = '/var/lib/quox/youtube-media'
let MEDIA_ROOT = DEFAULT_MEDIA_ROOT

/** Test-only: point media path resolution at a temp directory. */
function __setMediaRootForTesting(root) { MEDIA_ROOT = root }
/** Test-only: restore the production media root. */
function __resetMediaRootForTesting() { MEDIA_ROOT = DEFAULT_MEDIA_ROOT }
// Test-only: org used when a direct execute() call carries no ctx. Always null
// in production (only the test seam sets it); the bridge always passes ctx.orgId.
let TEST_DEFAULT_ORG = null
function __setDefaultOrgForTesting(orgId) { TEST_DEFAULT_ORG = orgId || null }

/**
 * Resolve a caller-supplied path to a real, containment-checked absolute path
 * under MEDIA_ROOT/<org_id>/. Relative paths are taken relative to the org
 * root; absolute paths are accepted ONLY if they land inside it. Refuses
 * traversal, symlink escapes, wrong extensions, empty files and files over
 * maxBytes. Never throws: callers turn { ok: false, error } into an Error.
 */
function resolveOrgMediaPath(orgId, inputPath, { label = 'file', extensions, maxBytes, extLabel = 'file' } = {}) {
  if (!orgId) return { ok: false, error: `orgId is required to resolve a ${label} path` }
  if (!inputPath || typeof inputPath !== 'string' || inputPath.includes('\0')) {
    return { ok: false, error: `${label} path is required` }
  }

  const orgRoot = path.join(MEDIA_ROOT, String(orgId))
  const candidate = path.isAbsolute(inputPath) ? inputPath : path.join(orgRoot, inputPath)

  let realOrgRoot
  try {
    realOrgRoot = fs.realpathSync(orgRoot)
  } catch {
    return { ok: false, error: 'media directory for this org does not exist' }
  }

  let realCandidate
  try {
    realCandidate = fs.realpathSync(candidate)
  } catch {
    return { ok: false, error: `File not found: ${path.basename(inputPath)}` }
  }

  const rel = path.relative(realOrgRoot, realCandidate)
  const escapes = rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  if (escapes) {
    return { ok: false, error: `${label} path escapes the org media root: ${path.basename(inputPath)}` }
  }

  let stat
  try { stat = fs.statSync(realCandidate) } catch (err) {
    return { ok: false, error: `could not read ${label}: ${err.message}` }
  }
  if (!stat.isFile()) return { ok: false, error: `${label} path is not a regular file` }

  const ext = path.extname(realCandidate).toLowerCase()
  if (extensions && !extensions.includes(ext)) {
    return { ok: false, error: `Unsupported ${extLabel} format "${ext}". Allowed: ${extensions.join(', ')}` }
  }
  if (stat.size === 0) return { ok: false, error: `${label} file is empty` }
  if (maxBytes && stat.size > maxBytes) {
    return { ok: false, error: `${label} size ${stat.size} bytes exceeds the ${Math.round(maxBytes / (1024 * 1024))}MB limit` }
  }

  return { ok: true, absolutePath: realCandidate, relativePath: rel, size: stat.size, ext, filename: path.basename(realCandidate) }
}

/** Resolve or throw, prefixing the tool name (the tool-boundary form). */
function resolveOrThrow(toolName, ctx, inputPath, opts) {
  const r = resolveOrgMediaPath(ctx?.orgId || TEST_DEFAULT_ORG, inputPath, opts)
  if (!r.ok) throw new Error(r.error.startsWith('File not found') || r.error.startsWith('Unsupported') ? r.error : `${toolName}: ${r.error}`)
  return r
}

/**
 * Display-only name for an approval card: the media-root-relative name.
 * approvalCard runs with input only (no orgId), so it cannot containment-check;
 * that is enforced in execute(). A relative path is shown normalised, an
 * absolute path under the media root is shown relative to its org dir, and
 * anything else collapses to its basename so a card never leaks a raw path.
 */
function cardFileName(p) {
  if (!p || typeof p !== 'string') return 'unknown file'
  const base = path.basename(p)
  if (path.isAbsolute(p)) {
    const rel = path.relative(MEDIA_ROOT, p)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return base
    const parts = rel.split(path.sep)
    return parts.length > 1 ? parts.slice(1).join('/') : base
  }
  const norm = path.normalize(p)
  if (norm.startsWith('..') || path.isAbsolute(norm)) return base
  return norm.split(path.sep).join('/')
}

const clip = (v, n) => String(v ?? '').slice(0, n)

// ---------------------------------------------------------------------------
// YT-O-2: credential lifecycle.
//
// Google access tokens live ~1h. A pasted token carries no expiry, so the
// old "return untouched when expires_at is absent" rule meant a refresh was
// never attempted and the credential died within the hour with a valid
// refresh_token sitting unused beside it. Now:
//   - expires_at absent OR within 120s of now -> refresh (absence = a
//     never-refreshed pasted token; refreshing learns the real expiry).
//   - success updates the creds object IN PLACE (the bridge pool holds this
//     same object, so the pooled instance never serves the stale token) and
//     writes access_token + expires_at back to the vault through the
//     internal credential-fields endpoint. A failed write-back logs and
//     continues: it must never fail the user's call.
//   - a 401 from any YouTube call refreshes once and retries once.
// ---------------------------------------------------------------------------

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const REFRESH_SKEW_MS = 120 * 1000

let _now = () => Date.now()
/** Test seam: inject the clock. Pass nothing to restore the real clock. */
function __setNowForTesting(fn) { _now = typeof fn === 'function' ? fn : () => Date.now() }

const _refreshInFlight = new Map()

/**
 * The bridge tags the credentials object with a NON-ENUMERABLE
 * __credentialRef = { id, orgId } (bridge.js activateConnector), so the
 * connector can address the vault row for write-back without the ids ever
 * appearing in spreads, JSON or logs.
 */
function credentialRef(creds) {
  const ref = creds && creds.__credentialRef
  return ref && ref.id && ref.orgId ? ref : null
}

function authApiBase() {
  return `http://${process.env.AUTH_HOST || 'auth'}:${process.env.AUTH_PORT || '3101'}/api`
}

async function writeBackCredentialFields(creds, fields) {
  const ref = credentialRef(creds)
  if (!ref) {
    console.warn('[YouTube] token refreshed but no credential reference available; not persisted to vault')
    return { written: false, reason: 'no_credential_ref' }
  }
  try {
    const { buildInternalServiceHeaders } = require('../../internalServiceHeaders')
    const url = `${authApiBase()}/setup/internal/credential-fields/${encodeURIComponent(ref.id)}?org_id=${encodeURIComponent(ref.orgId)}`
    const resp = await fetch(url, {
      method: 'PATCH',
      headers: buildInternalServiceHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ fields }),
      signal: AbortSignal.timeout(15000),
    })
    if (resp.ok) return { written: true }
    console.warn(`[YouTube] vault write-back of refreshed token failed (HTTP ${resp.status}); continuing with in-memory token`)
    return { written: false, reason: `write_back_failed_${resp.status}` }
  } catch (err) {
    console.warn(`[YouTube] vault write-back of refreshed token failed (${err.message}); continuing with in-memory token`)
    return { written: false, reason: 'write_back_request_failed' }
  }
}

function canRefresh(creds) {
  return Boolean(creds && creds.refresh_token && creds.client_id && creds.client_secret)
}

async function doRefresh(creds) {
  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(READ_TIMEOUT),
  })

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    let parsed = null
    try { parsed = JSON.parse(body) } catch {}
    if (parsed?.error === 'invalid_grant') {
      throw new Error(
        'YouTube refresh token was revoked or has expired (invalid_grant). Re-authorise the YouTube credential in Vault. '
        + 'Note: Google OAuth apps in TESTING mode issue refresh tokens that expire after 7 days; publish the app to avoid this.'
      )
    }
    throw new Error(`YouTube token refresh failed (${resp.status}): ${body.slice(0, 300)}`)
  }

  const data = await resp.json()
  if (!data.access_token) throw new Error('YouTube token refresh returned no access_token.')
  creds.access_token = data.access_token
  creds.expires_at = _now() + (data.expires_in || 3600) * 1000
  const fields = { access_token: creds.access_token, expires_at: creds.expires_at }
  if (data.refresh_token && data.refresh_token !== creds.refresh_token) {
    creds.refresh_token = data.refresh_token
    fields.refresh_token = data.refresh_token
  }
  await writeBackCredentialFields(creds, fields)
  return creds
}

async function refreshTokenIfNeeded(creds, { force = false } = {}) {
  const fresh = creds.expires_at && _now() < Number(creds.expires_at) - REFRESH_SKEW_MS
  if (!force && fresh) return creds
  if (!canRefresh(creds)) {
    // Nothing to refresh with: proceed with the token as given, the 401 path
    // will say honestly that re-authorisation is needed.
    return creds
  }
  // Single-flight per refresh token: concurrent calls share one refresh.
  const key = creds.refresh_token
  let p = _refreshInFlight.get(key)
  if (!p) {
    p = doRefresh(creds).finally(() => _refreshInFlight.delete(key))
    _refreshInFlight.set(key, p)
  }
  await p
  return creds
}

/**
 * fetch with the Bearer token; on a 401, refresh once and retry once. A
 * second 401 (or a 401 with nothing to refresh with) surfaces through
 * handleYouTubeError naming re-authorisation. init.signal is shared across
 * the retry, so the caller's timeout bounds both attempts.
 */
async function authedFetch(creds, url, init = {}) {
  const send = () => fetch(url, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${creds.access_token}` },
  })
  let resp = await send()
  if (resp.status === 401 && canRefresh(creds)) {
    await refreshTokenIfNeeded(creds, { force: true })
    resp = await send()
  }
  return resp
}

function handleYouTubeError(status, body) {
  let parsed = null
  try { parsed = JSON.parse(body) } catch {}
  const reason = parsed?.error?.errors?.[0]?.reason || ''

  if (status === 401) {
    throw new Error('YouTube OAuth token expired or revoked (a refresh was attempted where possible). Please re-authorise the YouTube credential in Vault.')
  }
  if (status === 403 && reason === 'quotaExceeded') {
    throw new Error('YouTube API quota exceeded. Quota resets at midnight Pacific Time.')
  }
  if (status === 403) {
    throw new Error('Insufficient permissions. Check YouTube API scopes.')
  }
  if (status === 404) {
    throw new Error('Video/playlist not found. Check the ID.')
  }
  if (status === 429) {
    throw new Error('Rate limited by YouTube. Try again in a moment.')
  }
  throw new Error(`YouTube API ${status}: ${body.slice(0, 300)}`)
}

async function youtubeFetch(urlPath, credentials, options = {}) {
  const creds = await refreshTokenIfNeeded(credentials)
  const timeout = options.timeout || READ_TIMEOUT
  const url = urlPath.startsWith('http') ? urlPath : `${YOUTUBE_API}${urlPath}`

  const headers = {
    'Accept': 'application/json',
    ...(options.headers || {}),
  }
  if (options.body && !options.headers?.['Content-Type'] && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json'
  }

  const resp = await authedFetch(creds, url, {
    ...options,
    headers,
    signal: AbortSignal.timeout(timeout),
  })

  if (!resp.ok) {
    const body = await resp.text().catch(() => '')
    handleYouTubeError(resp.status, body)
  }

  const text = await resp.text()
  return text ? JSON.parse(text) : null
}

function getTools(credentials) {
  return [
    {
      name: 'get_channel',
      description: 'Get YouTube channel details and statistics. Defaults to the authenticated channel.',
      input_schema: {
        type: 'object',
        properties: {
          channel_id: { type: 'string', description: 'Channel ID (optional, defaults to authenticated channel)' },
        },
        required: [],
      },
      execute: async (input, creds) => {
        const params = new URLSearchParams({ part: 'snippet,statistics,contentDetails' })
        if (input.channel_id) {
          params.set('id', input.channel_id)
        } else {
          params.set('mine', 'true')
        }

        const result = await youtubeFetch(`/channels?${params}`, creds)
        const ch = result?.items?.[0]
        if (!ch) throw new Error('No channel found.')

        return {
          success: true,
          channel_id: ch.id,
          title: ch.snippet?.title || null,
          description: ch.snippet?.description || null,
          subscriber_count: ch.statistics?.subscriberCount || '0',
          video_count: ch.statistics?.videoCount || '0',
          view_count: ch.statistics?.viewCount || '0',
          thumbnail_url: ch.snippet?.thumbnails?.default?.url || null,
          uploads_playlist_id: ch.contentDetails?.relatedPlaylists?.uploads || null,
          published_at: ch.snippet?.publishedAt || null,
        }
      },
    },

    {
      name: 'list_videos',
      description: 'List videos from the authenticated channel with statistics.',
      input_schema: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'Number of videos to return (max 50, default 20)' },
          page_token: { type: 'string', description: 'Pagination token from previous response' },
        },
        required: [],
      },
      execute: async (input, creds) => {
        const count = Math.min(input.count || 20, 50)

        // Step 1: Get uploads playlist ID
        const channelResult = await youtubeFetch(
          `/channels?part=contentDetails&mine=true`,
          creds
        )
        const uploadsPlaylistId = channelResult?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads
        if (!uploadsPlaylistId) throw new Error('Could not find uploads playlist for channel.')

        // Step 2: Get playlist items
        const playlistParams = new URLSearchParams({
          part: 'snippet,contentDetails',
          playlistId: uploadsPlaylistId,
          maxResults: String(count),
        })
        if (input.page_token) playlistParams.set('pageToken', input.page_token)

        const playlistResult = await youtubeFetch(`/playlistItems?${playlistParams}`, creds)
        const items = playlistResult?.items || []
        if (items.length === 0) {
          return { success: true, videos: [], next_page_token: null, total_results: 0 }
        }

        // Step 3: Batch fetch video stats
        const videoIds = items.map(i => i.contentDetails?.videoId).filter(Boolean)
        const statsResult = await youtubeFetch(
          `/videos?part=statistics,status&id=${videoIds.join(',')}`,
          creds
        )
        const statsMap = {}
        for (const v of (statsResult?.items || [])) {
          statsMap[v.id] = v
        }

        const videos = items.map(item => {
          const videoId = item.contentDetails?.videoId
          const stats = statsMap[videoId]
          return {
            video_id: videoId,
            title: item.snippet?.title || null,
            description: (item.snippet?.description || '').slice(0, 500),
            published_at: item.snippet?.publishedAt || null,
            thumbnail_url: item.snippet?.thumbnails?.default?.url || null,
            view_count: stats?.statistics?.viewCount || '0',
            like_count: stats?.statistics?.likeCount || '0',
            comment_count: stats?.statistics?.commentCount || '0',
            privacy_status: stats?.status?.privacyStatus || null,
          }
        })

        return {
          success: true,
          videos,
          next_page_token: playlistResult?.nextPageToken || null,
          total_results: playlistResult?.pageInfo?.totalResults || videos.length,
        }
      },
    },

    {
      name: 'get_video',
      description: 'Get full details and statistics for a single YouTube video.',
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'YouTube video ID' },
        },
        required: ['video_id'],
      },
      execute: async (input, creds) => {
        const { video_id } = input
        if (!video_id) throw new Error('video_id is required.')

        const result = await youtubeFetch(
          `/videos?part=snippet,statistics,status,contentDetails&id=${encodeURIComponent(video_id)}`,
          creds
        )
        const v = result?.items?.[0]
        if (!v) throw new Error('Video/playlist not found. Check the ID.')

        return {
          success: true,
          video_id: v.id,
          title: v.snippet?.title || null,
          description: v.snippet?.description || null,
          tags: v.snippet?.tags || [],
          category_id: v.snippet?.categoryId || null,
          published_at: v.snippet?.publishedAt || null,
          privacy_status: v.status?.privacyStatus || null,
          duration: v.contentDetails?.duration || null,
          definition: v.contentDetails?.definition || null,
          view_count: v.statistics?.viewCount || '0',
          like_count: v.statistics?.likeCount || '0',
          comment_count: v.statistics?.commentCount || '0',
          thumbnail_url: v.snippet?.thumbnails?.default?.url || null,
          url: `https://www.youtube.com/watch?v=${v.id}`,
        }
      },
    },

    {
      name: 'upload_video',
      description: 'Upload a video to YouTube using resumable upload from a file under the org media root. Files a human approval request; the upload happens only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube video upload awaiting approval',
        bodyMd: `**Upload to YouTube** (${input.privacy_status || 'private'})\n\n**Title:** ${clip(input.title || 'untitled', 100)}\n\n**Description:** ${clip(input.description, 300) || '(none)'}\n\n**File:** ${cardFileName(input.file_path)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'upload_video', title: input.title || null, description: clip(input.description, 300), privacy_status: input.privacy_status || 'private', file: cardFileName(input.file_path) },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the video file, relative to the org media root (.mp4, .mov, .webm, .avi, .mkv; max 256MB)' },
          title: { type: 'string', description: 'Video title (max 100 characters)' },
          description: { type: 'string', description: 'Video description (optional)' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags (optional)' },
          category_id: { type: 'string', description: 'YouTube category ID (optional, default "22" for People & Blogs)' },
          privacy_status: { type: 'string', enum: ['public', 'unlisted', 'private'], description: 'Privacy status (default: private)' },
        },
        required: ['file_path', 'title'],
      },
      execute: async (input, creds, ctx) => {
        const {
          file_path: filePath,
          title,
          description = '',
          tags = [],
          category_id = '22',
          privacy_status = 'private',
        } = input

        const resolved = resolveOrThrow('upload_video', ctx, filePath, {
          label: 'video', extLabel: 'video', extensions: ALLOWED_VIDEO_EXTENSIONS, maxBytes: MAX_VIDEO_SIZE,
        })
        const safePath = resolved.absolutePath
        const stat = { size: resolved.size }

        const updatedCreds = await refreshTokenIfNeeded(creds)

        // Step 1: Initiate resumable upload — POST metadata to get upload URI
        const metadata = {
          snippet: {
            title,
            description,
            tags,
            categoryId: category_id,
          },
          status: {
            privacyStatus: privacy_status,
          },
        }

        const initResp = await authedFetch(
          updatedCreds,
          `${YOUTUBE_UPLOAD_API}/videos?uploadType=resumable&part=snippet,status`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=UTF-8',
              'X-Upload-Content-Length': String(stat.size),
              'X-Upload-Content-Type': 'video/*',
            },
            body: JSON.stringify(metadata),
            signal: AbortSignal.timeout(READ_TIMEOUT),
          }
        )

        if (!initResp.ok) {
          const body = await initResp.text().catch(() => '')
          handleYouTubeError(initResp.status, body)
        }

        const uploadUri = initResp.headers.get('location')
        if (!uploadUri) {
          throw new Error('YouTube did not return a resumable upload URI.')
        }

        // Step 2: Upload file bytes
        const fileBuffer = fs.readFileSync(safePath)
        const uploadResp = await fetch(uploadUri, {
          method: 'PUT',
          headers: {
            'Content-Type': 'video/*',
            'Content-Length': String(stat.size),
          },
          body: fileBuffer,
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT),
        })

        if (!uploadResp.ok) {
          const body = await uploadResp.text().catch(() => '')
          handleYouTubeError(uploadResp.status, body)
        }

        const video = await uploadResp.json()

        return {
          success: true,
          video_id: video.id,
          title: video.snippet?.title || title,
          privacy_status: video.status?.privacyStatus || privacy_status,
          url: `https://www.youtube.com/watch?v=${video.id}`,
          upload_status: video.status?.uploadStatus || 'uploaded',
        }
      },
    },

    {
      name: 'update_video',
      description: 'Update a YouTube video title, description, tags, category, or privacy status. Files a human approval request; the update happens only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube video update awaiting approval',
        bodyMd: `**Update YouTube video** ${clip(input.video_id, 40)}\n\n**Title:** ${input.title !== undefined ? clip(input.title, 100) : '(unchanged)'}\n\n**Description:** ${input.description !== undefined ? clip(input.description, 300) : '(unchanged)'}\n\n**Privacy:** ${input.privacy_status || '(unchanged)'}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'update_video', video_id: input.video_id || null, title: input.title ?? null, description: input.description !== undefined ? clip(input.description, 300) : null, privacy_status: input.privacy_status || null },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'YouTube video ID' },
          title: { type: 'string', description: 'New title (optional)' },
          description: { type: 'string', description: 'New description (optional)' },
          tags: { type: 'array', items: { type: 'string' }, description: 'New tags (optional)' },
          category_id: { type: 'string', description: 'New category ID (optional)' },
          privacy_status: { type: 'string', enum: ['public', 'unlisted', 'private'], description: 'New privacy status (optional)' },
        },
        required: ['video_id'],
      },
      execute: async (input, creds) => {
        const { video_id, title, description, tags, category_id, privacy_status } = input
        if (!video_id) throw new Error('video_id is required.')

        // YouTube requires the full snippet on update, so fetch current first
        const current = await youtubeFetch(
          `/videos?part=snippet,status&id=${encodeURIComponent(video_id)}`,
          creds
        )
        const existing = current?.items?.[0]
        if (!existing) throw new Error('Video/playlist not found. Check the ID.')

        const updatedFields = []
        const snippet = { ...existing.snippet }
        const status = { ...existing.status }

        if (title !== undefined) { snippet.title = title; updatedFields.push('title') }
        if (description !== undefined) { snippet.description = description; updatedFields.push('description') }
        if (tags !== undefined) { snippet.tags = tags; updatedFields.push('tags') }
        if (category_id !== undefined) { snippet.categoryId = category_id; updatedFields.push('category_id') }
        if (privacy_status !== undefined) { status.privacyStatus = privacy_status; updatedFields.push('privacy_status') }

        if (updatedFields.length === 0) {
          throw new Error('No fields to update. Provide at least one of: title, description, tags, category_id, privacy_status.')
        }

        const body = {
          id: video_id,
          snippet: {
            title: snippet.title,
            description: snippet.description,
            tags: snippet.tags,
            categoryId: snippet.categoryId,
          },
          status: {
            privacyStatus: status.privacyStatus,
          },
        }

        const result = await youtubeFetch(`/videos?part=snippet,status`, creds, {
          method: 'PUT',
          body: JSON.stringify(body),
        })

        return {
          success: true,
          video_id: result?.id || video_id,
          title: result?.snippet?.title || snippet.title,
          privacy_status: result?.status?.privacyStatus || status.privacyStatus,
          updated_fields: updatedFields,
        }
      },
    },

    {
      name: 'set_thumbnail',
      description: 'Set a custom thumbnail for a YouTube video from an image file under the org media root. Files a human approval request; it is applied only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube thumbnail awaiting approval',
        bodyMd: `**Set YouTube thumbnail** for video ${clip(input.video_id, 40)}\n\n**File:** ${cardFileName(input.image_path)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'set_thumbnail', video_id: input.video_id || null, file: cardFileName(input.image_path) },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'YouTube video ID' },
          image_path: { type: 'string', description: 'Path to the thumbnail image, relative to the org media root (.jpg, .jpeg, .png; max 2MB). The parameter is image_path, not file_path.' },
        },
        required: ['video_id', 'image_path'],
      },
      execute: async (input, creds, ctx) => {
        const { video_id, image_path } = input
        if (!video_id) throw new Error('video_id is required.')
        if (!image_path) throw new Error('image_path is required (the thumbnail tool takes image_path, a path relative to the org media root).')

        const resolved = resolveOrThrow('set_thumbnail', ctx, image_path, {
          label: 'image', extLabel: 'image', extensions: ALLOWED_THUMBNAIL_EXTENSIONS, maxBytes: MAX_THUMBNAIL_SIZE,
        })
        const safePath = resolved.absolutePath
        const ext = resolved.ext
        const stat = { size: resolved.size }

        const updatedCreds = await refreshTokenIfNeeded(creds)
        const contentType = ext === '.png' ? 'image/png' : 'image/jpeg'
        const imageBuffer = fs.readFileSync(safePath)

        const resp = await authedFetch(
          updatedCreds,
          `${YOUTUBE_UPLOAD_API}/thumbnails/set?videoId=${encodeURIComponent(video_id)}`,
          {
            method: 'POST',
            headers: {
              'Content-Type': contentType,
              'Content-Length': String(stat.size),
            },
            body: imageBuffer,
            signal: AbortSignal.timeout(READ_TIMEOUT),
          }
        )

        if (!resp.ok) {
          const body = await resp.text().catch(() => '')
          handleYouTubeError(resp.status, body)
        }

        const result = await resp.json()
        const thumbnailUrl = result?.items?.[0]?.default?.url
          || result?.items?.[0]?.medium?.url
          || null

        return {
          success: true,
          video_id,
          thumbnail_url: thumbnailUrl,
        }
      },
    },

    {
      name: 'list_playlists',
      description: 'List playlists for the authenticated YouTube channel.',
      input_schema: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'Number of playlists to return (max 50, default 25)' },
        },
        required: [],
      },
      execute: async (input, creds) => {
        const count = Math.min(input.count || 25, 50)

        const result = await youtubeFetch(
          `/playlists?part=snippet,contentDetails&mine=true&maxResults=${count}`,
          creds
        )

        const playlists = (result?.items || []).map(p => ({
          playlist_id: p.id,
          title: p.snippet?.title || null,
          description: (p.snippet?.description || '').slice(0, 500),
          item_count: p.contentDetails?.itemCount || 0,
          thumbnail_url: p.snippet?.thumbnails?.default?.url || null,
          published_at: p.snippet?.publishedAt || null,
        }))

        return {
          success: true,
          playlists,
        }
      },
    },

    {
      name: 'add_to_playlist',
      description: 'Add a video to a YouTube playlist. Files a human approval request; it is added only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube playlist add awaiting approval',
        bodyMd: `**Add to YouTube playlist**\n\n**Video:** ${clip(input.video_id, 40)}\n\n**Playlist:** ${clip(input.playlist_id, 60)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'add_to_playlist', video_id: input.video_id || null, playlist_id: input.playlist_id || null },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          playlist_id: { type: 'string', description: 'YouTube playlist ID' },
          video_id: { type: 'string', description: 'YouTube video ID to add' },
          position: { type: 'number', description: 'Position in playlist (0-based, optional — appends to end if omitted)' },
        },
        required: ['playlist_id', 'video_id'],
      },
      execute: async (input, creds) => {
        const { playlist_id, video_id, position } = input
        if (!playlist_id) throw new Error('playlist_id is required.')
        if (!video_id) throw new Error('video_id is required.')

        const body = {
          snippet: {
            playlistId: playlist_id,
            resourceId: {
              kind: 'youtube#video',
              videoId: video_id,
            },
          },
        }

        if (position !== undefined && position !== null) {
          body.snippet.position = position
        }

        const result = await youtubeFetch(`/playlistItems?part=snippet`, creds, {
          method: 'POST',
          body: JSON.stringify(body),
        })

        return {
          success: true,
          playlist_item_id: result?.id || null,
          playlist_id,
          video_id,
          position: result?.snippet?.position ?? position ?? null,
        }
      },
    },

    {
      name: 'get_analytics',
      description: 'Get YouTube Analytics data for the channel or a specific video. Returns views, watch time, and subscriber metrics.',
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'Video ID to filter analytics (optional — channel-level if omitted)' },
          start_date: { type: 'string', description: 'Start date in YYYY-MM-DD format (default: 28 days ago)' },
          end_date: { type: 'string', description: 'End date in YYYY-MM-DD format (default: today)' },
          metrics: { type: 'string', description: 'Comma-separated metrics (default: views,estimatedMinutesWatched,averageViewDuration,likes,subscribersGained). Results are keyed by metric name.' },
        },
        required: [],
      },
      execute: async (input, creds) => {
        const updatedCreds = await refreshTokenIfNeeded(creds)

        const now = new Date()
        const twentyEightDaysAgo = new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000)
        const endDate = input.end_date || now.toISOString().split('T')[0]
        const startDate = input.start_date || twentyEightDaysAgo.toISOString().split('T')[0]
        const requested = String(input.metrics || DEFAULT_ANALYTICS_METRICS)
          .split(',').map(m => m.trim()).filter(Boolean)
        for (const m of requested) {
          if (!/^[A-Za-z]+$/.test(m)) throw new Error(`Invalid metric name "${m.slice(0, 40)}". Metrics are comma-separated YouTube Analytics names such as views,likes.`)
        }
        if (requested.length === 0) throw new Error('metrics must name at least one metric.')
        const metrics = requested.join(',')

        const params = new URLSearchParams({
          ids: 'channel==MINE',
          startDate,
          endDate,
          metrics,
          dimensions: 'day',
        })
        if (input.video_id) {
          params.set('filters', `video==${input.video_id}`)
        }

        const url = `https://youtubeanalytics.googleapis.com/v2/reports?${params}`
        const resp = await authedFetch(updatedCreds, url, {
          headers: {
            'Accept': 'application/json',
          },
          signal: AbortSignal.timeout(READ_TIMEOUT),
        })

        if (!resp.ok) {
          const body = await resp.text().catch(() => '')
          handleYouTubeError(resp.status, body)
        }

        const data = await resp.json()
        const rows = data.rows || []

        // Map columns by header NAME, never by fixed index: the API may reorder
        // or omit columns. Fallback (no headers at all): the documented request
        // order, day first then the requested metrics.
        const headerNames = Array.isArray(data.columnHeaders) && data.columnHeaders.length > 0
          ? data.columnHeaders.map(h => h && h.name)
          : ['day', ...requested]
        const colIndex = {}
        headerNames.forEach((name, i) => { if (name && !(name in colIndex)) colIndex[name] = i })
        const metricCols = requested.filter(m => m in colIndex)
        const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

        const sums = Object.fromEntries(metricCols.map(m => [m, 0]))
        const daily = rows.map(row => {
          const entry = { date: 'day' in colIndex ? row[colIndex.day] : null }
          for (const m of metricCols) {
            const v = num(row[colIndex[m]])
            sums[m] += v
            entry[m] = v
          }
          return entry
        })

        const dayCount = rows.length || 1
        // Rate/average metrics are meaned over the days; counts are summed.
        const isMeaned = (m) => /^average|Percentage$|Rate$|^cardClickRate$/.test(m)
        const round2 = (v) => Math.round(v * 100) / 100
        const totals = {}
        for (const m of metricCols) totals[m] = isMeaned(m) ? round2(sums[m] / dayCount) : round2(sums[m])

        return {
          success: true,
          start_date: startDate,
          end_date: endDate,
          video_id: input.video_id || null,
          requested_metrics: requested,
          missing_metrics: requested.filter(m => !(m in colIndex)),
          metrics: totals,
          daily,
        }
      },
    },

    {
      name: 'get_comments',
      description: 'Get comments on a YouTube video with replies.',
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'YouTube video ID' },
          count: { type: 'number', description: 'Number of comments to return (max 100, default 20)' },
          page_token: { type: 'string', description: 'Pagination token from previous response' },
        },
        required: ['video_id'],
      },
      execute: async (input, creds) => {
        const { video_id, page_token } = input
        if (!video_id) throw new Error('video_id is required.')

        const count = Math.min(input.count || 20, 100)
        const params = new URLSearchParams({
          part: 'snippet,replies',
          videoId: video_id,
          maxResults: String(count),
          order: 'time',
        })
        if (page_token) params.set('pageToken', page_token)

        const result = await youtubeFetch(`/commentThreads?${params}`, creds)
        const items = result?.items || []

        const comments = items.map(item => {
          const top = item.snippet?.topLevelComment?.snippet
          const replies = (item.replies?.comments || []).map(r => ({
            comment_id: r.id,
            author: r.snippet?.authorDisplayName || null,
            text: r.snippet?.textDisplay || '',
            published_at: r.snippet?.publishedAt || null,
          }))

          return {
            comment_id: item.id,
            author: top?.authorDisplayName || null,
            author_channel_id: top?.authorChannelId?.value || null,
            text: top?.textDisplay || '',
            published_at: top?.publishedAt || null,
            like_count: top?.likeCount || 0,
            reply_count: item.snippet?.totalReplyCount || 0,
            replies,
          }
        })

        return {
          success: true,
          comments,
          next_page_token: result?.nextPageToken || null,
          total_results: result?.pageInfo?.totalResults || comments.length,
        }
      },
    },

    {
      name: 'reply_comment',
      description: 'Reply to a comment on a YouTube video. Files a human approval request; the reply is posted only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube comment reply awaiting approval',
        bodyMd: `**Reply to YouTube comment** ${clip(input.parent_id, 60)}\n\n**Reply:** ${clip(input.text, 500)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'reply_comment', comment_id: input.parent_id || null, text: clip(input.text, 500) },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          parent_id: { type: 'string', description: 'Comment thread ID to reply to' },
          text: { type: 'string', description: 'Reply text' },
        },
        required: ['parent_id', 'text'],
      },
      execute: async (input, creds) => {
        const { parent_id, text } = input
        if (!parent_id) throw new Error('parent_id is required.')
        if (!text) throw new Error('text is required.')

        const body = {
          snippet: {
            parentId: parent_id,
            textOriginal: text,
          },
        }

        const result = await youtubeFetch(`/comments?part=snippet`, creds, {
          method: 'POST',
          body: JSON.stringify(body),
        })

        return {
          success: true,
          comment_id: result?.id || null,
          parent_id,
          text_length: text.length,
        }
      },
    },

    {
      name: 'moderate_comment',
      description: 'Set moderation status on a YouTube comment. Files a human approval request; the action happens only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube comment moderation awaiting approval',
        bodyMd: `**Moderate YouTube comment** ${clip(input.comment_id, 60)}\n\n**Action:** ${clip(input.status, 30)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'moderate_comment', comment_id: input.comment_id || null, action: input.status || null },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          comment_id: { type: 'string', description: 'Comment ID to moderate' },
          status: { type: 'string', enum: ['published', 'heldForReview', 'rejected'], description: 'New moderation status' },
        },
        required: ['comment_id', 'status'],
      },
      execute: async (input, creds) => {
        const { comment_id, status } = input
        if (!comment_id) throw new Error('comment_id is required.')
        if (!status) throw new Error('status is required.')

        const allowedStatuses = ['published', 'heldForReview', 'rejected']
        if (!allowedStatuses.includes(status)) {
          throw new Error(`Invalid status "${status}". Allowed: ${allowedStatuses.join(', ')}`)
        }

        await youtubeFetch(
          `/comments/setModerationStatus?id=${encodeURIComponent(comment_id)}&moderationStatus=${encodeURIComponent(status)}`,
          creds,
          { method: 'POST' }
        )

        return {
          success: true,
          comment_id,
          new_status: status,
        }
      },
    },

    {
      name: 'upload_captions',
      description: 'Upload captions/subtitles for a YouTube video (.srt or .vtt) from a file under the org media root. Files a human approval request; the upload happens only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube captions awaiting approval',
        bodyMd: `**Upload YouTube captions** (${clip(input.language, 20)}) for video ${clip(input.video_id, 40)}\n\n**File:** ${cardFileName(input.file_path)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'upload_captions', video_id: input.video_id || null, language: input.language || null, file: cardFileName(input.file_path) },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'YouTube video ID' },
          language: { type: 'string', description: 'Caption language code (e.g. "en", "fr", "de")' },
          name: { type: 'string', description: 'Caption track name (optional, defaults to language code)' },
          file_path: { type: 'string', description: 'Path to the caption file, relative to the org media root (.srt or .vtt; max 1MB)' },
        },
        required: ['video_id', 'language', 'file_path'],
      },
      execute: async (input, creds, ctx) => {
        const { video_id, language, file_path: filePath } = input
        if (!video_id) throw new Error('video_id is required.')
        if (!language) throw new Error('language is required.')
        if (!filePath) throw new Error('file_path is required.')

        const resolved = resolveOrThrow('upload_captions', ctx, filePath, {
          label: 'caption', extLabel: 'caption', extensions: ALLOWED_CAPTION_EXTENSIONS, maxBytes: MAX_CAPTION_SIZE,
        })
        const safePath = resolved.absolutePath
        const ext = resolved.ext

        const updatedCreds = await refreshTokenIfNeeded(creds)
        const captionName = input.name || language

        const metadata = {
          snippet: {
            videoId: video_id,
            language,
            name: captionName,
            isDraft: false,
          },
        }

        // Step 1: Initiate resumable upload
        const stat = { size: resolved.size }
        const contentType = ext === '.vtt' ? 'text/vtt' : 'application/x-subrip'

        const initResp = await authedFetch(
          updatedCreds,
          `${YOUTUBE_UPLOAD_API}/captions?uploadType=resumable&part=snippet`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=UTF-8',
              'X-Upload-Content-Length': String(stat.size),
              'X-Upload-Content-Type': contentType,
            },
            body: JSON.stringify(metadata),
            signal: AbortSignal.timeout(READ_TIMEOUT),
          }
        )

        if (!initResp.ok) {
          const body = await initResp.text().catch(() => '')
          handleYouTubeError(initResp.status, body)
        }

        const uploadUri = initResp.headers.get('location')
        if (!uploadUri) {
          throw new Error('YouTube did not return a resumable upload URI.')
        }

        // Step 2: Upload caption file
        const fileBuffer = fs.readFileSync(safePath)
        const uploadResp = await fetch(uploadUri, {
          method: 'PUT',
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(stat.size),
          },
          body: fileBuffer,
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT),
        })

        if (!uploadResp.ok) {
          const body = await uploadResp.text().catch(() => '')
          handleYouTubeError(uploadResp.status, body)
        }

        const result = await uploadResp.json()

        return {
          success: true,
          caption_id: result?.id || null,
          video_id,
          language,
        }
      },
    },

    {
      name: 'schedule_video',
      description: 'Schedule a YouTube video for future publication. Files a human approval request; it is scheduled only after an approver says yes.',
      requiresApproval: true,
      approvalCard: (input) => ({
        title: 'YouTube schedule awaiting approval',
        bodyMd: `**Schedule YouTube video** ${clip(input.video_id, 40)}\n\n**Publish at:** ${clip(input.publish_at, 40)}`,
        payloadExtra: {
          source: 'youtube-plugin',
          card: { kind: 'schedule_video', video_id: input.video_id || null, publish_at: input.publish_at || null },
        },
      }),
      input_schema: {
        type: 'object',
        properties: {
          video_id: { type: 'string', description: 'YouTube video ID' },
          publish_at: { type: 'string', description: 'Scheduled publish time as ISO 8601 datetime (e.g. "2026-04-01T15:00:00Z")' },
        },
        required: ['video_id', 'publish_at'],
      },
      execute: async (input, creds) => {
        const { video_id, publish_at } = input
        if (!video_id) throw new Error('video_id is required.')
        if (!publish_at) throw new Error('publish_at is required.')

        // Fetch current video to get existing status
        const current = await youtubeFetch(
          `/videos?part=status&id=${encodeURIComponent(video_id)}`,
          creds
        )
        const existing = current?.items?.[0]
        if (!existing) throw new Error('Video/playlist not found. Check the ID.')

        // YouTube requires video to be private when scheduling
        const body = {
          id: video_id,
          status: {
            privacyStatus: 'private',
            publishAt: publish_at,
          },
        }

        const result = await youtubeFetch(`/videos?part=status`, creds, {
          method: 'PUT',
          body: JSON.stringify(body),
        })

        return {
          success: true,
          video_id: result?.id || video_id,
          scheduled_at: result?.status?.publishAt || publish_at,
          privacy_status: result?.status?.privacyStatus || 'private',
        }
      },
    },
  ]
}

module.exports = {
  getTools,
  __setNowForTesting,
  resolveOrgMediaPath,
  __setMediaRootForTesting,
  __resetMediaRootForTesting,
  __setDefaultOrgForTesting,
  MAX_VIDEO_SIZE,
  MAX_THUMBNAIL_SIZE,
  MAX_CAPTION_SIZE,
}
