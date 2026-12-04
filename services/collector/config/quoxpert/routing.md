## Which sub-skill do I load?

| You want to… | Load |
|---|---|
| Understand the platform, concepts, service topology, "where does X live" | `quoxpert-core` |
| Drive Quox from the terminal (`quox` CLI + TUI): agents, workflows, chat, HITL, fleet, governance | `quoxpert-cli` |
| Wield Quox's tools from inside Claude via QuoxMCP (install + the 130+ RBAC-gated tools) | `quoxpert-mcp` |
| Build, run, or inspect workflows (quoxflow: nodes, AOCL pipeline, triggers, objectives, skills) | `quoxpert-flow` |
| Operate the agent fleet + governed SSH execution (QuoxBastion + quoxagent) | `quoxpert-bastion` |
| Build a `.quoxplugin` extension (the plugin SDK, plugin backends, publishing) | `quoxpert-plugin-sdk` |
| Read/verify governance evidence (AEE envelopes, AOCL layers, VOLT bundles, WARD chains) | `quoxpert-protocols` |
| Install / upgrade / back up / configure a Quox instance | `quoxpert-deploy` |
| Multi-instance fleet control across quox-boxes (monitor, enroll, checks, backups, governed delegation, QLOGS) | `quoxpert-qluster` |
| Turn an existing tool (MCP server, dashboard, chat-ops bot, script, agent) into a Quox plugin | `quoxpert-convert` |
| Understand what's shippable today for distributing/monetising a plugin (signing, licensing, what's not live yet) | `quoxpert-publish` |
| Search/cite a codebase, map blast radius, connect and index a repo (RepoBrain / Nucleus) | `quoxpert-repobrain` |
| Read or update a roadmap/stream (QuoxPlan), brief on a stream, script roadmap changes | `quoxpert-quoxplan` |
| SEO data for a Quox site: crawl health, GSC, orphans, the witnessed change log, `quox seo` | `quoxpert-quoxseo` |
| Attach a live session to an agent so it becomes that agent (adopt prompt/tools/memory, witnessed identity, persistent memory): `quox agent attach/exec/detach`, QuoxIdentity | `quoxpert-quoxidentity` |
| Operate/govern the RESIDENT agent (Quoxperticus): the OFF/OBSERVE/PARTIAL/FULL mode dial, `quox dev resident` + `quox dev supervisor`, hold-is-the-voice, witnessed turns, the honest execution boundary | `quoxpert-quoxperticus` |
| Run governed vulnerability scans (QuoxSecurity: engagements, verified in-scope targets, nuclei/nmap/httpx tools, findings, reports), `quox engagement` | `quoxpert-security` |
| Connect/manage an external service credential (QuoxVault: `quox vault`, folders, agent assignments, leases, rotation, the `vault_*` agent tools) | `quoxpert-vault` |
| Post to X (Twitter) through the governed HITL loop: `quox x` post/thread/delete/status, credential setup, budgets, campaign craft | `quoxpert-x` |
| Publish to LinkedIn through the governed HITL loop: `quox linkedin` post/comment/posts/org, pasted-token credentials with tracked 60-day expiry, image-by-URL | `quoxpert-linkedin` |
| Publish to Facebook Pages through the governed HITL loop (organic only, ads = META-ADS): `quox facebook` post/pages/posts/insights/lead-forms/leads, shared `meta` 60-day token | `quoxpert-facebook` |
| Publish to Instagram through the governed HITL loop (container flow, shared `meta` token via Page linkage): `quox instagram` verbs, 100-posts/24h quota | `quoxpert-instagram` |
| Publish to TikTok through the governed HITL loop (SELF_ONLY until app audit, 24h access token): `quox tiktok` verbs, draft + direct post | `quoxpert-tiktok` |
| Publish to YouTube through the governed HITL loop (8 gated writes, hourly token refresh with vault write-back, org media root, quota honesty): `quox youtube` verbs | `quoxpert-youtube` |
| Read/write governed markdown notes (NotesQ, the Brain2 notebook layer): `quox notes` ls/show/new/edit/search/facets/history/restore/rm/related, 409 conflicts, revisions | `quoxpert-notesq` |
| Find, add, call or email a PERSON without exposing their number (ContactsQ): `quox contacts` search/resolve/call/import/merge/erase/dsar/grants, agent contacts_* tools, approval + standing grants, uk-pecr-gdpr refusal codes | `quoxpert-contactsq` |
| Exact flags/usage for org, team, role, SSO, SCIM, domain, MFA, invite, webhook, consent verbs (`quox org`, `quox role`, `quox sso` ...) | `quoxpert-cli-org` |
| Exact flags/usage for platform verbs: admin, server, update, settings, config, backup, budget, llm-policy, provider, licence, mon | `quoxpert-cli-platform` |
| Exact flags/usage for governance and evidence verbs: governance, evidence, aee, volt, trace, done, engagement, approvals, inbox | `quoxpert-cli-governance` |
| Exact flags/usage for agent, assistant, tool, skills, plugin, powers, workflow, run, prompt verbs | `quoxpert-cli-build` |
| Exact flags/usage for memory, brain, entity, file, tag, conversation, actions, notes verbs | `quoxpert-cli-knowledge` |
| Exact flags/usage for contacts, mail, calendar, voice, quoxchat, qlarity, seo, x, youtube, discord, vault verbs | `quoxpert-cli-channels` |

## Install & connect (never paste a secret in chat)

- **Claude Code marketplace:** `/plugin marketplace add quoxai/quoxpert` then enable the `quoxpert` plugin.

## What Quoxpert is NOT

- **NOT QSKL**: QSKL / Crystals are Quox's *internal* procedural-knowledge system for its *own* agents. Quoxpert is for *your* Claude, about operating Quox.
- **NOT QuoxNucleus / repobrain**: that's a codebase-intelligence engine. Quoxpert *uses* it as a source for staying current, but it is not the skill.
- **NOT the `.claude/skills/*` dev slash-skills**: those are for engineers working *on* the Quox codebase. Quoxpert is for *operating* Quox.
- **NOT QUOX-DEEP**: that's UI-recording recipes for making demo videos.

