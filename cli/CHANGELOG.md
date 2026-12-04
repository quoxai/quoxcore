# Changelog

User-visible changes to the `quoxcli` package. Items marked *(unproven)* ship in
the package and pass their tests, but nobody has run them end to end from the
published package yet.

## 0.7.0 (2026-11-28)

Nothing below has been run end to end from the published 0.7.0 package yet: treat every item as
*(unproven from the package)*. Items were driven against a live instance from the source tree before release.

### New commands
- `quox lens add|library|edit`: the org's own lens library; `lens show` falls back to it when no house lens has that id.
- `quox intel targets|show|add-target|observe`, `intel hypothesis add|reassess`, `intel evidence add`, `intel predict|resolve`
  and `intel withdraw` (undo an add). Text fields can come from stdin with `--text-arg`.
- `quox collector status|jobs`: is the collector serving, booting or catching up, and its background jobs. `status --help` lists the exit codes.
- `quox router config show|set`, beside the existing router reads and `quox router pin show|set|clear`.
- `quox fleet bastion set|show|clear|test`: bind this org to its own Bastion, and test that binding (pinned certificate, the org's own vault token, no redirects).
- `quox admin egress exceptions list|add|remove` and `admin egress cidrs`: org egress exceptions as a visible instance-admin setting.
- `quox trust audit|history`, `trust ward-format show|set`, `trust keys list`, `trust config show|set|build-set`,
  `trust signer status|log` and `trust signer mode show|set <local|signer>`.
- `quox governance ward tips`: the bounded WARD chain tips read.
- `quox opportunities` (alias `opp`): list, show with history, lifecycle verbs, merge, promote, and `opportunities mine`.
- `quox outcomes list|show|define|record|resolve` and `quox reports generate|list|show`.
- `quox objective archive <id> --why`, with `--include-archived` on list and get.
- `quox signal sources|items|ideas|stats|settings` (read only), and `signal items list --dismissed`.
- `quox llama hosts|status|models|ps|hw|watch|why|fit`, `llama warm|unload|pin|unpin|pull|rm` (approval gated),
  `llama bench` and `llama benches`, and `llama token create|claim|list|revoke`.
- `quox quoxchat create|delete|knowledge|knowledge-add|knowledge-upload|knowledge-remove|readiness|golive|settings|simulate|purges`.
- `quox sessions start|restart|restore|rally|stalls|watch|progress-report` and `sessions status set|show`; session types
  (stream, crew, agent, adhoc). `quox restore` is an alias for `sessions restore`.
- `quox oculus status|ask|feed|on|off|watch`.
- `quox brain import-chat`, `brain contradictions`, `brain dream status|enable|disable` and `brain dream personal [on|off]`.
- `quox mail move|search|waiting|withdraw`, `mail accounts list --mine` and `mail accounts share|unshare|claim`;
  `quox calendar connections list|share|unshare|claim`.
- `quox vault connect <provider>` and `vault connect status <id>`, `vault oauth-app list|status|set|remove`,
  `vault lease-enforcement show|set`, and lease limits on `vault create|update`.
- `quox ask cancel <id>`, `quox ask --call`, and `quox inbox delete <itemId>`.
- `quox slot say --at` and `slot scheduled list|cancel`.
- `quox away on|off|status|digest`.
- `quox admin orgs delete <orgId> --reason`, `admin webterm sessions|kill|ssh-hosts|ssh-host-add|ssh-host-remove`
  and `admin dream-orgs show|add|remove`.
- `quox terminal recordings|recording`, `quox build queue`, and `quox devbox repobrain-feed|usage|mail`.
- `quox approvals workflows` (read only), and `approvals approve` takes several ids.
- `quox ladon approvals [--batchable]` and `ladon rhythm settings`.
- `quox proposals decide --defer|--delegate|--modify`, `proposals from-seo`, `proposals link`, and `quox seo issues|queue`.
- `quox fleet hw report schedule` and `fleet hw report send`; `quox vm backups` (is each VM backed up).
- `quox browser sequence|video list|delete`, `quox qlarity key rotate`, `quox mon silences`, `quox server remove <name>`,
  `quox snapshots doctor|profiles`, `quox rows adopt` and `quox contacts resolve --caller`.
- `quox lucid insights feedback`, and `lucid herald` shows goal ranking and the interruption budget.

### Changes and fixes
- Quoxon `/proposals` is a numbered, actionable list that reads like a person wrote it, and is in the slash list.
- Quoxon gains an OCULUS lane (`/oculus`, `@oculus`), `/sessions start|restart|stalls`, `/rally`, `/restore`,
  `/progress-report` and `/orchestrator`.
- A bare command group in Quoxon (for example `/proposals`) shows its subcommands instead of "Unknown command".
- Quoxon content wraps at the window width instead of being clipped; room messages and slot reads print one block per message.
- The Quoxon footer counts run requests and everything else waiting for you, from one shared count.
- Run requests need their own fresh keystroke, and leaving never silently cuts a background run.
- Quoxon offers a y/n org switch when approvals wait in another org, and never offers an approval you raised yourself.
- Auto restart waits while you read, and a restart keeps the window's chat.
- `quox ask` refuses a card a person could not read cold before sending it; a card can be returned as unclear.
- `quox proposals decide` asks for the step-up PIN on every verb.
- `quox sessions` lists this host's tmux sessions even when the index belongs to another org.
- `quox inbox list --q <text>` filters by title words; inbox and approvals lists show relative ages at a terminal.
- `quox mail list` shows the sender, which previously printed as "-" on every row.
- `quox quoxchat golive` refusals name the failed checks, the score and the next step.
- `quox collector status --json` exits 0 on a successful read.
- `quox licence website-login` defaults to https://api.quox.ai.
- `quox prompt versions` shows created times as UTC dates.
- A report bundle verified only by its own embedded key is no longer reported as valid.
- Run requests with control, escape, bidi or invisible characters are refused.
- `quox offload` syncs no longer race between concurrent runs on one worker.

## 0.6.2 (2026-11-14)

Nothing below has been run end to end from the published 0.6.2 package yet: treat every item as
*(unproven from the package)*. Items were driven against a live instance from the source tree before release.

### New commands
- `quox sessions` grows up: pick a session by its row number, `attach` resumes a saved conversation,
  `attach|kill|stop` target the exact `quox-NAME` tmux session, and an agent login is refused with an offer
  to do it as you. Quoxon gains `/sessions peek|attach|kill`, `/say` and `/poke` by session or agent name.
- `quox proposals list|show|decide|receipts|create|dispatches`: proposals waiting on a person, decided with receipts.
- `quox ladon brief` (plus `history` and `settings`): the office brief on demand.
- `quox claude login|status`, and `/claude` in Quoxon: log the collector's Claude in from the terminal.
- `quox fleet enrol` (per-host enrolment token, piped on stdin) and `quox fleet unenrol <host>`.
- `quox fleet hw report`: hardware verdict, per-host changes and parts to buy.
- `quox wazuh vuln-exceptions add|list|revoke`: governed, exact-version vulnerability exceptions.
- `quox monitoring incidents assign|suggest`, and `/incidents` plus `/incident N claim|assign|resolve|false-positive` in Quoxon.
- `quox router pin show|set|clear`: this org's own RouterOS TLS pin (set and clear ask for the step-up PIN).
- `quox memory supersede <old> --by <new>`, `quox conversation search`, `quox brain view`.
- `quox mail list --folder inbox|sent|archive`, with per-folder counts in `mail sync-status`.
- `quox investigate decide --link` and `investigate handoff` (QuoxPlan phases from a plan).
- `quox offload --browser`: worker setup installs Chromium for browser captures.

### Changes and fixes
- Quoxon shows one answerable prompt at a time, each labelled with who asks; walkthrough answers live on the card.
- Org switch and restart keep each org's conversation, feed and unanswered items; auto-restart never drops a message.
- The status bar names CommanderQ when nothing is attached, and the agent answering in chat; `/agent` is `/attach`.
- An expired sign-in ask is offered again on the next failing command (at most once every 5 minutes).
- `quox tool exec --text-arg <key>` takes one plain-text field from stdin, so an apostrophe can't break a hand-off.
- `quox trace list` sorts by duration before the limit; `trace get` renders layer summaries; `trace compare` reports run-level differences.
- `quox memory create` prints the new id; `-o json` returns the saved row.
- `quox budget usage` names every total, tool calls included.
- A Wazuh vault timeout reads "credential store unavailable", not "Wazuh not configured".

## 0.6.1 (2026-11-10)

- `quox --version` and `quox doctor` no longer report another project's git commit. Installed
  under nvm, 0.6.0 printed `0.6.0 (bab86d5, detached)`: `bab86d5` was nvm's own commit,
  because `~/.nvm` is a git clone. Git details now show only when the CLI runs from its own
  source checkout; a package install prints the bare version. *(driven live: the 0.6.0
  npm install patched with this fix printed `0.6.0`)*
- New: `quox lens panel` runs several QuoxLens critiques over one target, repeated, and keeps the
  findings that recur across runs. *(unproven from the package; landed by another session the
  same day)*
- `quox lens apply` now waits past the 5 minute model ceiling instead of the 30 second client
  default. *(unproven from the package)*

## 0.6.0 (2026-11-10)

Driven from the published 0.6.0 package on 2026-11-10 (npm install -g, Node under nvm):
`notes ls`, `doctor` (9 of 9), and the full seal round trip (`notes seal init`, `status`,
`new`, `open` by id, `print` then `open --armor-file`; the server copy held no plaintext).
Everything else below has not been run from the package yet. Items marked *(driven live)*
were driven against a live instance from the source tree before release.

### New commands
- `quox notes seal convert <id>` and `quox notes seal purge <id>` (human sessions only):
  seal an existing plaintext note in place, then wipe its old plaintext revisions. Convert
  names any attachments and says they are NOT protected. *(driven live)*
- Sealed notes harden: each sealed note is bound to its note id (another note's envelope
  is refused), the version comes from the authenticated envelope, and a local rollback
  floor fails closed under a lock.
- `quox notes seal` finds ENQRYPT without setup: `QUOX_ENQRYPT_PATH`, then
  `~/.quox/enqrypt-src` (a clone of quoxai/enqrypt main plus `npm ci`); a copy missing a
  function the CLI calls is refused by name. ENQRYPT is not on npm, and the npm package
  named `enqrypt` is unrelated malware. *(driven live)*
- `quox mail block | unblock | blocked | junk | trust`.
- `quox mcp token create | list | revoke`.
- `quox lucid goals`, `quox lucid insights`, `quox lucid brief`.
- `quox plan brief`, `quox plan watch`, `quox plan followups` / `followup add | done | status`,
  `quox plan roadmap archive | unarchive`, `quox plan roadmaps --archived`.
- `quox monitoring incidents claim <id>` and `quox monitoring incidents status <id> <status>`: claim and move a
  governance incident (witnessed, org scoped). `quox wazuh connect --indexer-ca` and
  `--password-stdin` / `--indexer-password-stdin`.

### Changes
- `quox plan add` honours `roadmap_id` in the JSON (streams used to land in the first
  roadmap). `quox plan focus` counts substreams and caps its output; unblockers name the
  whole chain.
- `quox wazuh vulns` totals are exact or labelled a lower bound (10,000+); `quox wazuh status`
  says its agent count includes the manager; no MAINT? column when the org has no Uptime Kuma.
- `quox offload` lists every worker lease and warns 12h before one expires; `offload release
  --worker` targets that worker, never the shared default.
- `quox tool exec --select .` returns the whole result. `quox actions list` fits the terminal.
- Conversation app (`quox` with no arguments): `/wake`, `/poke` and `/page` take several
  slots; `/inbox show N` reads a whole item; `/morningreport` digests what happened since you
  were last here; a typed `/org switch` or `/org back` no longer asks a second y/n; an inline
  approval says approved only after the server records it and no longer re-opens as a popup;
  decision cards never echo the asker's pick as their own advice; contact-consent approvals ask
  for the lawful basis; slot messages from other sessions never show raw colour codes.

## 0.5.0 (2026-11-06)

### New commands
- `quox wazuh`: first-class Wazuh commands. `agents`, `fim`, `sca`, `rootcheck`
  and `coverage` are reads. `vulns --priority` ranks CVEs by CISA KEV, EPSS,
  CVSS and how many hosts each one hits (driven live across the fleet before
  this release). Fleet-wide reads cover up to 200 active agents (it was a
  silent 25 before).
- `quox wazuh report generate | list | show | verify`: signed vulnerability
  reports. `verify` works offline against a pinned PEM or a raw key.
  *(unproven from the package)*
- `quox wazuh connect`, `quox wazuh hooks create | list | rotate | delete | install`,
  `quox wazuh incidents [--open] [--since] | show | close | diagnose | escalate`
  and `quox wazuh triage`. Writes go through one approval per call.
  *(unproven from the package)*
- `quox compliance reports list | show` (read): framework, period, score,
  status per control and sampled evidence ids. `quox compliance jobs list`, and
  jobs can now be named. *(unproven from the package)*
- `quox tool installed` and `quox tool uninstall`, to read back and undo a
  `quox tool install`. *(unproven from the package)*
- `quox approvals approve | deny | list` by id or short tail, `quox approvals withdraw`
  (the requester takes its own hold back), and `quox approvals call-me [status|on|off]`
  (needs the quox-voice licence).
- `quox connect <url>` with certificate pinning per profile (`--trust-cert`,
  `--fingerprint`), and `quox server install` (with `--dry-run`, `--yes`, `--json`).
- `quox notes seal init | status | new | open | edit | print`: ENQRYPT sealed
  notes. Encryption happens on your machine and the server stores only the
  envelope. *(unproven from the package)*
- `quox notes seal convert <id> --yes [--keep-title]` seals an existing note and
  purges its earlier plaintext from the server (revisions, embeddings, derived
  beliefs; human sessions only); `quox notes seal purge <id> --yes` reruns the
  purge. Both say that backups taken earlier still hold the old text until they
  expire. `seal edit` now takes the version from the sealed envelope, not from a
  server field, and the local rollback floor refuses a damaged or missing floor
  file instead of starting again from zero. *(unproven from the package)*
- `quox admin users verify-email <email> --reason` (step-up PIN).
- `quox memory sync`: Claude file memory is saved to Quox memory too
  (idempotent; credential-shaped text is refused).
- `quox inbox unread <id...>`, `quox x whoami | accounts`, `quox linkedin whoami`,
  `quox workflow create | apply | import-n8n --activate` (a plain create is not armed).

### Terminal UI (quoxon)
- New approvals and questions open by themselves as the walkthrough card.
- Approve verbs ask for the step-up PIN on a terminal; destructive approvals
  need the target name typed.
- Do not disturb and `/sleep` survive restarts; `/morningreport` gives a grouped
  digest of what arrived while you were away.
- `/mail` reads triaged email (read-only), `/outbox` queues `/say` sends that
  failed on connectivity and sends them in order once you are back online.
- Other-org approvals show on the bar, with a hint about how many more are waiting.
- A secret paste guard asks before it sends text that looks like a credential,
  and redacts it from history.
- Extensions hot-reload, and extension host contract v1 is out (panels, tabs,
  settings).

### Fixes
- An explicit `-p <profile>` with no session now fails, instead of quietly
  using the service key.
- `quox workflow update` finds engine workflows. `quox run list` fills in its
  columns again.
- Watch and loop streams back off and give up cleanly, instead of polling forever.
- Docs links point at quox.ai/cli.
