## When to use this sub-skill

- The user wants to script/automate Quox (CI, cron, shell pipelines).
- The user is on a box with Quox source or a shell but no MCP server configured.
- You need `--json`/`--quiet` machine-readable output to compose with `jq`/other tools.
- The user wants a fast terminal walkthrough (login → org → agent → workflow → inbox).

## When NOT to use this sub-skill

- Chat-driven fleet ops from inside Claude, wielding tools directly → `quoxpert-mcp`.
- Building `.quoxplugin` extensions → `quoxpert-plugin-sdk`.
- Platform orientation / "what is Quox" → `quoxpert-core`.
- Deep workflow-engine internals (node taxonomy, AOCL pipeline) → `quoxpert-flow`.

## Command map

| Command | Purpose |
|---|---|
| `quox admin` | Platform administration: config get, config set, agent-identity mint, email status, email setup, email test, key list, key create, key delete, key test, service list, logs, stats, retention config, retention cleanup, retention stats |
| `quox aee` | Agent Envelope Exchange protocol: store, get, query, conversations, stats |
| `quox agent` | Manage agents: list, get, create, update, delete, activate, deactivate, tool list, tool assign, tool revoke |
| `quox assistant` | Manage assistants: list, get, create, update, delete, deploy, fork |
| `quox login` | Authenticate with QuoxCORE: (no subcommands) |
| `quox logout` | End current session: (no subcommands) |
| `quox whoami` | Show current user and session info: (no subcommands) |
| `quox signup` | Create a new user account: (no subcommands) |
| `quox mfa` | Manage multi-factor authentication: setup, verify, disable, backup-codes |
| `quox account` | Your own account (password, session): password |
| `quox backup` | Manage backups: list, get, create, delete, verify, restore, schedule list, schedule create |
| `quox brain` | Query Quox Brain2 (vaults, notes, semantic search): search, status, usage, vaults, note |
| `quox budget` | Manage quoxflow spend/usage budgets (org, objective, execution, iteration scope): list, get, create, update, delete, usage |
| `quox build` | QuoxBuild: dispatch and inspect governed builds on dev servers: dispatch, status, targets, history, latest |
| `quox chat` | Chat with CommanderQ or any agent, streaming by default: (no subcommands) |
| `quox chat-status` | Check chat service status: (no subcommands) |
| `quox config` | Manage CLI configuration and profiles: profile list, profile add, profile use, profile remove, get, set |
| `quox consent` | Manage data processing consent: list, grant, history |
| `quox conversation` | Manage conversations: list, get, search, stats |
| `quox department` | Manage departments within divisions: list, create, update, delete |
| `quox dev` | Manage dev-mode (DEVSUITE) fleet hosts: enable, skills status, skills sync, sessions list, sessions new, sessions send, sessions pane, sessions kill, doctor |
| `quox discord [args...]` | Quox Discord Pro daemon: status |
| `quox doctor` | Run platform health diagnostics: (no subcommands) |
| `quox domain` | Manage org domain verification (team+ — DNS ownership proof): list, add, verify, remove |
| `quox done` | Quox DoneEngine: is this actually done, and what is the evidence?: check [subject], board, bar [pack], history [pack], packs, fetch |
| `quox engagement` | QUOX-SECURITY: engagement/scope objects: create <name>, list, show <id>, set-gripe-target <id>, add-target <id> <type> <value>, verify-target <id> <targetId>, check-policy <id> <targetValue> <capabilityRisk>, scan <id> <target> <tool>, discover-ports <id> <hostTarget>, tools, scan-async <id> <target> <tool>, job <jobId>, jobs <id>, report-finding <id> <targetValue> <title> <description>, findings <id>, verify-finding <findingId> <verdict>, resolve-finding <findingId>, report <id>, issue <findingId>, propose <findingId>, schedule, sync-issues <id> |
| `quox entity` | Manage entities in the knowledge graph: list, get, create, delete <id>, search, relate <fromId> <toId>, unrelate <relationId> |
| `quox file` | Manage files: list, upload, download, delete, stats |
| `quox fleet` | Fleet monitoring and management: status, summary, agents, gpu, tools, exec, host-update <hostId>, codex-provision <hostId>, rehome-agent <hostId>, watch |
| `quox governance` | Governance: policies, WARD chain, VOLT evidence + certification: policy list, policy get, policy pending-approvals, policy create, policy update, policy delete, policy validate, policy history, template list, template show, template conflicts, template enable, approval resolve, ward status, ward chains, ward entries, ward verify, evidence, traces, certify, cert get, cert for-run, cert list, cert stats |
| `quox policy` | Governance compiler (OPGOV): plain-language rule -> reviewed, armable policy: compile <rule>, list, arm <id> (human-gated; service keys refused) |
| `quox gripe` | File a one-liner complaint as a GitHub issue (via the GRIPE agent): (no subcommands) |
| `quox inbox` | Manage inbox and approval requests: list, get, respond, stats |
| `quox integration` | **DEPRECATED** — live alias of `quox vault`, kept for existing scripts: list, get, create, update, delete, test |
| `quox inventory` | Org agent inventory (the agent CMDB): agents, models, tool/credential grants, delegation, unused-grant drift (`--days <n>`, `--unused`, `--drift`) |
| `quox ladon` | Ladon, the office assistant (AQ-9H): status (READ: Ladon's AWARE feed state, the last brief, and YOUR commitment counts: open, at risk, overdue, waiting to confirm, owed to me, I owe; `-o json`). Collector `GET /api/v1/ladon/status`, person and org from the sign-in only. No brief exists until Phase 3 (`quox ladon brief` is planned, not live); `quox chat --agent ladon` arrives with the Ladon agent. The commitments themselves: `quox commitments list\|show\|add --source\|export\|transition\|confirm\|done\|drop` (transitions are a person's: an agent identity gets 403 human_required). Skill: `quoxpert-ladon` |
| `quox llm-policy` | View, set, and dry-run-validate the org LLM routing policy: get, set, test |
| `quox llm` | LLM provider status and failover: status |
| `quox mail` | InboxQ email management (distinct from `quox inbox`, which is the HITL approvals queue): connect (inline IMAP `--imap-host`/`--password-env`, or reuse a stored credential `--credential`), import (batch from CSV), sync, list (`--zone focus\|fyi\|auto\|screened`), zones, report (`--generate`), watch (list/add/active), propose, proposals, resolve, disconnect, accounts. Governed proxy to collector `/api/v1/inboxq/*`, org resolved server-side |
| `quox memory` | Manage memories: list, get, create, update, delete, search, stats, export, core, pin, unpin. `stats` is the ORG view (per agent, per writer; org admins) and falls back to your own login's rows; `stats --mine` is the old per-user count, which looks near-empty because agents write under their own identities (quox#1111) |
| `quox mon` | Monitoring: Docker fleet, Wazuh security, AGH-chain leaderboard, metrics: docker fleet, docker containers, docker container, docker logs, docker stats, docker stacks, docker df, docker action, wazuh status, wazuh agents, wazuh alerts, wazuh vulns, wazuh deploy-history, wazuh deploy-agent, wazuh deploy-bulk, wazuh active-response, agh-chain leaderboard, agh-chain agent, agh-chain events, metrics, config get, config cache, config grafana |
| `quox notification` | Manage notification settings: channels list, channels set |
| `quox nucleus` | Ask the codebase a question (RepoBrain, governed and audited): query <question...> (-t/--target <repo>, -n/--limit <n>) |
| `quox objective` | Manage objectives (autonomous multi-step goals): create, list, get, start, approve, checkpoints, approve-checkpoint, deny-checkpoint, halt |
| `quox open` | Open a quox:// URI in the dashboard or show CLI equivalent: (no subcommands) |
| `quox org` | Manage organizations: list, get, create, update, delete, switch, members list, members add, members update, members remove, divisions list, divisions create, divisions update, divisions delete, audit |
| `quox plan` | QuoxPlan: roadmaps, streams, phases, plans, timeline (governed proxy to the QuoxPlan server): roadmaps, list [roadmap], focus [roadmap], show <streamId>, timeline [roadmap], status <id> <status>, note <id> <text...>, phase <streamId> <verb> [rest...], plan <id>, move <roadmap> <id> <position>, add <json>, update <id> <field> <value>, rename <oldId> <newId>, stats [roadmap], completed [roadmap] |
| `quox doctor <name>` | Check a plugin against the dev-bundle DoD: 13-point chain + the five prohibitions. Machine evidence only; exit 0 green, 1 findings, 2 cannot evaluate.: (no subcommands) |
| `quox plugin` | Manage org-installed plugins: list, get, install, update, uninstall, mine, data list, data get, data set, data delete, secrets list, secrets set, secrets reveal, secrets delete, assign list, assign add, assign remove, trusted-keys list, trusted-keys add, trusted-keys remove |
| `quox powers` | Deploy and manage POWERS (MCP endpoint / hosted-repo tools): detect, deploy, deploy-repo, status, finalize, update, archive, restore, config, delete |
| `quox prompt` | Manage the user-owned prompts library: list, get, create, update, delete, versions, restore, export, import |
| `quox qlarity` | Qlarity: open a page, ask it a question, keep the receipt: health, allowlist, origins add <origin>, origins remove <origin>, inspectors, sessions, close <sessionId>, read <url>, eval <url> <script> |
| `quox quoxbox` | QuoxBox governed Mac-mini agent — status, workflows, tasks, HITL approvals: status, workflows, run, task, tasks, approve, deny, mode |
| `quox quoxchat` | Manage QuoxChat website widgets: widgets, availability, conversations, transcript, reply |
| `quox role` | Manage org custom roles (enterprise — RBAC): list, get, create, delete, capability add, capability remove, agent list, agent set, agent clear, tool list, tool set, tool clear |
| `quox run` | Manage workflow runs: list, get, create, cancel, resume |
| `quox scim` | Manage org SCIM bearer tokens (enterprise — IdP directory sync): tokens list, tokens create, tokens delete |
| `quox scope` | View scopes (read-only — use `quox org`/`quox team` to manage): list |
| `quox security` | Manage org security policy (enterprise — session, IP allowlist, MFA): session-policy get, session-policy set, ip-allowlist list, ip-allowlist add, ip-allowlist remove, mfa get, mfa set |
| `quox service` | Check service health and status: health |
| `quox health` | Check health of all QuoxCORE services (alias for `service health`): (no subcommands) |
| `quox setup` | First-time setup and configuration: status, admin, config, license activate, license link, license status, license deactivate |
| `quox skills` | Manage the quoxflow skill library (QSKL Crystals) + SkillRights surfaces: list (now with Licence column), show, run, review list/show/approve/reject, library list/add/remove, from-execution, promote-draft, rollback-to-version, protect (SKILLRIGHTS #478: governed sign + registry receipt), protections, disclosures (org rights ledger), sealed list/show/add/invoke (sealed execution pilot; add prints the binding honesty sentence) |
| `quox slot` | Manage DEVSUITE-SLOTS: checkout/release the fixed session addresses, say/read into a slot room: list, create, retire, checkout, release, heartbeat, assign, claim, say, read, peek, bridge list, bridge set, bridge clear |
| `quox sso` | Manage org SSO providers (enterprise — OIDC/SAML admin): providers list, providers get, providers create, providers update, providers delete, providers saml-metadata |
| `quox status` | Show platform health and status overview: (no subcommands) |
| `quox tag` | Manage tags: list, create, update, delete |
| `quox team` | Manage teams: list, get, create, update, delete, provision-room, members add, members remove |
| `quox tool` | Manage tools and tool catalog: list, get, create, update, delete, publish, catalog, exec <name> (--args, POST /api/v1/tools/execute), install |
| `quox trace` | Trace Replay & Visualization: assembled traces, simulation, comparison, replay sessions: list, get, simulate, compare, replay list, replay get, replay create, replay update, replay delete, replay delete-all, comparison list, comparison get, comparison create, comparison update, comparison delete, comparison delete-all, correlation list, correlation get, correlation create, correlation delete |
| `quox trigger` | View quoxflow trigger subscriptions (webhooks, schedules, events) and activate/deactivate workflows: webhooks, schedules, events, workflow-activate, workflow-deactivate |
| `quox vault` | Manage QuoxVault credentials: list, get, create, update, delete, set-default, test, test-all, stats, scan, activity, types, rotate, expiring, migrate |
| `quox volt` | VOLT evidence bundle verification and inspection: verify, inspect, export, fetch, summary, accept, acceptance |
| `quox safety` | Kill switch (per-agent E-STOP) + instance DEFCON: status, gate, estop, release, defcon, history |
| `quox watch` | Real-time monitoring dashboards: fleet, services |
| `quox webhook` | Manage org webhook subscribers (enterprise — team_event fan-out): list, create, rotate, delete |
| `quox workflow` | Manage workflows: list, get, create, update, delete, run, publish, steps list, steps set, apply, validate, import-n8n, import-objective |
| `quox tui` | Launch interactive TUI: (no subcommands) |
| `quox completion <shell>` | Generate shell completions (bash, zsh, fish): (no subcommands) |

### 1. First login + first org (from a fresh account)
Password policy: at least 12 characters, with an uppercase letter, a lowercase letter, a number and a special character. Credential verbs (login, signup, connect) run in the user's own terminal; chat hands over the command and never handles the password.
    quox signup --email demo@example.com --name "Demo User" --password-stdin   # type the password on stdin: a password in argv is visible
    quox login --email demo@example.com   # prompts for the password
    quox org create --name "My Org"
    quox org switch <org-slug>
    quox login --email demo@example.com   # re-login: picks up org-scoped JWT
    quox whoami
```
Account created for demo@example.com. Check your email for verification.
- Authenticating...
Logged in as demo@example.com
Created organization: Quoxpert Demo Org (quoxpert-demo-org)
- Authenticating...
Logged in as demo@example.com | Org: Quoxpert Demo Org (quoxpert-demo-org)
```

### 2. `status` vs `doctor`: health checks
    quox doctor
```
 ✓ Auth service         3101 (163ms)
 ⚠ Memory service       3103 (66ms) HTTP 401
 ✓ Collector            9848 (68ms)
 ✓ QuoxFlow             3200 (80ms)
 ✓ Files service        3102 (77ms)
 ✓ QuoxAgent daemon     9847 (48ms)
 ✓ Qdrant vectors       6333 (64ms)
 ✓ Auth token           valid (expires in 1h)

 7 passed  1 warning
```

### 3. Chat with CommanderQ (streaming by default)
    quox chat "Say hello in exactly 5 words" --no-stream
```
- Thinking...
Hello there, good day!
```

### 4-quick. Approve or reject an inbox item or tool approval (the flag people miss)
    quox inbox respond <itemId> --action approve|reject|defer|resolve [--comment "<why>"]

### 4. List and approve a pending HITL inbox item
    quox inbox list --status pending
    quox inbox get <itemId>     # alias: quox inbox show; prints the approval context block first (once 91d339805 is deployed)
```
No results.
```
```
Inbox Stats
─────────────────────
  open           0
  in_progress    0
  waiting        0
  resolved       0
  urgent         0
  overdue        0
  total_active   0
  unread         0
  flagged        0
  snoozed        0
```

### 4b. Connect an InboxQ mailbox and triage it (`quox mail`)

- **Creating a credential needs a SECRETS_WRITE profile.** The resident agent gets
  `403 forbidden`; run as a human/admin profile with `-p <name>` (e.g. `-p moo`). The
  `-p` flag must be on the create/connect command itself, not just a prior `quox -p moo login`.
- **Switch org FIRST or the mailbox lands in the wrong tenant.** `connect` uses the
  session's active org for BOTH the credential and the account. `quox org switch <orgId>`
  before connecting; `--org` alone only rewrites vault paths, not the server-resolved
  account org, so they can diverge. Recover: `mail disconnect <id>` + `vault delete <credId>`.
- **A first full sync is slow, not failed.** It runs the whole IMAP pull + classify in one
  request; the CLI shows real triage counts via `mail zones` even if the sync call looked
  slow. It completes server-side.
- **Background auto-sync is opt-in + operator-gated.** Per-org via `PUT /settings`
  (dashboard Settings), and the instance master flag `INBOXQ_SYNC_ENABLED=1` must be set;
  otherwise `mail sync` (manual) is the only path.
- **Global CLI staleness:** if `quox mail` returns `unknown command 'mail'`, the stable CLI
  git checkout origin/main`), but never clobber another session's WIP in it (quox#607).

### 5. Create an agent and inspect it as JSON
    quox agent create --name "Demo Agent" --agent-id demo_agent --level 2 \
      --domain demo --description "Example agent"
    quox agent list --json
```
Agent "Quoxpert Demo Agent" created.
```
```json
[
  {
    "id": "01JT7Q6SGH1YBM8VSXRAR4FHSG",
    "agent_id": "quoxpert_demo",
    "name": "Quoxpert Demo Agent",
    "level": 2,
    "status": "active",
    "domains": [],
    "capabilities": []
  }
]
```

### 6. Query the QSKL skill/crystal library and run one
    quox skills list
    quox skills run <sourceWorkflowId> --data '{"key":"value"}'
```
 ID                            Name                              Category               Edition
 01KRH1RY0FQQAFK30XGNGV3A1T    voice-transcribe-audio            voice/operations       stable
 01KRH1RXZZCR3JPAJ6MBPH3690    voice-segment-on-silence          voice/operations       stable
 01KRH1RXWVT2ENYWC5W0KHYAZD    vault-secret-rotate               security               stable
 01KRH1RXTXHYCKS6T5HB5XNW7W    prom-range-query                  ops/health             stable
```

### 7. Save and search memory
    quox memory create --type fact --content "nginx runs on docker01" --tags infra,nginx
    quox memory list
    quox memory search --help    # see flags for query/type/tag filters
    quox memory core             # the core set every chat turn carries (pinned + auto-promoted), with the reason
    quox memory pin <id>         # pin into the core set; `unpin` removes it and stops auto-promotion
```
Memory saved.
```
```
 ID                            Type    Content                                 Tags              Created
```

### 8. Browse the tool catalog and check the credential vault
    quox tool catalog
    quox vault types
    quox vault list
```
 ID            Name             Description
 openai        OpenAI           GPT models, embeddings, and DALL-E
 anthropic     Anthropic        Claude models and API
 elevenlabs    ElevenLabs       Text-to-speech and voice cloning
```

### 9. Deploy a live MCP endpoint as a governed POWERS agent
    quox powers detect --url https://example.com/mcp
    quox powers deploy --url https://example.com/mcp --agent-id my_mcp_agent \
      --name "My MCP Agent" --auth-kind bearer --auth-value "$MCP_TOKEN"

### 10. Export → edit → re-apply a workflow declaratively
    quox workflow get <id> -o json > wf.json     # or: quox workflow export, if your version has it
    # edit wf.json, top-level {name, definition:{name, nodes:[...], edges:[...]}}
    quox workflow apply -f wf.json               # POST if no id, PUT+diff-preview if it has one
    quox workflow validate <id>                   # validates the STORED workflow, not the local file

### 11. Track a fleet across hosts
    quox fleet status
    quox fleet summary
    quox watch fleet --interval 5

### 11a. Fleet monitoring (`quox mon`, distinct from `quox monitoring`)
    quox mon docker fleet
    quox mon docker containers --host <hostId>
    quox mon wazuh agents
    quox mon agh-chain leaderboard

### 11b. Uptime Kuma with VIGIL (`quox kuma`)

```
quox kuma status [slug] [--all]              # every monitor grouped: state, ping, 24h/30d uptime (bare `quox kuma` = status)
quox kuma down [slug] [--all]                # only monitors not up; exit 0 all up, 3 any down, 1 error
quox kuma uptime [slug] [--all] [--below <pct>]   # per-monitor uptime, worst first
quox kuma refresh                            # bust the live-state cache, re-scrape public status pages
quox kuma monitors list                      # id, active, type, name, target, interval
quox kuma monitors get <id>                  # one monitor in full
quox kuma monitors add --name <name> --type http|keyword|port|ping|dns [--url <url>] [--hostname <host>] [--port <n>] [--interval <seconds>] [--keyword <text>]
quox kuma monitors edit <id> [--name ...] [--type ...] [--url ...] [--hostname ...] [--port ...] [--interval ...] [--keyword ...]   # only the flags you give change
quox kuma monitors pause <id>
quox kuma monitors resume <id>
quox kuma monitors remove <id>
quox kuma coverage [--all]                   # what is monitored vs what is not
quox kuma coverage show
quox kuma coverage propose <name...>
quox kuma maintenance list
quox kuma maintenance open --title "<text>" --for <minutes> --monitors all|<id,id>|tag:<name> [--start <iso>]
quox kuma maintenance end <id>
quox kuma hooks list|create|delete           # create prints the secret ONCE: write it to a 0600 file
```

```
quox kuma sla --month <YYYY-MM> [--out <file>]       # calendar month in UTC, signed bundle
quox kuma sla --from <iso> --to <iso> [--out <file>] # explicit range, end exclusive
quox kuma sla list                                   # this org's stored SLA reports
quox kuma sla verify <report-id>                     # recompute hash, check signature via the collector
quox kuma sla verify <bundle-file> [--public-key <base64>]   # fully offline; pin a raw 32 byte Ed25519 key
```

- `sla verify` exits 2 when the report does NOT verify.
- Identical pending writes join one approval.
- Setup: an `uptime_kuma` vault credential (base_url, username, password, optional totp_secret) in the org. A private-network Kuma needs `quox server config lan-targets on` (instance admin). Agents cannot create vault secrets: a human pipes the JSON into `quox vault create --type uptime_kuma --credentials-stdin`.
- `status` reads the vault Kuma, not the old `/api/v1/monitoring/uptime-kuma/status/:slug` public-status-page path (legacy, can be stale).
- A delete answered with HTTP 403 and `pending:true` plus an approvalId is an approval, not a dead token.
- A fresh attach token may 403 until the first `quox agent attach-heartbeat`.
- In chat, ask VIGIL: `quox chat --agent beacon "what's down?"`. It reads, diagnoses, verifies SLA reports and files writes for approval.

### 11c. Attach this session to an agent
```
quox agent attach <agentId> [--ttl <sec>] [--force] [--label <session_label>] [--no-slot] [--no-keep] [--no-prime] [--no-adopt]
quox agent attach-status <agentId>                     # current lease
quox agent exec <agentId> --tool <name> --input '<json>'   # run one tool AS the attached agent (witnessed)
quox agent detach <agentId> [--handoff-text "<note>" | --handoff <file>] [--force-detach] [--no-brain-note]
quox agent detach <agentId> --lease <leaseId>          # release a lease when the local attach kit is gone
quox agent grant-attach <agentId> <userId>             # org admin: allow a user to attach
quox agent list-grants <agentId>
quox agent bind-slot <agentId> <slotName>              # org admin: bind the agent to a durable slot address
```

- Attach leases the agent, fetches its attach kit and installs it locally; the default prints an adoption block so the session takes the identity.
- `--ttl` default 900 seconds; a background keeper heartbeats the lease every 5 minutes until the session exits (`--no-keep` disables it).
- `--force` takes over a lease held elsewhere.
- Plain `quox` verbs then run AS the agent when `QUOX_AS=<agentId>` is exported (or `--as <agentId>`).

### 11d. Connect an AI provider
```
quox provider list                                     # which providers this org can use and how each is connected
quox provider connect <kind> --key-from-stdin          # keyed provider: openai, anthropic, openrouter, huggingface, groq, together
quox provider connect <kind> <url> [--model <model>] [--yes]   # self-hosted: ollama, lmstudio, vllm, custom
quox provider test [kind]                              # test the stored connection (default: every connected provider)
quox provider install claude-code|codex [--yes]        # instance admin: install the vendor CLI on the server
```

- Pipe the key on stdin (`--key-from-stdin`) or answer the hidden prompt in a terminal; NEVER pass a key as an argument and never paste one into chat.
- Quox runs in containers: for a self-hosted provider `127.0.0.1` / `localhost` means the Quox container, not your machine. Use the host's LAN IP, e.g. `http://192.0.2.10:11434`.
- `--yes` confirms connecting to an address on a private network (the server still checks and audits it).
- Provider keys are stored in the vault; `provider connect` is the verb for it, not a hand-made vault credential.

### 11e. Generate an image (`quox image generate`, provider fallback)

```bash
quox image generate "a calm blue pool at dusk, hero banner" --aspect-ratio 16:9 --out hero.png
quox image generate "square logo mark" --provider openai --out logo.png   # only that provider, no fall-through
quox provider list                                                        # which image providers this org has connected
```

- It runs the same governed tool chat uses (`gemini_image_generate`), so the receipt and the fallback behave identically in both.
- Providers are tried in order: Gemini, then OpenAI. Only providers the org already connected are used; nothing is added and nothing is bought. On a quota, billing, key or availability error it falls through to the next and prints which provider made the image.
- A prompt blocked by safety filters does not fall through (another provider would not fix it). The message says so plainly.
- If none can make an image the error lists each provider tried and why (for example `Gemini: credits exhausted (HTTP 429); OpenAI: not connected`) and the command to fix it: `quox provider connect openai --key-from-stdin`, or `quox vault create --type gemini --label gemini --credentials-stdin` after topping up Gemini billing. Quote that error to the user, never a generic failure.
- `--provider` accepts `gemini` or `openai`. `--count 1-4`. Several images are saved as `name-1.png`, `name-2.png`.
- The verb is classed `write` (it spends provider credit), so an agent calling it through `quox_cli` gets an approval card.

### 12. Inspect governance evidence and traces
    quox governance evidence
    quox trace list
```
 ID                            Type             Correlation                     Workflow
 01KX7T7J1HH2CHW6GSRZZ8AZC5    data_snapshot    wf-forge-heartbeat-JVSX285K     forge-heartbeat
```
```
 Run ID                           Actor         Outcome     Layers    Decisions    Denied    HITL
 SESSION_ENV_MRFX5N2D_3Y7MWREC    anonymous     complete    11        0            no        no
```

### 12a. Compile and arm a governance rule (OPGOV policy compiler)
    quox policy compile "deny any agent from deleting a vault credential without a human approval"
    quox policy list
    quox policy arm <id>

```
```

### 12c. Org-wide agent inventory (the CMDB sibling of `quox reach`)
    quox inventory
    quox inventory --days 7
    quox inventory --unused          # SLOW at org scale: minutes, not seconds
    quox inventory --drift           # diff against the last stored snapshot, store this as new baseline

### 12d. QuoxHats: inspect, reset a built-in, and make your own custom hats (quox#721, CUSTOM-HATS)
    quox hat list                       # key, rev, template status, authz mode, privileged, tool counts + org enforcement/selection
    quox hat show default               # id OR key: explicit tools, bundles, connector families, authz allow/deny, revision history
    quox hat show default --rev 5       # a historical revision (GET .../quoxhat/hats/:id?revision=5)
    quox hat reset default --yes        # org-edited built-in -> current template (drops org edits; audited; needs manage-settings)
    quox hat upgrade default --dry-run  # 3-way merge preview: template vM -> vN, org changes kept, conflicts, held widening (writes nothing)
    quox hat upgrade default --yes      # apply that merge: one system-authored revision, history kept, audited quoxhat.hat.template_merged

- create/edit/delete are CUSTOM hats only and need the existing hat-edit permission (org manage-settings), or
  ownership for `--private`. Every write appends a revision and audits `quoxhat.hat.created|updated|deleted`.
- create adds `delegate_to_agent` + `agent_directory` when the hat lists agents, and sets `tools.offer: members`
  (an orchestrator turn is offered only the hat's members). Authority is unchanged: permissive keeps every agent's
  own grant. `--mode restrictive` authorizes only the listed tools for EVERY agent under the hat, its own agents
  included when delegated to, so it can strip them: use it on purpose only.
- Under an ENFORCED org, a hat with agents narrows each turn: the prompt roster and `agent_directory` name only the
  hat's agents and delegation to others is refused. Proof line: `docker logs quox-collector | grep "context scope turn"`
  (`agents_in_scope=sentinel,cipher offer=members pool=11` vs `agents_in_scope=all pool=300` on Default), and the
  witnessed `quoxhat.manifest.resolved` envelope carries `agents_in_scope`. In preview orgs nothing narrows.
- Gotcha: the org default hat cannot be deleted (409 hat_is_org_default); move the default first. A key taken by a
  built-in (e.g. `marketing`) cannot be reused: pick another key.
- Gotcha: after a mid-conversation hat switch the resumed CLI session is not told the hat changed, so the model may
- In the window: `/hat new` walks name, starting hat, agents (y/N/c cards); `/hat edit <hat>`, `/hat delete <hat>`.

### 13. Run an interactive session on a dev host (`quox dev sessions`)
    quox dev enable <host>
    quox dev sessions list <host>
    quox dev sessions new <host> --name build --backend claude
    quox dev sessions send <host> <sessionId> "npm test"
    quox dev sessions pane <host> <sessionId>
    quox dev sessions kill <host> <sessionId>

### 15. QuoxBox: governed Mac-mini agent (status, workflows, HITL approve/deny)
    quox quoxbox status
    quox quoxbox workflows
    quox quoxbox run <workflow>
    quox quoxbox tasks
    quox quoxbox task <taskId>
    quox quoxbox approve <approvalId>
    quox quoxbox deny <approvalId>
    quox quoxbox mode <readonly|propose|actuate>

- **Recall before re-deriving:** `quox brain search "<q>" --brief` prints the 🌌 header plus one
  line per hit naming WHAT it found and FROM WHERE (`saved memory`, `past session`, `QuoxPlan`,
  `git history`), with a note id prefix to cite. The table form (no flag) is for humans browsing.
- **The scoreboard is `quox brain usage`** (Grounding block): answers citing a retrieved note,
  notes cited/retrieved, `last_grounded`. That number, not vibes, says whether Brain2 is used.
  Agent answers cite `[K1]` (auto-injected context) / `[B1]` (quoxbrain_search tool) handles;
  grouped forms like `[B2, B3]` count.
- **Health of the corpus:** `quox brain status` shows counts per vault. A huge vault is not a
  `enc:v1:` ciphertext policy rows, duplicate tool pings, fleet heartbeat errors). Sample a feed
  before trusting it.
- **Feed sources have no CLI verb yet (quox#683).** List/toggle via the collector:
  `GET/PUT /api/feed/sources[/:sourceType]?org_id=<org>` with `{"enabled":false}` (service key,
  run from inside quox-collector; never print the key).
- **Resync the file corpora** (Agent Memory / Docs / Git have no scheduler until the
  `deploy/quoxbrain-readers/` timer is installed): from `services/quoxbrain`,
  `INTERNAL_SERVICE_KEY="$(docker exec quox-collector printenv INTERNAL_SERVICE_KEY)" QUOXBRAIN_URL=http://127.0.0.1:3106 node readers/run.mjs --reader automemory --org <org> [--dry-run]`
  (also `docs`, `git`). Idempotent. Gotcha: the git reader re-added 1000 commits as new notes (quox#686).
- **Never rebuild quoxbrain during a long delete/purge:** the recreate kills the transaction
- **Cold start:** the dense cache warms ~80s after every quoxbrain restart (yielding, healthy);
  the first search of a NEW query can serve `retrieval: fts` while its embedding lands.

### LUCID situational awareness (`quox lucid`, alias `quox aware`; core, free)
- **Orient first:** `quox lucid` prints the situation in four fixed sections (NEEDS YOU ranked
  with wait + gates / CHANGED SINCE YOU LAST LOOKED / IN MOTION / WHAT I CANNOT SEE) and ADVANCES
  your cursor. Use `--no-advance` to peek without consuming, `quox lucid since 3h` (or a seq) for
  a window that never advances, `--json` for the structured object.
- **Drill down:** `quox lucid subjects [--ledger social|vital|operational|intentional|security]`,
  `quox lucid feeds` (who is speaking, silent, failing, never heard), `quox lucid journal --after <seq>`.
- **Feeding it:** host gatherers POST `/api/internal/lucid/events` (service key) with
  `{org_id, events, snapshots, expected_feeds}`; a user-auth POST to `/api/v1/lucid/events` is
  forced to feed `user:<id>` (cannot impersonate a system feed). On this box the gatherer is the
  `quox-lucid-gather` user timer (source `quox-dashboard/scripts/lucid/`, installed copy under
- **Gotchas:** put volatile numbers in `state`, never in `summary` (a changed summary is a journal
  row: elapsed timers turn the journal into noise). Pass `state.since` (when the SOURCE says the
  status began) so waits are real, and keep `ts` = observation time or the subject goes stale at
  once. Only send a snapshot when the read succeeded: an empty snapshot retracts everything.
  `/api/v1/awareness/summary` (v0) is a compat alias whose `text` is now the LUCID situation.

## Output contracts & scripting

- `-o/--output <table|json|csv|quiet>` on read commands; `--json` is shorthand for `-o json`;
  `-q/--quiet` prints IDs only (one per line, pipe-friendly).
- `--org <slug>` overrides the active org for a single invocation without switching context.
- `--debug` prints the exact HTTP method/URL/body and the raw response: the fastest way to
  diagnose a 400/401/403 without guessing.
- `--dry-run` shows what a mutating command would do without executing it; `-y/--yes` skips
  confirmation prompts (needed for CI).
- Exit codes: 0 on success, non-zero on any error (including `pending_approval` outcomes: check
  the message, not just the exit code, to distinguish "needs a human" from "actually failed").
- `quox inbox respond <id|approvalId>` on a card that is already decided prints
  `✔ Already approved by <who> at <time>; nothing to do.` and exits 0 when the outcome matches.
  If it does not match, it prints `✖ ... your reject was not applied.` and exits 6. Not found exits 5.
  The auth respond route answers a closed card with 400 `code: already_resolved` + `resolution`
  {outcome, resolved_by_name, resolved_at, matches}. It also resolves a tool approvalId
  (aee_correlation_id) on GET and on respond, whatever the card's status. Gotcha: run it from an
  AGENT profile (e.g. the default `resident`) and the card is invisible to you (404). The respond
  then reports "Only a person can approve or reject inbox items"; use `quox -p <human> ...`.

```
quoxpert_demo	Quoxpert Demo Agent	active
```

## Gotchas

- **`quox gripe` says "a platform authorization step failed (membership verify or credential resolve did not answer)"?**
  If your gripe TEXT contains 403/503/429 or the word "membership", that is the CLI misreading your own words echoed
  in words ("forbidden by the allowlist"), or pass `--yes` (deterministic filing). Without `--yes`, gripe only proposes.

- **HITL from a chat tool call:** the agent gets an `approvalId`, but `inbox respond` takes the
  INBOX ITEM id (find it via `quox inbox list --awaiting-human`, which is see-only for agents).
  The `ops.tool.executed` envelope written when the call is HELD says `success:true` (quox#708);
  it is not proof that the command ran.
- **Note ids:** `--brief` prints 8-char prefixes that `quox brain note` cannot resolve; use `-o json` (works on
  brain verbs though not listed in `--help`) to get the full 40-char noteId before chaining.
- **Search can decline on purpose:** `insufficient: true` with `relevance.ungrounded: [...]` means the question
  names something (a product, codename) none of the top results mention. The hits are still returned, flagged.
- **`quox brain read <id>` only reads NotesQ (editable) notes**; any feed-ingested note (memory, quoxplan,
  commit, transcript) returns 404 there. Use `quox -o json brain note <id>` for the full body of any note
- Auth tokens are per-profile/per-instance; run `quox whoami` before blaming RBAC on a 403.
- Approval-gated commands return `pending_approval`, not a hard failure: poll `quox inbox list`.
- `quox status` can 401 on the collector's aggregate health endpoint even with a valid session;
  `quox doctor` (per-service) is the more reliable check, see Recipe 2.
- TUI (`quox` / `quox tui`, no subcommand) vs scripting mode are different code paths. Never
  screen-scrape the TUI; every capability it shows also has a scriptable subcommand.
- A brand-new org starts with zero agents/workflows/inbox items but one auto-installed
  first-party plugin (`star-alignment`); `No results.` is expected, not broken.
- `org switch` on a token issued before the org existed 403s with `not_org_member`. Re-run
  `quox login` after `org create`/`org switch` to get an org-scoped session (Recipe 1).

## Needing a human: quox ask

```
quox ask --session <YOUR SESSION NAME> --title "<what, one line>" --why "<simple why>" \
  --options "a: Ship now|b: Wait for review|c: Drop it" --recommend a --default b --expires 2h --wait
quox ask --session <NAME> --title "Delete the old branch?" --yn --wait      # yes/no shorthand
```

- The human sees WHO (your session), WHAT, WHY and the options in `/approvals`, and answers with `/answer 3 b "after Friday"` (or `/approve 3`, `/deny 3 <reason>` for y/n).
- `--wait` blocks, prints heartbeats on stderr, then the chosen option key (and any note) on stdout with exit 0. Exit 2 means expired or denied: do NOT guess the answer, stop or take the safe path. `--default` is shown to the human, never applied for you.
- Without `--wait` it prints the decision id. Later: `quox ask status <id>` or `quox ask wait <id>`. If you hold a slot, the answer is also posted there.
- `--high-risk` makes the answer need the human step-up PIN. Plain decisions are not approvals of an action and need none.
- Keep `--why` simple: one or two sentences a human can decide from without opening your terminal.

```
quox slot say hitl --room --session <YOUR SESSION NAME> \
  "Needs your npm OTP to finish the SDK 0.2.1 publish."
```

- `--run` is ONE command on ONE line, max 2000 characters, no control/bidi characters (rejected 400 server-side and by the CLI). The collector stores it verbatim and never executes it.

## Tips users see

- **Pick a conversation up again**: `/resume` (stable; shows: always)
- **Compact a long conversation**: `/compact` (stable; shows: always)
- **Copy the last code block**: `/copy code` (stable; shows: always)
- **See tokens and cost**: `/cost` (stable; shows: always)
- **Choose the provider and model**: `/model` (stable; shows: always)
- **The model chooser**: `/model` (beta; shows: always)
- **Favourite models**: `/model fav add` (beta; shows: always)
- **Run a shell command with !**: `!ls` (beta; shows: always)
- **Every live session in one view**: `/sessions all` (stable; shows: always)
- **Run Doctor**: `/doctor` (stable; shows: always)
- **File a gripe**: `/gripe` (beta; shows: always)
- **Turn a workflow into a Crystal**: `/crystal` (beta; shows when: crystals)
- **The skills library**: `/skills` (beta; shows when: skills)
- **InboxQ sorts your mail**: `quox mail zones` (beta; shows when: mail)
- **A durable address for this session**: `/slot` (stable; shows when: slots)
- **What is ready here**: `/capabilities` (stable; shows: always)
- **Let policy pick the model**: `/model auto` (beta; shows: always)
- **Name this session**: `/rename` (stable; shows: always)
- **Sessions from the shell**: `quox sessions` (stable; shows: always)
- **The dragon explains**: `/dragon explain` (stable; shows: always)
- **Find an email by asking**: `quox mail list` (beta; shows when: mail)
- **Budget your spend**: `quox budget` (beta; shows: always)
- **Share ! output with Quox**: `/share` (stable; shows: always)

## Status rows: `quox rows` (CLI) and `/row` (window)

- Sources: `url` (no credentials sent to other hosts), `quox` (a path on your own Quox, `{org}` filled, your session),
  `plugin` (GET /api/v1/plugins/<id>/<path> via the collector proxy), `cmd` (this machine only). url/quox/plugin sync
  to the account; cmd never syncs, never shares, and an imported one needs `--trust-commands` + a y per command.
- No template = the contract `{text, label?, value?, tone?, trend?, link?}` (tone colours + glyph, bold value, trend arrow).
  `quox rows test --quox <path>` on JSON that is not a row lists the template fields.
- Secrets are refused at add/edit/share/import (token/key/sig params, token-shaped values, bearer in a command).
- From chat (quox_cli) `rows add|edit|test|import` and `rows list --now` are NEVER (SSRF/shell on the server); `rows list` reads.
- An open window re-reads within 60 s; `/row reload` at once. `/row new` / `/row edit <id>` are y/N card walks with a preview.
- Gotcha: a quox CLI from before ROWS drops a row with no template. Keep a template on rows a not-yet-updated CLI reads.

## Gotcha: quox window rows (`/row`)
- URL rows live in the user's server preference `quoxonRows`; the profile's `row_prefs` in config.json is only an offline cache and is overwritten from the server on every start. Editing config.json does nothing (use `quox rows`).
- A command row has a 5 s budget. Anything slow (a big board fetch) must serve a cache and refresh in the background, or the row shows stale data with a "⚠ old" marker forever.

- `quox chat` (legacy) runs a NON-streaming route (turn ids `CLI_...`, no warm CLI pool, no cli_init/first_text timing). It does not reproduce what the TUI does.
- Use `quox -p <profile> --print "<msg>" --agent <id> --turn-id QXN_<ms>_<tag> --output json` instead: same QXN_ stream path as the TUI, and the `--turn-id` lets you grep the exact `[TurnTiming] turn=<id> phase=summary` line in `docker logs quox-collector`.
- `--conversation <id>` must name an EXISTING conversation (a fresh UUID fails with "conversation not found"). Create it with a first turn and read `conversation_id` (QXC_...) from the JSON output.

## Offload: run heavy commands on a pool worker (lease, status, renew, release)

```bash
quox offload -- npm test                 # run on the shared worker (leases one if you have none)
quox offload --dir ./my-project -- make  # sync a specific directory
quox offload status                      # vmid, ip, lease expiry, synced dirs
quox offload --fresh -- true             # renew: release the current worker, lease a new one, reinstall deps
quox offload release                     # release (destroy) your worker via the pool
quox offload --worker big -- make        # your own named worker (own lease and size)
quox offload status --worker big         # status of the named worker
```

| Flag | Meaning |
|------|---------|
| `--dir <path>` | directory to sync (default: git toplevel of the current directory) |
| `--fresh` | release the current worker, lease a new one, reinstall dependencies |
| `--worker <name>` | use your own named worker instead of the shared one (or set `QUOX_OFFLOAD_WORKER`) |
| `--cores <n>` / `--memory-gb <n>` / `--disk-gb <n>` | size of a newly leased worker |

- Check the leaf CLASS the policy assigns: the method scan reads the whole command FILE, so a read verb sharing a file with a PATCH verb (e.g. `research domains list` beside `add`/`remove`) comes out `write`. Fix it with a reasoned entry in `OVERRIDE` in scripts/matrix/leaf-policy.mjs; never hand-edit the JSON.
- Writes that change what agents may fetch or do should be `write` (approval card from chat, a direct ask exempt), not `read`.
- Run the regeneration on <dev-box> with `quox-deps` linked: offload false-reds the cli-parse checks.

