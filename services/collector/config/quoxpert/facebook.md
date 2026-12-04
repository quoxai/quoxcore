## The model (same governance shape as X and LinkedIn)

- **Connector registry id is `facebook_pages`** (the id `facebook` collides with
  the `facebook_ads` spec namespace), so tool names are `facebook_pages_<tool>`.
  The PLUGIN/entitlement id is `facebook`. Do not mix these up when grepping.
- **The one write, `publish_page_post`, is gated at the bridge choke** with
  `requiresApproval: true` and a typed approval card (source `facebook-plugin`).
  Every path crosses the choke: agent chat, Compose panel, generic connector
  route, CLI. A write returns `{ pending: true, status: 'awaiting_approval',
  approvalId, inbox_item_id }` — that is the CORRECT outcome; the post exists
  only as an Inbox-Q card until a human approves. Non-approve actions never
  execute (fail-closed platform-wide).
- **Six reads execute directly**: get_pages, get_page_info, get_page_posts,
  get_page_insights, get_lead_forms, get_leads. No per-call dollar cost.
- **Page tokens are resolved server-side** (`resolvePageCredentials`): the
  connector fetches the Page token from the vaulted user token when needed and
  NEVER emits it in tool output. The parked prototype accepted a
  `page_access_token` from tool input — that hole was deliberately not rebuilt;
  do not "restore" it.
- **Licence**: capabilities map to the `facebook` entitlement in
  CAPABILITY_REQUIRES_PLUGIN, but the plugin is currently NOT in the governed
  catalog (the quox.ai signed catalog has no facebook entry yet), so it resolves
  catalog regen upstream. State this honestly; do not call it "licence enforced".

## CLI (wire-tested; live runs pending first credential)

```
quox facebook post "text" --page <PAGE_ID> [--link URL] [--image URL]
quox facebook pages                     # also the cheapest live credential check
quox facebook posts --page <PAGE_ID>
quox facebook insights --page <PAGE_ID>
quox facebook lead-forms --page <PAGE_ID>
quox facebook leads --form <FORM_ID>
```

## Gotchas

- **Page Insights metric names churn.** Defaults are
  `page_impressions,page_post_engagements,page_fans`; if Meta deprecates one the
  connector surfaces Meta's own error verbatim. Check the metric list before
  blaming the token.
- **A dead token must never read as Connected**: get_page_info throws on
  failure so health classifies token_rejected. Do not swallow provider errors.

