## The model (same governance shape as X, different mechanics)

- **Writes are connector tools gated at the bridge choke.** `linkedin_publish_post`
  and `linkedin_create_comment` carry `requiresApproval: true` in their tool
  definitions; `executeConnectorTool` wraps them in the real `withApprovalGate`.
  EVERY path crosses this choke: agent chat, the dashboard Compose panel, the
  generic connectors route, the CLI. There is no direct-publish lane anywhere.
- **A write call returns pending, not success**: `{ pending: true,
  status: 'awaiting_approval', approvalId, inbox_item_id }`. That is the CORRECT
  outcome — the post exists only as an approval card until a human approves it
  from Inbox-Q (renders as a LinkedIn-typed post preview). "Request Changes" and
  used to). An approved execution that fails finalizes as error AND mints an
- **Reads execute directly** (get_posts, get_post, get_engagement, get_comments,
  get_org_info). No per-call dollar cost (unlike X) — only LinkedIn's own program
  quotas. There are NO posting budgets by design.
- **Licence**: all 8 capabilities need the `linkedin` plugin entitlement,
  enforced server-side before vault resolution. A refusal names the entitlement.

## Credentials (vault, NOT OAuth)

- `expires_at` is stamped automatically at save and re-stamped on rotate.
- Scopes for full function: `w_member_social`, `w_organization_social`,
  `r_organization_social`, `rw_organization_admin` (org page details, needs the
  ADMINISTRATOR role), plus `r_organization_social_feed` /
  `w_organization_social_feed` / `w_member_social_feed` for comments/reactions.

## CLI (wire-tested; live runs pending first credential)

```
quox linkedin post "text" --as urn:li:organization:12345 [--visibility PUBLIC|CONNECTIONS] [--link URL] [--image-url https://...]
quox linkedin comment urn:li:share:123 "text" --as urn:li:organization:12345
quox linkedin posts urn:li:organization:12345 [--count 20]
quox linkedin org 12345          # also the cheapest live credential check
```

## Gotchas that already bit someone

- **The post URN comes from the `x-restli-id` RESPONSE HEADER**, not the body
  (LinkedIn answers 201 with an empty body). Anything parsing the body for it
  reports `post_urn: 'created'`.
- **A dead token must never read as Connected**: get_org_info throws on a failed
  org lookup precisely so the health panel classifies token_rejected. Do not
  "defensively" swallow provider errors there.
- **Known platform residue quox#546**: the inbox respond route enforces only org
  membership, not the declared approvers — single-admin installs unaffected.

## Tips users see

- **Post to LinkedIn with approval**: `quox linkedin post` (beta; shows: always)

