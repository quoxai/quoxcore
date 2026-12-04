## The governed surface (any install, licence-gated)

```
quox seo status              # latest crawl: health, coverage, witness state
quox seo urls --filter orphans|noindex|errors|no-gsc|discovered [--q text] [--sort impressions]
quox seo url /docs/ward      # full latest record for one path
quox seo queries [--sort impressions|clicks|position-opportunity] [--limit 25] [--filter text] [--gaps]
                             # ranked GSC query ROWS in-band: query, page, impressions, clicks, CTR, position + the
                             # GSC period. position-opportunity = high impressions at position 5-20. --gaps = queries
                             # with impressions that no crawled page targets. Limit default 25, max 100.
quox seo crawls              # runs + root hashes + ward seq
quox seo changes [--crawl N] # the signed change log
quox seo verify              # recompute chain + signatures + root hashes; exit 1 on any failure
quox seo sites               # the org's registered properties
quox seo add-site <origin> [--gsc <property>] [--ga4 <id>]   # governed, witnessed write
```

- Topic picking: `quox seo queries --sort position-opportunity --filter <theme>` and `quox seo queries --gaps`, then cite the rows.
- Chat tool `quoxseo_queries`: view=rows|gaps with the same sort/filter/limit.
- Never answer from row COUNTS alone: the cannibalisation/keywords/brand views return groupings, not the ranked list.

## Operator verbs (warehouse host only, ungoverned by design)

```
node bin/quoxseo.js ingest    # crawl + GSC + graph + witness, one run (~80s for quox.ai)
node bin/quoxseo.js witness   # catch up any unwitnessed complete crawls
node bin/quoxseo.js verify    # same recomputation as quox seo verify, local
systemctl --user list-timers quox-seo-ingest.timer
journalctl --user -u quox-seo-ingest.service -n 20
```

```
```

- The generator DEFAULTS to a single hardcoded org (`01KKNKH398...`). Always pass
  `QUOXSEO_ORG_ID` for the site you mean. A wrong/absent org is exactly how a
  quox.ai report gets built for, or addressed to, the wrong tenant.
- The generator only RENDERS. It does NOT send. Delivery is a separate step.
- Emailing is the `email_send` AGENT tool. A bare `quox tool exec email_send`
  fails `invalid agent_id: unknown agent` (a raw session is not an agent). It
  must run under an agent: `quox agent attach <agent>` then
  `quox agent exec <agent> --tool email_send --input '{"to","subject","html"}'`.
  The tool resolves the org's vault `email_account` credential itself (SMTP via
  `<imap-host>:465`); you never pass a password.
- An ad-hoc `email_send` is HELD as a HITL approval (correct for a one-off). The
  approval is org-scoped and may not appear in `quox inbox list` for a different
  identity/org.

## Gotchas (each found by driving it, not guessed)

- DEPLOYING A SERVER CODE CHANGE (e.g. lib/report.mjs wording, API logic): the
  :3110 server runs in the `quox-quoxseo` DOCKER container with the code BAKED
  change is NOT picked up by any restart: commit it, then `quox-build quoxseo`
  to REBUILD the image. The `quox-seo-server.service` user unit is a dormant,
  disabled leftover file, and `systemctl --user restart quox-seo.service` fails
  outright (wrong name AND wrong mechanism). Only the INGEST runs via systemd
  (quox-seo-ingest.timer). Verify after rebuild: `docker exec quox-quoxseo grep
  non-existent service before finding it was a baked container + `quox-build quoxseo`.)
- The systemd units pin the nvm node v20 binary: better-sqlite3 is a native
  module and /usr/bin/node (v18) dies with ERR_DLOPEN_FAILED.
- The witness module REFUSES to mint a signing key (pre-commitment, same as
  a bug to work around.
- Change events fire only on SIGNIFICANT fields. bytes/link-count churn and
  daily GSC metrics are deliberately excluded; do not "fix" a quiet change log
  by adding them, that noise decision is load-bearing.
- Sitemap-only crawling produces a WRONG orphan graph; the ingest does a
  one-hop discovery crawl (found day one: /blog/all links every post and is
  not in the sitemap). `--filter discovered` lists pages linked but absent
  from the sitemap, itself a real audit signal.
- GSC credential: vault-first. Set QUOXSEO_GSC_CREDENTIAL_ID (a
  google_service_account credential in the site's org) and the ingest resolves
  it JIT via the auth internal decrypt route (org-checked, lease-gated,
  is the bare-host fallback. Never cat either.
- GSC 403 "User does not have sufficient permission for site '<property>'" is a
  6 new sites 403'd across TWO full re-ingests on the SAME working key while
  others succeeded). The warehouse defaults gsc_property to `sc-domain:<domain>`
  (a Domain property), but many sites are verified ONLY as URL-PREFIX
  (`https://<domain>/` or `https://www.<domain>/`), and the exact www vs non-www
  differs PER SITE (site A = www, sites B and C = non-www). Diagnose
  CHEAPLY without re-crawling: a standalone pullGsc probe over the candidates
  (`https://<d>/`, `https://www.<d>/`, `sc-domain:<d>`) prints which returns rows.
  Then FIX config-side: `settings set gsc_property <working-string>` for that org,
  re-verify) and do NOT blindly full-re-ingest to re-hit the same 403 (wasted
  crawl, see the no-gsc-only-refresh gap).
- The auth /api wall swallows unauthenticated internal routes with a generic
  401 authentication_required: internal service-key routes live under
  /api/setup/* (mounted before the wall). If a service-key call 401s on a
  /api/... path, you hit the wall, not the route.
- Zero change events across identical crawls is CORRECT behaviour, not a
  broken diff: verify with `quox seo verify` before assuming a fault.
- SOME verbs SPEND real money (DataForSEO), most do not. `keywords <kw>`
  BUYS volume/difficulty/CPC and prints a `run cost $X` / `N bought` line;
  `suggest` and any SERP `--set`/rank refresh also hit the paid API. The FREE
  warehouse verbs read GSC + the local crawl only: `status`, `crawls`,
  `changes`, `striking`, `rank` (day-over-day GSC positions), `geo`, `verify`,
  `keywords`/`suggest`; a session spent ~$0.10 on `keywords brain2` against
  the output means you just paid, so check for it before assuming a verb is
  free.
- TWO DISCONNECTED WORLDS in quox-seo. World A (CLI verbs
  `keywords`/`rank --set`/`gaps`/`backlinks` -> store.mjs tables) is LIVE and
  proven-paid. World B (the search-universe substrate: `discovery-worker.mjs` +
  `analysis-pipeline.mjs` + territories/demand-graph + substrate-store) has full
  write code but NO entrypoint invokes it, so `terms`/`serp_snapshots`/`serp_results`/
  `serp_questions`/`topic_clusters`/`opportunity_scores`/`recommendations`/
  `search_territories`/`demand_graphs` stay EMPTY (`provider_fetches`=0), and the
  `queue`/`territories`/`graph` verbs + `/search-territories`, `/demand-graphs`,
  `/action-queue`, `/weak-serps` routes return empty until it is wired. NOT broken:
  unwired-by-design pending a World B entrypoint.
- `render <url>` can lie with a FALSE "not JS-dependent" (raw == rendered, +0)
  if the headless render under-executes (too-short wait, a hang, a silent
  Playwright fault) and falls back to the raw HTML. A genuine +0 on a React
  SPA is suspicious. Before trusting non-JS-dependence, sanity-check the run:
  duration should be several seconds (a sub-second render is a red flag),
  reported the quox.ai homepage as "not JS-dependent, 1462/1462" from one such
  under-executed run; the real number was 1462 raw / 1908 rendered (+446
  words, ⚠ JS-DEPENDENT) with 20 links invisible to non-JS/AI crawlers (a
  client-rendered plugin showcase section absent from the prerendered HTML).

## Tips users see

- **Self-host your SEO**: `quox seo status` (stable; shows when: seo)

