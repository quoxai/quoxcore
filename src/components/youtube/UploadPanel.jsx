/**
 * UploadPanel — governed video upload. YT-O-5b.
 *
 * Title, description, tags, privacy, a file path under the org's YouTube media
 * root, and an optional thumbnail image path. Both writes are HITL-gated:
 * submitting files an approval card and returns { pending, inboxItemId }.
 * Nothing uploads until a human approves in HITL Inbox.
 *
 * A thumbnail can only be applied to a video that exists, so it is its own
 * gated write (set_thumbnail) against the video selected in the Dashboard
 * list, not part of the upload card.
 */

import { useState, useCallback } from 'react'
import './youtube.css'

const TITLE_MAX = 100
const DESC_MAX = 5000

function PendingNote({ result, what }) {
  return (
    <div className="yt-upload__status yt-upload__status--pending">
      Filed for approval{result.inboxItemId ? <> - inbox item <code>{result.inboxItemId}</code></> : null}.
      Nothing {what} until an approver says yes in HITL Inbox.
    </div>
  )
}

export default function UploadPanel({ onUpload, onSetThumbnail, selectedVideo, defaultPrivacy, defaultCategory }) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [tags, setTags] = useState('')
  const [privacy, setPrivacy] = useState(defaultPrivacy || 'private')
  const [filePath, setFilePath] = useState('')
  const [thumbPath, setThumbPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null) // { kind: 'upload'|'thumbnail', ...res }
  const [error, setError] = useState(null)

  const canUpload = title.trim().length > 0 && filePath.trim().length > 0 && !busy
  const canThumb = !!selectedVideo?.id && thumbPath.trim().length > 0 && !busy && !!onSetThumbnail

  const handleUpload = useCallback(async () => {
    if (!canUpload || !onUpload) return
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const res = await onUpload({
        title: title.trim(),
        description: description.trim(),
        tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
        privacyStatus: privacy,
        categoryId: defaultCategory || undefined,
        filePath: filePath.trim(),
      })
      setResult({ ...res, kind: 'upload' })
      if (res?.pending) {
        setTitle('')
        setDescription('')
        setTags('')
        setFilePath('')
      }
    } catch (err) {
      setError(err.message || 'Upload failed')
    } finally {
      setBusy(false)
    }
  }, [canUpload, onUpload, title, description, tags, privacy, defaultCategory, filePath])

  const handleThumbnail = useCallback(async () => {
    if (!canThumb) return
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const res = await onSetThumbnail(selectedVideo.id, thumbPath.trim())
      setResult({ ...res, kind: 'thumbnail' })
      if (res?.pending) setThumbPath('')
    } catch (err) {
      setError(err.message || 'Thumbnail request failed')
    } finally {
      setBusy(false)
    }
  }, [canThumb, onSetThumbnail, selectedVideo, thumbPath])

  return (
    <div className="yt-panel">
      <div className="yt-panel__header">
        <h3 className="yt-panel__title">{'\u2B06'} Upload</h3>
      </div>
      <div className="yt-panel__body yt-panel__body--scroll">
        <div className="yt-upload">
          <div className="yt-upload__field">
            <label className="yt-upload__label" htmlFor="yt-upload-title">Title *</label>
            <input
              id="yt-upload-title"
              className="yt-upload__input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value.slice(0, TITLE_MAX))}
              placeholder="Video title"
              maxLength={TITLE_MAX}
            />
            <span className={`yt-upload__char-count ${title.length >= TITLE_MAX ? 'yt-upload__char-count--over' : ''}`}>
              {title.length}/{TITLE_MAX}
            </span>
          </div>

          <div className="yt-upload__field">
            <label className="yt-upload__label" htmlFor="yt-upload-desc">Description</label>
            <textarea
              id="yt-upload-desc"
              className="yt-upload__textarea"
              value={description}
              onChange={(e) => setDescription(e.target.value.slice(0, DESC_MAX))}
              placeholder="Video description"
              maxLength={DESC_MAX}
            />
            <span className={`yt-upload__char-count ${description.length >= DESC_MAX ? 'yt-upload__char-count--over' : ''}`}>
              {description.length}/{DESC_MAX}
            </span>
          </div>

          <div className="yt-upload__row">
            <div className="yt-upload__field">
              <label className="yt-upload__label" htmlFor="yt-upload-tags">Tags</label>
              <input
                id="yt-upload-tags"
                className="yt-upload__input"
                type="text"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="tag1, tag2, tag3"
              />
            </div>
            <div className="yt-upload__field">
              <label className="yt-upload__label" htmlFor="yt-upload-privacy">Privacy</label>
              <select
                id="yt-upload-privacy"
                className="yt-upload__select"
                value={privacy}
                onChange={(e) => setPrivacy(e.target.value)}
              >
                <option value="private">Private</option>
                <option value="unlisted">Unlisted</option>
                <option value="public">Public</option>
              </select>
            </div>
          </div>

          <div className="yt-upload__field">
            <label className="yt-upload__label" htmlFor="yt-upload-file">Video file path (relative to the org's YouTube media root) *</label>
            <input
              id="yt-upload-file"
              className="yt-upload__input"
              type="text"
              value={filePath}
              onChange={(e) => setFilePath(e.target.value)}
              placeholder="clips/latest.mp4"
            />
            <p className="yt-upload__hint">
              The video must already exist under this org's YouTube media root. No arbitrary
              URLs and no local browser upload in this plugin yet.
            </p>
          </div>

          <button className="yt-upload__submit" onClick={handleUpload} disabled={!canUpload}>
            {busy ? 'Filing for approval...' : 'Upload to YouTube'}
          </button>

          <div className="yt-upload__field">
            <label className="yt-upload__label" htmlFor="yt-upload-thumb">Thumbnail image path (optional, .jpg or .png, under the same media root)</label>
            <input
              id="yt-upload-thumb"
              className="yt-upload__input"
              type="text"
              value={thumbPath}
              onChange={(e) => setThumbPath(e.target.value)}
              placeholder="thumbs/latest.png"
            />
            <p className="yt-upload__hint">
              A thumbnail needs an existing video, so it is filed as its own approval for the
              video you select in the Dashboard list.
              {selectedVideo?.id
                ? <> Selected: <strong>{selectedVideo.title || selectedVideo.id}</strong>.</>
                : ' No video selected yet.'}
            </p>
            <button className="yt-upload__submit" onClick={handleThumbnail} disabled={!canThumb}>
              Set thumbnail on selected video
            </button>
          </div>

          {result?.pending && (
            <PendingNote result={result} what={result.kind === 'thumbnail' ? 'changes' : 'uploads'} />
          )}
          {result && !result.pending && (
            <div className="yt-upload__status yt-upload__status--success">
              {result.kind === 'thumbnail' ? 'Thumbnail set.' : `Video uploaded${result.video_id ? ` (ID: ${result.video_id})` : ''}.`}
            </div>
          )}
          {error && <div className="yt-upload__status yt-upload__status--error">{error}</div>}
        </div>
      </div>
    </div>
  )
}
