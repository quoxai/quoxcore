/**
 * YouTubeView — YouTube plugin dashboard. YT-O-5b, mirrors TikTokView /
 * LinkedInView.
 *
 * License-gated with six tabs: Dashboard, Upload, Activity, Health, About,
 * YouTube Agent. Uses pluginConfigStorage for org-scoped config; a wizard
 * save re-reads config through state (configVersion), never a page reload,
 * which would race the debounced server sync.
 */

import { useState, useCallback, useMemo, Component } from 'react'
import { usePluginLicenseDiagnosis } from '../../hooks/usePluginLicensed'
import PluginLicenseNotice from '../../components/plugins/PluginLicenseNotice'
import { getPluginConfig, savePluginConfig } from '../../services/pluginConfigStorage'
import { useYouTubeData } from '../../hooks/useYouTubeData'
import ChannelOverviewPanel from '../../components/youtube/ChannelOverviewPanel'
import VideoListPanel from '../../components/youtube/VideoListPanel'
import UploadPanel from '../../components/youtube/UploadPanel'
import AnalyticsPanel from '../../components/youtube/AnalyticsPanel'
import CommentPanel from '../../components/youtube/CommentPanel'
import AccountHealthPanel from '../../components/youtube/AccountHealthPanel'
import GovernedActivityPanel from '../../components/shared/GovernedActivityPanel'
import { activityToRows } from '../../components/youtube/activityRows'
import { YouTubeChatSidebar } from '../../components/youtube/YouTubeChatSidebar'
import YouTubeSetupWizard from '../../components/youtube/YouTubeSetupWizard'
import './YouTubeView.css'

// YouTube icon — play button in rounded rectangle, explicit fill, no currentColor
const YouTubeIcon = ({ size = 22 }) => (
  <svg viewBox="0 0 24 24" fill="none" style={{ width: size, height: size }}>
    <rect x="2" y="4" width="20" height="16" rx="4" stroke="rgba(255, 0, 0, 0.85)" strokeWidth="1.8"/>
    <path d="M10 8.5v7l6-3.5-6-3.5z" style={{ fill: 'rgba(255, 0, 0, 0.9)' }}/>
  </svg>
)

const TABS = [
  { id: 'dashboard', label: '\u{1F4CA} Dashboard' },
  { id: 'upload', label: '\u2B06 Upload' },
  { id: 'activity', label: '\u{1F4DC} Activity' },
  { id: 'health', label: '\u2695 Health' },
  { id: 'about', label: '\u2139 About' },
  { id: 'chat', label: '\u{1F4AC} YouTube Agent' },
]

// ─── Error Boundary ──────────────────────────────────────────
class YouTubeErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null } }
  static getDerivedStateFromError(error) { return { error } }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 40, color: '#f87171' }}>
          <h2>YouTube Plugin Error</h2>
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: 13, color: '#fbbf24' }}>
            {this.state.error.message}
            {'\n\n'}
            {this.state.error.stack}
          </pre>
        </div>
      )
    }
    return this.props.children
  }
}

// ─── Main View ──────────────────────────────────────────────
function YouTubeViewInner() {
  const diag = usePluginLicenseDiagnosis('youtube')
  const licensed = diag.licensed

  // Plugin config via pluginConfigStorage (org-scoped, server-synced).
  const [configVersion, setConfigVersion] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const config = useMemo(() => getPluginConfig('youtube'), [configVersion])
  // channelId alone still counts: configs saved before setupComplete existed.
  const setupComplete = !!(config?.setupComplete || config?.channelId)
  const defaultPrivacy = config?.defaultPrivacy || 'private'
  const defaultCategory = config?.defaultCategory || '28'

  const [activeTab, setActiveTab] = useState('dashboard')
  const [showChat, setShowChat] = useState(true)
  const [selectedVideo, setSelectedVideo] = useState(null)
  const [commentsLoading, setCommentsLoading] = useState(false)
  const [commentNotice, setCommentNotice] = useState(null)

  const handleSaveConfig = useCallback((newConfig) => {
    savePluginConfig('youtube', newConfig)
    // State-based re-read, NOT window.location.reload().
    setConfigVersion((v) => v + 1)
  }, [])

  const {
    channel,
    videos,
    analytics,
    comments,
    commentsError,
    credentialHealth,
    refreshState,
    activity,
    loading,
    error,
    refreshAll,
    refreshAnalytics,
    refreshActivity,
    loadComments,
    uploadVideo,
    setThumbnail,
    replyComment,
    moderateComment,
  } = useYouTubeData()

  const handleSelectVideo = useCallback(async (video) => {
    setSelectedVideo(video)
    setCommentNotice(null)
    setCommentsLoading(true)
    try {
      await loadComments(video?.id)
    } finally {
      setCommentsLoading(false)
    }
  }, [loadComments])

  const noticeFor = (res, what) => (
    res?.pending
      ? `Filed for approval${res.inboxItemId ? ` - inbox item ${res.inboxItemId}` : ''}. Nothing is ${what} until an approver says yes in HITL Inbox.`
      : null
  )

  const handleReply = useCallback(async (parentId, text) => {
    try {
      const res = await replyComment(parentId, text)
      setCommentNotice(noticeFor(res, 'posted') || 'Reply posted.')
      refreshActivity()
    } catch (err) {
      setCommentNotice(`Reply failed: ${err.message}`)
    }
  }, [replyComment, refreshActivity])

  const handleModerate = useCallback(async (commentId, status) => {
    try {
      const res = await moderateComment(commentId, status)
      setCommentNotice(noticeFor(res, 'changed') || 'Moderation applied.')
      refreshActivity()
    } catch (err) {
      setCommentNotice(`Moderation failed: ${err.message}`)
    }
  }, [moderateComment, refreshActivity])

  const handleUpload = useCallback(async (params) => {
    const res = await uploadVideo(params)
    refreshActivity()
    return res
  }, [uploadVideo, refreshActivity])

  const handleThumbnail = useCallback(async (videoId, imagePath) => {
    const res = await setThumbnail(videoId, imagePath)
    refreshActivity()
    return res
  }, [setThumbnail, refreshActivity])

  const activityRows = useMemo(() => activityToRows(activity), [activity])

  // ─── License gate ─────────────────────────────────
  if (!licensed) {
    return <PluginLicenseNotice diag={diag} displayName="YouTube Publisher" accentColor="#FF0000" />
  }

  // ─── Setup gate ───────────────────────────────────
  if (!setupComplete) {
    return (
      <div className="youtube-view">
        <div className="youtube-view__header">
          <div className="youtube-view__title-row">
            <YouTubeIcon />
            <h2 className="youtube-view__title">YouTube</h2>
          </div>
        </div>
        <YouTubeSetupWizard onComplete={handleSaveConfig} />
      </div>
    )
  }

  const healthPanel = (
    <AccountHealthPanel
      credentialHealth={credentialHealth}
      channel={channel}
      refreshState={refreshState}
      onRefresh={refreshAll}
    />
  )

  // ─── Main dashboard ───────────────────────────────
  return (
    <div className="youtube-view">
      <div className="youtube-view__header">
        <div className="youtube-view__title-row">
          <YouTubeIcon />
          <h2 className="youtube-view__title">YouTube</h2>

          {/* Tab switcher */}
          <div className="youtube-view__tabs">
            {TABS.map((t) => (
              <button
                key={t.id}
                className={`youtube-view__tab ${activeTab === t.id ? 'youtube-view__tab--active' : ''}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          {error && <span className="youtube-view__error">{error}</span>}
        </div>
        <button className="youtube-view__refresh" onClick={refreshAll} disabled={loading}>
          {loading ? 'Refreshing...' : '\u21BB Refresh'}
        </button>
      </div>

      {activeTab === 'dashboard' && (
        <div className="youtube-view__layout">
          <div className={`youtube-view__grid ${showChat ? '' : 'youtube-view__grid--full'}`}>
            <div className="youtube-view__top">
              <ChannelOverviewPanel
                channel={channel}
                loading={loading}
                error={error}
                onRefresh={refreshAll}
              />
            </div>

            <div className="youtube-view__main">
              <div className="youtube-view__left">
                <VideoListPanel
                  videos={videos}
                  loading={loading}
                  error={error}
                  onSelectVideo={handleSelectVideo}
                  onRefresh={refreshAll}
                />
              </div>
              <div className="youtube-view__right">
                <AnalyticsPanel
                  analytics={analytics}
                  loading={loading}
                  error={null}
                  onRefresh={() => refreshAnalytics()}
                  onPeriodChange={(days) => refreshAnalytics(days)}
                />
              </div>
            </div>

            <div className="youtube-view__top">
              <CommentPanel
                videoId={selectedVideo?.id || null}
                comments={comments}
                loading={commentsLoading}
                error={commentsError}
                notice={commentNotice}
                onReply={handleReply}
                onModerate={handleModerate}
                onRefresh={() => loadComments(selectedVideo?.id)}
              />
            </div>
          </div>

          {/* Collapsible chat sidebar on dashboard tab */}
          <div className={`youtube-view__chat-sidebar ${showChat ? '' : 'youtube-view__chat-sidebar--collapsed'}`}>
            <YouTubeChatSidebar
              channel={channel}
              videos={videos}
              credentialHealth={credentialHealth}
              config={config}
            />
          </div>

          <button
            className="youtube-view__chat-toggle"
            onClick={() => setShowChat(v => !v)}
            title={showChat ? 'Hide YouTube Agent' : 'Show YouTube Agent'}
          >
            {showChat ? '\u25A8' : '\u25A7'}
          </button>
        </div>
      )}

      {activeTab === 'upload' && (
        <div className="youtube-view__single" style={{ maxWidth: 720, padding: 16, overflowY: 'auto' }}>
          <UploadPanel
            onUpload={handleUpload}
            onSetThumbnail={handleThumbnail}
            selectedVideo={selectedVideo}
            defaultPrivacy={defaultPrivacy}
            defaultCategory={defaultCategory}
          />
        </div>
      )}

      {activeTab === 'activity' && (
        <div className="youtube-view__single" style={{ maxWidth: 860, padding: 16, overflowY: 'auto' }}>
          <GovernedActivityPanel
            rows={activityRows}
            loading={loading}
            linkLabel="Open on YouTube"
            emptyText="No governed writes yet. Every upload, edit, thumbnail, playlist add, comment reply or moderation, caption upload and schedule lands here with its approval outcome the moment it is drafted."
            brand={{ name: 'YouTube', accent: 'rgba(255, 0, 0, 0.9)' }}
            onRefresh={refreshActivity}
          />
        </div>
      )}

      {activeTab === 'health' && (
        <div className="youtube-view__single" style={{ maxWidth: 720, padding: 16, overflowY: 'auto' }}>
          {healthPanel}
        </div>
      )}

      {activeTab === 'about' && (
        <div className="youtube-view__single" style={{ maxWidth: 720, padding: 16, overflowY: 'auto' }}>
          <div className="yt-panel">
            <div className="yt-panel__header">
              <h3 className="yt-panel__title">About YouTube</h3>
            </div>
            <div className="yt-panel__body" style={{ fontSize: 13, color: 'rgba(255,255,255,0.85)', lineHeight: 1.7 }}>
              <p style={{ marginTop: 0 }}>
                Governed channel management on YouTube's own dedicated vaulted Google OAuth
                credential. Every write files a human approval card in HITL Inbox and runs only
                after an explicit approve; the Activity tab reads that same approval trail, so
                history can never drift from what actually happened.
              </p>
              <p>
                <strong>Works today:</strong> channel, video, playlist and analytics reads;
                comment reads per selected video; approval-gated upload from a file under this
                org's YouTube media root, video metadata edits, custom thumbnails, playlist
                adds, caption uploads and scheduled publish (schedule_video sets a video's
                publishAt); gated comment replies and moderation; the hourly Google access
                token refreshes itself; and the YouTube agent.
              </p>
              <p>
                <strong>Not built yet, honestly:</strong> any scheduling beyond schedule_video's
                single publishAt (no queues or recurring lanes), uploading a file from your
                browser (the file must already sit in the org's YouTube media root), and
                reading comments across the whole channel at once (comments are per video).
                An API key is optional and only serves keyed public reads; every account action
                uses the OAuth credential.
              </p>
              <p>
                <strong>From the terminal:</strong> quox youtube upload / videos / channel /
                analytics / comment (plus thumbnail). Writes file the same approval cards.
              </p>
              <p style={{ marginBottom: 0, color: 'rgba(255,255,255,0.7)' }}>
                Google's quota applies: about 10,000 units a day, and one upload costs about
                1,600. The full maturity map lives in STATUS_AND_LIMITS_YOUTUBE.md.
              </p>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'chat' && (
        <div className="youtube-view__chat-full">
          <YouTubeChatSidebar
            channel={channel}
            videos={videos}
            credentialHealth={credentialHealth}
            config={config}
          />
        </div>
      )}
    </div>
  )
}

export default function YouTubeView() {
  return (
    <YouTubeErrorBoundary>
      <YouTubeViewInner />
    </YouTubeErrorBoundary>
  )
}
