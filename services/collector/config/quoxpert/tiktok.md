## The two external gates (lead with these, always)

1. **Unaudited TikTok apps post PRIVATE-ONLY.** Until TikTok approves the app
   audit, every post is restricted to private viewing regardless of the
   requested privacy level. The connector passes the requested level through
   and surfaces TikTok's own response; it never silently downgrades. The audit
   governed pipeline with SELF_ONLY posts and drafts meanwhile.
2. **Access tokens live 24 HOURS.** There is NO auto-refresh yet (the shared
   vault write-back machinery is a separate stream, YT-O-2; TikTok refresh
   tokens ROTATE on every refresh, so write-back is mandatory before any
   refresh claim). The real contract today: rotate the credential daily. The
   vault type stores refresh_token + client_key + client_secret NOW so
   credentials already hold what refresh needs when it lands. `expires_at`
   stamps the honest 24h; the Health tab counts down in HOURS (amber under 12,
   red under 4).

## The model

- Two gated writes at the bridge choke: `tiktok_publish_video` (direct post:
  init FILE_UPLOAD, chunked PUT of the bytes, publish_id returned) and
  `tiktok_upload_draft` (lands in the user's TikTok INBOX as a draft they
  finish in the TikTok app; the pre-audit workhorse). Both file typed approval
  cards (source 'tiktok-plugin', SELF_ONLY badge on the card); pending is the
  correct outcome until a human approves from Inbox-Q.
- Four reads execute directly: get_profile (also the cheapest live credential
  check), list_videos, get_video_stats, get_publish_status (follow up an
  approved publish honestly by publish_id).
- **Video files come from the org media root** (`/var/lib/quox/tiktok-media`,
  symlink-safe containment, 128MB cap) — never arbitrary URLs (TikTok's
  PULL_FROM_URL requires a domain VERIFIED with TikTok, so it is not built),
  never raw collector paths.

## CLI (wire-tested; live runs pending first credential)

```
quox tiktok publish "title" --file <path-in-media-root> [--privacy SELF_ONLY|MUTUAL_FOLLOW_FRIENDS|PUBLIC_TO_EVERYONE] [--no-duet] [--no-comment] [--no-stitch]
quox tiktok draft "title" --file <path>     # inbox draft, finish in the app
quox tiktok profile                          # cheapest live credential check
quox tiktok videos
quox tiktok stats --ids <id,id>
quox tiktok status --publish-id <id>
```

## Gotchas

- Draft/inbox init path and bulk stats (video/query) are knowledge-based
  contracts flagged in code comments; the first live drive must confirm them
  (no live TikTok call has ever been made from this install).
- Licence honesty: capabilities map to the `tiktok` entitlement but the plugin
  is not yet in the governed catalog (same interim as facebook/instagram);
- Listening/scraping stays QuoxSignal's; TikTok Ads would be a sibling of
  META-ADS if ever wanted.

