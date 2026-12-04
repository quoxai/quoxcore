## The credential story (the part that was rotten)

- Proactive: refreshes when `expires_at` is absent or near; a freshly pasted
  token gets refreshed immediately to learn its true expiry.
- Persistent: the refreshed `access_token` + `expires_at` are WRITTEN BACK to
  the vault through the internal credential-fields endpoint (service-key
  gated, org-matched, audited), and the pooled connector serves the new token
  with no restart.
- Resilient: any YouTube 401 triggers one refresh-and-retry, then an honest
  error. `invalid_grant` from Google means the REFRESH token is dead and the
  error says so.
- The sharp caveat: a Google Cloud app in TESTING publishing status expires
  refresh tokens after 7 DAYS. Verified apps keep them indefinitely (with the
  ~6-month-inactivity rule). Never promise immortality; name the app status.

## The governance model (same shape as the other four)

- **8 writes gated at the bridge choke** with typed `youtube-plugin` approval
  cards: upload_video, update_video, set_thumbnail, add_to_playlist,
  reply_comment, moderate_comment, upload_captions, schedule_video. Pending
  is the correct outcome; a human approves from Inbox-Q. 6 reads are direct.
- **Files come from the org media root** `/var/lib/quox/youtube-media/<org>`
  (symlink-safe realpath containment; caps: video 256MB, thumbnail 2MB
  jpg/png, captions 1MB srt/vtt). Raw collector paths are refused; the
  approval card shows the media-root-relative name only.
- **Licence**: all 14 capabilities map to the `youtube` entitlement, and
  unlike facebook/instagram/tiktok, youtube IS in the governed catalog
  ($4 single tier), so the gate is real on licensed installs.
- **Analytics are mapped by column NAME**, honoring the caller's requested
  metrics (the old code read fixed row indices whatever you asked for).
  Valid defaults: views, estimatedMinutesWatched, averageViewDuration,
  likes, subscribersGained.

## CLI (wire-tested; live runs pending first credential)

```
quox youtube upload "title" --file <path-in-media-root> [--description t] [--privacy private|unlisted|public] [--thumbnail <image-path>]
quox youtube videos
quox youtube channel            # cheapest live credential check
quox youtube analytics [--metrics views,likes,...]
quox youtube comment <videoId> "text"    # gated reply
```

## Gotchas

- **Quota, not dollars**: an upload costs ~1600 of the default 10,000 daily
  units. Six uploads a day and the quota is gone. The Health tab says so.
- The dashboard Health tab shows the access-token expiry countdown in
  MINUTES with auto-refresh noted; a hard token_rejected after refresh means
  the refresh token itself is dead: re-authorise in Vault.
- Comments need a SELECTED VIDEO id; the old UI fed the channel id into the
  comments API for months (never worked).
- The plugin ships as a STRIPPED signed bundle: any view change needs a
  bundle rebuild + re-sign or installed customers keep the old UI.

