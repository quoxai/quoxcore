## When (not) to use this sub-skill

- Scaffolding a brand-new plugin with no existing code, or the deep
  manifest/`pluginApi`/build mechanics once you've picked a template →
  `quoxpert-plugin-sdk`.
- Distributing or licensing a plugin once it's built → `quoxpert-publish`.
- Deploying a trusted MCP server as a governed agent with no plugin at all →
  `quoxpert-mcp` (`quox powers`).

## Tool-type triage matrix

| Your tool looks like… | Best-fit template | Why |
|---|---|---|
| An MCP server (stdio or HTTP, answers `tools/list`) | `create-quox-plugin --from-mcp` (scaffolds `specialist-agent`), or skip scaffolding and use `quox powers deploy` if you don't need custom UI | Introspects the server's real tools instead of you hand-writing tool wiring |
| A monitoring dashboard (polls a service, shows status; Grafana/Prometheus/Uptime-Kuma-style) | `monitoring-dashboard` | Vault-backed config, polling loop, license gate, status badges built in |
| A chat-ops bot (Slack/Discord/Telegram commands that trigger actions) | `service-bridge` or `specialist-agent` | OAuth vault plus a persona; your bot commands become agent tool calls instead of a bespoke command parser |
| A vertical AI agent you already run standalone | `specialist-agent` | Persona, tools, DEFCON/autonomy/budget/schedule come for free instead of you building them |
| A folder of devops/automation scripts | `fleet-management` | Safety gates plus AEE audit plus agent tools, matching the destructive-action shape those scripts usually have |
| A report-scraper or small paid micro-SaaS | `enterprise-extension` | Memory API, AOCL events, Docker backend, tiered limits/usage meters |

## Quoxification assessment (run this before scaffolding anything)

1. **Auth & multi-tenancy.** Does it have per-organisation isolation today?
   Wrapped in Quox, every user/data/config path is org-scoped automatically.
2. **Durable persistence.** Is state sitting in a local file, SQLite, or
   in-memory, gone on redeploy? `quox plugin data` (via `pluginApi.storage`)
   is server-side, per-plugin, durable across restarts.
3. **HITL approval.** Does it run destructive actions with no human gate
   today? The manifest's `safety` block (`requiresApproval`) wires that in.
4. **Agent chat.** Is it driven by a bespoke CLI or command syntax today?
   The `specialist-agent` shape gives it a persona any Claude session (or
   Quox's own chat UI) can drive conversationally instead.
5. **Evidence protocols.** Does it log anything auditable today?
   `pluginApi.aee.emit()` gets you a tamper-evident audit trail for free.
   See `quoxpert-protocols` for what that data means once you're emitting it.
6. **Distribution.** Is there a versioned, installable package today?
   `.quoxplugin` gives you that (see `quoxpert-publish` for what shipping it
   further than one customer actually looks like right now).

## Two routes: full plugin vs protocol SDKs only

- **Full plugin conversion** (this skill + `quoxpert-plugin-sdk`): the tool
  moves *into* Quox: sidebar, agent chat, HITL, multi-tenancy, all of it.
  This is the right call for almost everything in the triage matrix above.
- **Protocol SDKs only ("publishing at launch")**: for a team that doesn't
  want to wrap their tool in Quox at all, just have their *own* service speak
  the evidence formats natively (emit AEE envelopes, verify WARD chains,
  reason in AOCL layers). Today AEE/AOCL/VOLT/WARD are open specs, not
  packaged libraries (see `quoxpert-protocols`); language SDKs are planned
  to ship alongside Quox's public launch, not published yet. If a user wants
  "just the evidence format, not the platform," point them at the spec repos
  and be upfront that there's no installable SDK today.

## The `--from-mcp` fast path

```bash
npx create-quox-plugin my-agent --from-mcp "node my-mcp-server.js"
```

- **No plugin marketplace yet.** Distribution today is a direct file handoff
  or sideload install (`quox plugin install`); see `quoxpert-publish`.
- **npm publish is pending** for the SDK packages. Install today by running
  `npx create-quox-plugin` against the project's git source, not a published
  npm package name.
- **Non-React frontends aren't supported.** A plugin's browser bundle
  assumes React (externalised via `window.__quoxSharedDeps`), so a
  Vue/Svelte/vanilla-JS dashboard needs its UI layer rewritten; the backend
  logic usually ports over unchanged.
- **Backend hardening is in progress.** The same-origin gateway model
  (`pluginApi.fetch`) is solid, but check `quoxpert-plugin-sdk`'s Gotchas
  before shipping a plugin that handles sensitive third-party credentials.

## Where to go next

- Scaffold, build, sign, and install → `quoxpert-plugin-sdk`
- Distribute or license a finished plugin → `quoxpert-publish`
- Deploy a trusted MCP server as an agent with zero code → `quoxpert-mcp`
  (`quox powers`)
- Understand the evidence your converted tool can now emit →
  `quoxpert-protocols`

