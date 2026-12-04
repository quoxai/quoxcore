/**
 * useYouTubeData — data hook for the YouTube plugin dashboard. YT-O-3,
 * mirrors src/hooks/useTikTokData.js.
 *
 * Everything goes through youtubeClient with the caller's authFetch. The org
 * comes from WorkspaceContext (currentOrg), never from props or storage. A
 * failed read stores null (or an empty list) and an error string, never a
 * fake zero: a panel must be able to tell "0 views" from "could not read".
 *
 * The connector speaks snake_case; the existing panels were written against
 * camelCase. The normalisers below are the one place that mapping lives.
 */

import { useState, useEffect, useCallback } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { useWorkspace } from '../contexts/WorkspaceContext'
import * as youtube from '../services/youtubeClient'

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v))

export function normalizeChannel(r) {
  if (!r) return null
  return {
    id: r.channel_id || null,
    title: r.title || null,
    thumbnail: r.thumbnail_url || null,
    customUrl: r.custom_url || null,
    subscriberCount: num(r.subscriber_count),
    videoCount: num(r.video_count),
    viewCount: num(r.view_count),
  }
}

export function normalizeVideos(r) {
  return (r?.videos || []).map((v) => ({
    id: v.video_id,
    title: v.title || null,
    thumbnail: v.thumbnail_url || null,
    publishedAt: v.published_at || null,
    viewCount: num(v.view_count),
    likeCount: num(v.like_count),
    commentCount: num(v.comment_count),
    privacyStatus: v.privacy_status || null,
  }))
}

export function normalizeAnalytics(r) {
  if (!r) return null
  const m = r.metrics || {}
  return {
    totalViews: m.views ?? null,
    watchTimeMinutes: m.estimatedMinutesWatched ?? null,
    avgDurationSeconds: m.averageViewDuration ?? null,
    subscribersGained: m.subscribersGained ?? null,
    dailyViews: (r.daily || []).map((d) => ({ date: d.date, views: d.views ?? 0 })),
    missingMetrics: r.missing_metrics || [],
  }
}

export function normalizeComments(r) {
  return (r?.comments || []).map((c) => ({
    id: c.comment_id,
    authorName: c.author || null,
    text: c.text || '',
    publishedAt: c.published_at || null,
    likeCount: c.like_count || 0,
    replyCount: c.reply_count || 0,
  }))
}

const ANALYTICS_METRICS = ['views', 'estimatedMinutesWatched', 'averageViewDuration', 'subscribersGained']

export function useYouTubeData() {
  const { authFetch } = useAuth()
  const { currentOrg } = useWorkspace()
  const quoxOrgId = currentOrg?.id
  const [channel, setChannel] = useState(null)
  const [videos, setVideos] = useState([])
  const [analytics, setAnalytics] = useState(null)
  const [comments, setComments] = useState([])
  const [commentsVideoId, setCommentsVideoId] = useState(null)
  const [credentialHealth, setCredentialHealth] = useState(null)
  const [refreshState, setRefreshState] = useState(null)
  const [activity, setActivity] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [commentsError, setCommentsError] = useState(null)

  const checkHealth = useCallback(async () => {
    const health = await youtube.checkCredentialHealth(authFetch)
    setCredentialHealth(health)
    return health
  }, [authFetch])

  const refreshChannel = useCallback(async () => {
    try {
      setChannel(normalizeChannel(await youtube.getChannel(authFetch)))
    } catch (err) {
      console.warn('[YouTube] Failed to load channel:', err.message)
      setChannel(null)
      setError(err.message)
    }
  }, [authFetch])

  const refreshVideos = useCallback(async () => {
    try {
      setVideos(normalizeVideos(await youtube.listVideos(authFetch, 20)))
    } catch (err) {
      console.warn('[YouTube] Failed to load videos:', err.message)
      setVideos([])
    }
  }, [authFetch])

  const refreshAnalytics = useCallback(async (days = 28) => {
    try {
      const end = new Date()
      const start = new Date()
      start.setDate(start.getDate() - days)
      const result = await youtube.getAnalytics(authFetch, {
        startDate: start.toISOString().slice(0, 10),
        endDate: end.toISOString().slice(0, 10),
        metrics: ANALYTICS_METRICS,
      })
      setAnalytics(normalizeAnalytics(result))
    } catch (err) {
      console.warn('[YouTube] Failed to load analytics:', err.message)
      setAnalytics(null)
    }
  }, [authFetch])

  /** Comments are per video. No video id means nothing to read, never the channel id. */
  const loadComments = useCallback(async (videoId) => {
    setCommentsVideoId(videoId || null)
    setCommentsError(null)
    if (!videoId) {
      setComments([])
      return
    }
    try {
      setComments(normalizeComments(await youtube.getComments(authFetch, videoId, 30)))
    } catch (err) {
      console.warn('[YouTube] Failed to load comments:', err.message)
      setComments([])
      setCommentsError(err.message)
    }
  }, [authFetch])

  const refreshRefreshState = useCallback(async () => {
    try {
      setRefreshState(await youtube.getRefreshState(authFetch, quoxOrgId))
    } catch (err) {
      // Advisory; its absence must not take the panel down.
      console.warn('[YouTube] Failed to read refresh state:', err.message)
      setRefreshState(null)
    }
  }, [authFetch, quoxOrgId])

  const refreshActivity = useCallback(async () => {
    try {
      setActivity(await youtube.getActivity(authFetch, { limit: 50 }))
    } catch (err) {
      console.warn('[YouTube] Failed to load activity:', err.message)
    }
  }, [authFetch])

  const refreshAll = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      refreshRefreshState()
      refreshActivity()
      const health = await checkHealth()
      if (health.connected) {
        setChannel(normalizeChannel(health.channel))
        await Promise.all([refreshVideos(), refreshAnalytics()])
      } else {
        setChannel(null)
        setError(health.error)
      }
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [checkHealth, refreshVideos, refreshAnalytics, refreshRefreshState, refreshActivity])

  useEffect(() => {
    refreshAll()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const uploadVideo = useCallback((args) => youtube.uploadVideo(authFetch, args), [authFetch])
  const setThumbnail = useCallback((videoId, imagePath) => youtube.setThumbnail(authFetch, videoId, imagePath), [authFetch])
  const replyComment = useCallback((parentId, text) => youtube.replyComment(authFetch, parentId, text), [authFetch])
  const moderateComment = useCallback((commentId, status) => youtube.moderateComment(authFetch, commentId, status), [authFetch])

  return {
    channel,
    videos,
    analytics,
    comments,
    commentsVideoId,
    commentsError,
    credentialHealth,
    refreshState,
    activity,
    loading,
    error,
    refreshAll,
    refreshAnalytics,
    refreshActivity,
    refreshVideos,
    loadComments,
    uploadVideo,
    setThumbnail,
    replyComment,
    moderateComment,
  }
}
