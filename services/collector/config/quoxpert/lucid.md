## Surfaces (use these, in this order)

| Need | Command or place |
|---|---|
| Orient at session start, or "what needs me" | `quox sitrep` (also `--agent`, `--json`, `--spoken`, `--markdown`; never moves the cursor). Skill: `/sitrep` |
| Since I last looked | `quox lucid` or `quox lucid since-last` (advances the cursor; `--no-advance` to peek), `quox lucid since 3h` |
| One item, full account | `quox lucid why <ref>` |
| What can I do about it | `quox lucid do <ref> <measure_id>` |
| One area | `quox lucid area <name>` |
| Health of the senses | `quox lucid feeds`, `quox lucid blind` (live, silent, failing, unwired, plus contradictions) |
| Time travel | `quox lucid replay --at <ts or "21:00">`, `quox lucid told --since 6h` (what LUCID told you, with witness ids) |
| Teach it | `quox lucid teach <target> <assignment>`, `quox lucid lessons`, `quox lucid forget <id>` |
| Herald | `quox lucid herald`, `quox lucid herald set <key>=<value>`, `quox lucid herald test` (dry run) |
| Live terminal | `quox lucid deck` |
| Ask in words | `quox lucid ask "..."` (the `lucid` agent, Experimental) |
| Raw | `quox lucid subjects`, `quox lucid journal`, `quox lucid ack <seq>` |
| Dashboard | `/lucid` page (Monitoring) and the Home sidebar situation. Never on the command screen |
| Phone | quox-voice reads the `.spoken` form per turn (drill-down by `item?ref=`) |

## Architecture map (where things live)

- `journal.js`: append-only `aware_journal`, `aware_subjects` projection, feeds, cursors, lessons, Herald tables, PII scrub.
- `situation.js`: builds the situation (areas, needs-you, changed, in motion, cannot see) and renders human, compact and spoken forms.
- `explain.js` plus `registry/` (`areas.json`, `kinds/*.json`, `impact.json`, `measures.json`): turn subjects into ItemCards. Wording is DATA.
- `routes.js`: the HTTP surface, memo, ETag, slim wire, user-write confinement, admin gating.
- `emit.js`: in-collector hooks (approvals, calls, security, builds, runs, email, messages) and the 60s heartbeats.
- `herald.js`: the escalation ladder. `epistemic.js`: silent/failing/unwired and contradictions. `witness.js`: WARD witnessing. `replay.js`: replay and told.
- `agentTools.js`: read-only tools for the agent. `compat.js`: old `/awareness` routes. `db.js`: the separate `lucid.db`.

## Deploy

- Collector change (lib/lucid, registry JSON, server.js wiring): `quox-build collector`. Never run raw docker build or compose commands.
- Dashboard or UI change (`src/components/lucid`, `LucidView.jsx`): `quox-build dashboard`. Both: `quox-build both`. Progress: `quox-build status`.
- Host scripts (gatherer, tailer, herald, daily): `bash scripts/lucid/install.sh`. It COPIES the scripts to
  restarts the tailer. Long-lived units must never exec from the working tree. After editing a script you
  must re-run install.sh or the live unit keeps running the old code.
- CLI changes: the global `quox` runs from the stable CLI worktree, not your branch. Verify through your own checkout (`node cli/bin/quox.js lucid ...`) before claiming it works.
- Storage: LUCID has its own SQLite file `lucid.db` beside `aee.db` (in the collector container, next to
  `/var/lib/quox/aee.db`). It was split out because its many small writes froze the collector inside the
  7 GB `aee.db`. First boot copies history once. The old `aware_*` tables in `aee.db` are inert.
- A green suite proves code, not deployment. After a deploy: `quox lucid feeds` (feeds live), `quox sitrep`
  (reads right), `systemctl --user list-timers 'quox-lucid-*'`.
- Restart-rearm trap: the Herald, epistemic watcher and heartbeats all start at collector boot. Before
  restarting a burning collector "to clear a wedge", check its boot path for startup-triggered schedulers.

## The Herald and its safety rules

- Calls are controlled by `quox lucid herald set call=true` or `call=false`. They were turned OFF on audit,
  happens, watch it. If anything looks wrong, turn `call` off first, then diagnose.
- Quiet hours (default 22:00 to 07:30 London) block slot nudges and calls. Only a site down or a
  HUMAN-VERIFIED security finding (status confirmed or verified) may break quiet hours, and only for the call.
- Caps: `call_per_hour` (default 1), `call_per_day` (default 3), at most 2 attempts per item with a 30 minute
  gap. `quox-call-me` exits 0 on no answer, so a call is judged by `owner_said`, not by exit code.
- Never calls for `run:*` failures or agent-filed (unverified) security candidates; those stay at the inbox.
  Approvals only ring when they gate a deploy, security or the site.
- The call brief uses only SAFE measures. Dangerous or gated commands are never read out.
- LUCID never decides or bypasses an approval. The HITL inbox is always first; do not add a channel that skips it.
- Loop hygiene applies: failures counted apart from "nothing due", capped backoff, durable retirement
  (resolved escalations are retired after a week).
- Before changing any Herald behaviour, run `quox lucid herald test` and read the dry run.

## Witnessing rules

- The journal is append-only. NEVER rewrite, delete or edit journal rows: they may be WARD-witnessed and a
  rewrite breaks the hash. PII is masked on read (`scrubPii`), not by editing history. Fix the writer.
- Witnessing is selective by design (WARD appends were already seconds of collector CPU): herald steps,
  briefings issued, epistemic facts, approval and security transitions. Never every heartbeat or session tick.
- The WARD hook is fire-and-forget. LUCID supplies an `event_id` (`LUCID_<type>_<org>_<n>`) and treats that
  id as the reference; a thrown sink error is a real failure. A readiness check guards against the sink not being wired.
- Witness failures are counted and surfaced as the epistemic fact `epistemic:witness`, never swallowed.
  The witness's own alarm is never witnessed.
- Every person-facing delivery is a witnessed "briefing issued" with the sha256 of the wire body, so
  `quox lucid replay` can prove what was told. Replay says plainly that feed health at that moment cannot be reconstructed.

## Performance rules (each from a real profile)

- Tail reads and a 10 s memo on the situation; any new journal row changes the memo key, so a real change is never hidden.
- A shared per-org core, so panels, decks, agents and the phone do not each rebuild the picture.
- Prepared statements cached per db handle; ingest in one transaction per post (a gatherer post carries hundreds of events).
- No-op write skipping: an identical repeat only refreshes `last_heard`. Never put volatile numbers in `summary`.
- Its own `lucid.db`, WAL, `synchronous = NORMAL`.
- Slim wire plus ETag: responses had grown to 313 KB per poll; clients fetch full cards via `/lucid/item`. An unchanged poll is a 304.
- Deck traps: the Ink deck once fetched on every redraw (refresh loop) and, with the development build of
  React, ran out of memory after 8.5 hours. It must fetch on mount and then only on its interval (pinned by a test).
- Slow collector? Read the `[LoopWatchdog]` lines first (they name the blocker), then CPU-profile. Do not guess.

## Security and isolation rules

- User writes (`POST /api/v1/lucid/events`) are forced onto feed `user:<id>` and confined to `user:` and
  `note:` subjects. Touching `security:`, `approval:` or any system subject is a 403. Snapshots,
  `expected_feeds` and `retired_feeds` are service-only.
- Host and service posts use `/api/internal/lucid/*` with the service key. Never print or log the key.
- Lessons (`teach`) are admin-gated for protected kinds: muting or re-rating `security` or `approval` items
- Security audit work runs inside a QuoxSecurity engagement from the first check, not as an ad hoc script.
- No PII in subject or summary (phone numbers, email addresses). Use `maskCaller`.

- False reassurance is the worst failure. Partial coverage must never render green: an area is not ok just
  because ANY of its feeds spoke. Voice must say it could not reach LUCID, not "all clear", on a failed fetch.
- Dedupe merges items with the same L0 + kind + actor. Put the distinguishing name in the L0 or two different failures collapse into one line.
- Herald rows must refresh urgency each tick; a frozen urgency left L3 unreachable when L2 was unavailable.
- Old news must not rank today: contradictions older than 7 days drop to "this week", older than 21 days to
  "whenever"; DECISION_NEEDED streams parked over 30 days are not filed to Approvals.
- Zombies: `run:*` subjects retire after 6 h and `session:*` after 12 h without being heard, unless they carry
  a ttl. A snapshot from one feed does not retire subjects written by another feed's hook.
- A run ended by a collector restart is not a failure (interrupted), and a later success clears earlier
  failures of the same workflow or agent.
- Self-blindness: the gatherer and tailer report their own post failures as `lucid-gatherer` and `lucid-tail`
- SDK salience gap: `@quox/plugin-sdk/aware` demands boolean `salience.needs`; the collector keeps only a
  string `needs`, so SDK-sent salience is dropped. Use registry `needs_rules` instead.
- `run` measures return `manual` with the exact command: no approval filer is wired in `server.js` yet.
  Do not claim LUCID "fixes" things.
- The template helper `plural` only appends `s`: pick nouns that pluralise that way (`caller`, not `person`).
- Mission and gripes feeds (gatherer facets `mission` and `gripes`, area Mission): the Proof Matrix board (`QUOX_LUCID_MATRIX_URL`, default `http://127.0.0.1:4350/data.json`) gives `mission:matrix` plus `mission:regression:<domain>/<case>` for every case whose latest proof-engine verdict is fail (today) or partial (whenever); open issues via `gh issue list -R quoxai/quox` give `gripe:summary` plus at most 12 `gripe:<n>` (fresh security, fresh bugs, gripes linked from a failing case). Both are inbox-only in the Herald (`mission:` and `gripe:` never reach slot or call). A board or gh failure makes the feed FAILING (5 minute backoff), never "no gripes". The board link shown is this box's own address, computed at run time (override `QUOX_LUCID_MATRIX_VIEW_URL`); never bake a private address into the repo. Needs `install.sh` (gatherer) and `quox-build collector` (registry) to go live.

## Tests

```
cd services/collector && npx vitest run test/lucid                          # 17 files, 233 tests at last run
cd scripts/lucid && python3 -m unittest test_gather test_herald test_tail   # 74 tests
cd cli && npx vitest run test/lucid test/commands/lucid.test.js             # 57 tests; needs cli/node_modules
```

## Also read

- `docs/LUCID_ADDING_A_SOURCE.md` to add anything to LUCID's peripheral vision.
- `docs/LUCID_DEVELOPER_GUIDE.md` for architecture, data model and tests.
- Quoxify dimension 21 (AWARE) before building any plugin, agent or capability.

## Tips users see

- **The situation right now**: `/sitrep` (beta; shows when: lucid)
- **What happened while you were away**: `/away` (beta; shows when: lucid)

