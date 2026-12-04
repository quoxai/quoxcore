## CLI recipes

```bash
quox x post "text"       # draft a post for human approval
quox x thread <file.md>  # draft one approval card for a thread
quox x delete <tweet_id> # request a governed delete
quox x status            # budget usage and a live credential check
quox x media-root        # print the shared base media directory
quox x help post         # exact reply and image option syntax
quox x help thread       # exact image directive syntax
```

## Credential setup (vault type `twitter`)

1. **The app must be attached to the Pay Per Use project.** A detached app
   authenticates and then fails on the paid endpoints.
2. **Set Read and Write permission BEFORE generating the access token pair.**
   Tokens minted under read-only keep read-only forever; regenerate after
   changing the permission, not before.

```bash
quox vault create
```

## The approval loop

- The card lands in the HITL inbox with **Post / Discard**, a tweet preview
  and a budget line using the org's current cap, not a hardcoded 17.
- **Decide is authenticated and replay-guarded**: the decide endpoint verifies
  approval authenticity against the auth service, and refuses if the bound
  credential changed since the card was minted. Approving the same card twice
  does not post twice.
- Cards carry the draft text and a credential BINDING (an id), never secrets.
- **Budgets are org-scoped platform settings.** Defaults are 17 posts per
  rolling 24 hours, 500 per rolling 30 days and 200 reads per rolling 24 hours.
  `X_DAILY_POST_LIMIT` allows 1 to 100, `X_MONTHLY_POST_LIMIT` 1 to 1500, and
  `X_DAILY_READ_LIMIT` 1 to 1000. These are hard ceilings, not suggestions.
  `org_platform_settings_history`. `getOrgLimits` backs status, draft checks,
  read accounting and atomic approval claims. Lowering a cap affects approval
  of an existing unapproved draft. Windows roll from timestamps, not midnight.
- **Approve and post now:** dashboard Compose files a card and drives the
- **Scheduled drafting is separate:** the registered `x-scheduled-post`
  QuoxFlow template invokes `xtwitter` on cron to file a fresh approval card.
  A human still approves each draft. It grants no automatic publishing rights.
- **X API cost estimates in the product:** roughly $0.015 per plain post,
  $0.20 per post containing a link and $0.005 per read. Each of the four read
  tools charges one local budget unit per invocation, not per returned tweet.
  Own-timeline reads and mentions also resolve the account through a separate
  API request, without a second local budget charge. These estimates and
  budget units are not a measurement of the final X invoice.
- **Mentions polling:** org opt-in through `X_MENTIONS_POLL_ENABLED`, default
  off, with `X_MENTIONS_POLL_INTERVAL` default `1h`. Budget offers `15m`,
  `30m`, `1h`, `6h` and `daily`, estimated at $14.40, $7.20, $3.60, $0.60 and
  $0.15 per 30 days respectively. Settings resolve each tick without a restart.
  `X_INBOUND_POLL_ENABLED` is the deployment kill switch;
  `X_INBOUND_POLL_ORGS` is only an optional narrowing allowlist. Not-due orgs
  are skipped, not failed; durable pacing is stamped even on failure.

## Honest limits

- **Posting is Stable:** 12 real campaign posts, signed publication, observed
  budget usage and AEE envelopes. Vault verification, resolution and image
  attachment have live evidence. An org limit of 25 was driven through Budget,
- **All four read tools are Stable and driven live:** `get_tweet`,
  `get_user_tweets`, `search_recent` and `get_mentions`. Proof used the
  collector service-caller path with authenticated org and body `agent_id`.
  Agents can use the connector reads; dashboard Engagement uses
  `get_user_tweets`. **The CLI read parity gap remains open.**
- `search_recent` and `get_user_tweets` accept `max_results` from 1 to 20,
  default 10. The outgoing request widens to X's minimum of 10 for recent
  search and 5 for a user timeline, then slices the returned list locally to
  the requested count. A small requested count no longer causes X's minimum
  window refusal. This fix was exposed and proven during the live read pass.
- **XView is Beta, with seven tabs:** Overview, Compose, Activity, Engagement,
  Budget, Account health and About. Overview is the landing tab. Mount reads
  use local collector data and do not spend X credits. Credential verification
  and Engagement refresh are explicit paid clicks. Engagement displays about
  $0.005 per refresh, not $0.05 for ten posts. Compose-to-card was driven live;
  compose-to-publish through the UI remains undriven. Browser upload is
  implemented; the Compose generation slot is inert, not image generation.
- **Both scheduling lanes are Beta.** A **cron-fired scheduled draft run is
  still undriven**. The timed-publish failure path was driven in the deployed
  collector: approval persisted, a future tick idled, a due tick called X,
  dummy credentials returned 401, and after 4 attempts the row retired and
  released its reservation. A container restart did not re-fire it.
  **A successful timed publish is still undriven.** Shared execution code and
  passing tests do not prove a real post appeared at its scheduled time.
- **Mentions polling remains Experimental:** the per-org controls are built,
  but the poller itself has never been driven against live data. A live
  `get_mentions` result does not prove the polling loop. Failure accounting,
  backoff and retirement are tested with stubs.
- **Media limits:** still images only, up to 4 per post and 5MB each
  (5,242,880 bytes). GIF files pass the allowlist but animated GIF behaviour is
  unproven because no X media category is set. No video, alt text, polls,
  quote posts or reply-control support. A browser preview route existing does
  not prove images render inside the inbox approval card.
- **Not built:** OAuth 2.0, multi-account, per-account automatic posting rules,
  QuoxSignal listening unification and follower-difference monitoring. The
  human pre-authorised scheduling lane does not make agent auto-posting real.
- **Packaging is Beta:** the signed bundle and entitlement gate exist; the
  gate has not been driven on a genuinely unlicensed install. The status
  purchase through an unlicensed install and the phone-approval demo remain
  outstanding. Neither local tests nor this audit prove those deployments.

## Tips users see

- **Post to X with approval**: `quox x post` (beta; shows: always)
- **Post an X thread**: `quox x thread` (beta; shows: always)
- **Engagement on X is approved too**: `quox x like` (beta; shows: always)

