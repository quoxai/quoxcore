/**
 * 'v1.*' endpoints — extracted from the former monolithic
 * cli/lib/api/endpoints.js as part of the per-domain fragment split.
 * See cli/lib/api/endpoints/index.js for aggregation + the fragment convention.
 */

export const v1 = {
  // QUOXON E1: what this Quox can do for the caller's org (installed |
  // requires_setup | unavailable | planned), from real health, licence,
  // install and provider signals. Org comes from the token.
  'v1.capabilities': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/capabilities`,
    tags: ['live-safe'],
  },
  'v1.settings.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/platform/settings/flags`,
    tags: ['live-safe'],
  },
  'v1.settings.capabilities': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/platform/capabilities`,
    tags: ['live-safe'],
  },
  'v1.settings.set': {
    method: 'PATCH',
    service: 'collector',
    path: ({ key }) => `/api/v1/platform/settings/flags/${encodeURIComponent(key)}`,
    tags: ['live-write'],
  },
  'v1.settings.history': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/platform/settings/flags/history`,
    tags: ['live-safe'],
  },
  'v1.agents.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/agents`,
    tags: ['live-safe'],
  },
  // SDK-AGENT-ENROL: mint a single-use, host-bound enrolment token for the
  // caller's session org (human org admin only). Used by `quox fleet enrol`.
  'v1.agents.enroll.issue': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/agents/enroll/issue`,
    tags: ['admin-write'],
  },
  // SDK-FLEET-UNENROL: revoke a host's per-host credential in the caller's
  // session org (human org admin only). Used by `quox fleet unenrol`.
  'v1.agents.enroll.revoke': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/agents/enroll/revoke`,
    tags: ['admin-write'],
  },
  'v1.fleet.status.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/status`,
    tags: ['live-safe'],
  },
  'v1.fleet.summary.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/summary`,
    tags: ['live-safe'],
  },
  // quox#460 — proxies Bastion's own host registry (GET /api/v1/hosts on
  // gw-01:9850), NOT the quoxagent heartbeat set fleet/status|summary|
  // agents.list count. Bastion knows hosts with no agent installed too.
  'v1.fleet.hosts.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/hosts`,
    tags: ['live-safe'],
  },
  // quoxbastion#34 — `quox fleet ping [host]`: governed Bastion host-state
  // refresh (org admin; emits a quox.fleet.ping evidence envelope).
  'v1.fleet.ping': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/ping`,
    tags: ['admin-write'],
  },
  // BASTION-JANUS P3 — `quox fleet recipe list|show|add|remove|run`: the org's governed fleet
  // recipe library. run hands the rendered recipe to the collector's ssh_exec gate (one card).
  'v1.fleet.recipes.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/recipes`,
    tags: ['live-safe'],
  },
  'v1.fleet.recipes.get': {
    method: 'GET',
    service: 'collector',
    path: ({ name }) => `/api/v1/fleet/recipes/${encodeURIComponent(name)}`,
    tags: ['live-safe'],
  },
  'v1.fleet.recipes.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/recipes`,
    tags: ['admin-write'],
  },
  'v1.fleet.recipes.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ name }) => `/api/v1/fleet/recipes/${encodeURIComponent(name)}`,
    tags: ['admin-write'],
  },
  'v1.fleet.recipes.run': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/recipes/run`,
    tags: ['live-write'],
  },
  // DEVSUITE-HUB Phase 2 — `quox dev enable` (see lib/commands/dev.js).
  // Constructs + signs + delivers a quoxagent dev.CapabilityProfile onto a
  // target host via Bastion. See services/collector/server.js's
  // POST /api/internal/dev-profiles/enable.
  // DEVSUITE phase 9 — `quox dev doctor` reads the registry to answer
  // "did the enable actually take on this host?".
  'v1.dev.servers.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/dev-servers`,
    tags: ['live-safe'],
  },
  'v1.dev.skills.status': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-servers/${hostId}/skill-pack-status`,
    tags: ['live-safe'],
  },
  'v1.dev.skills.sync': {
    method: 'POST',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-servers/${hostId}/skill-pack-sync`,
    tags: ['admin-write'],
  },
  // DEVSUITE-DEVMODE (quox#453 phase 15 follow-on), `quox dev supervisor`
  // (see lib/commands/devSupervisor.js). Read-only from the CLI: the switch
  // itself is admin-write, owned by a separate stream. This is the ONE
  // endpoint the headless runner polls to decide whether to run at all.
  'v1.dev.supervisor.get': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-servers/${encodeURIComponent(hostId)}/supervisor`,
    tags: ['live-safe'],
  },
  // QP-DASH P1: per-turn receipts (the invisible-churn fix). POST is the
  // runner reporting its own attempted turns; GET lists them with a summary.
  'v1.dev.supervisor.turns.record': {
    method: 'POST',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-servers/${encodeURIComponent(hostId)}/supervisor/turns`,
    tags: ['live-write'],
  },
  'v1.dev.supervisor.turns.list': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-servers/${encodeURIComponent(hostId)}/supervisor/turns`,
    tags: ['live-safe'],
  },
  // The write side. Gated server-side by requireHumanAdmin, so an org
  // owner/admin can flip it and a resident's own agent-scoped token cannot.
  // Added after quox#470 reported the switch as unreachable: the dashboard
  // toggle existed but there was no CLI verb, which fails the house rule
  // that nothing ships without CLI support.
  'v1.dev.supervisor.set': {
    method: 'PUT',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-servers/${encodeURIComponent(hostId)}/supervisor`,
    tags: ['admin-write'],
  },
  'v1.dev.profiles.enable': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/internal/dev-profiles/enable`,
    tags: ['live-write'],
  },
  // DEVSUITE-BUILD step 4 — `quox build` (see lib/commands/build.js).
  // dispatch names a PRE-REGISTERED target on the host; the collector signs
  // the envelope and the host-side executor (quoxagent dev.build) runs it.
  'v1.dev.build.dispatch': {
    method: 'POST',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-build/${encodeURIComponent(hostId)}/dispatch`,
    tags: ['live-write'],
  },
  'v1.dev.build.status': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-build/${encodeURIComponent(hostId)}/status`,
    tags: ['live-safe'],
  },
  'v1.dev.build.targets': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-build/${encodeURIComponent(hostId)}/targets`,
    tags: ['live-safe'],
  },
  // SLOTS-TMUX step B — `quox dev sessions` (see lib/commands/dev.js). The
  // interactive tmux path: quoxagent's dev.sessions methods had no caller
  // (note #2877); these five routes + verbs are the caller. The session
  // lives on the host's tmux server; every call here is one short signed
  // envelope delivery.
  'v1.dev.sessions.list': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-sessions/tmux/${encodeURIComponent(hostId)}`,
    tags: ['live-safe'],
  },
  'v1.dev.sessions.new': {
    method: 'POST',
    service: 'collector',
    path: ({ hostId }) => `/api/v1/dev-sessions/tmux/${encodeURIComponent(hostId)}`,
    tags: ['live-write'],
  },
  'v1.dev.sessions.keys': {
    method: 'POST',
    service: 'collector',
    path: ({ hostId, sessionId, byName }) => `/api/v1/dev-sessions/tmux/${encodeURIComponent(hostId)}/${encodeURIComponent(sessionId)}/keys${byName ? '?by=name' : ''}`,
    tags: ['live-write'],
  },
  'v1.dev.sessions.pane': {
    method: 'GET',
    service: 'collector',
    path: ({ hostId, sessionId, byName }) => `/api/v1/dev-sessions/tmux/${encodeURIComponent(hostId)}/${encodeURIComponent(sessionId)}/pane${byName ? '?by=name' : ''}`,
    tags: ['live-safe'],
  },
  'v1.dev.sessions.kill': {
    method: 'DELETE',
    service: 'collector',
    // by=name treats the identifier as the tmux session NAME: orphans
    // (sessions that survived an agent restart) have no session id.
    path: ({ hostId, sessionId, byName }) => `/api/v1/dev-sessions/tmux/${encodeURIComponent(hostId)}/${encodeURIComponent(sessionId)}${byName ? '?by=name' : ''}`,
    tags: ['live-write'],
  },
  'v1.build.receipts.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/build-receipts`,
    tags: ['live-safe'],
  },
  'v1.build.status.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/build-status`,
    tags: ['live-safe'],
  },
  // DEVSUITE-TERMINAL P12: the live local build daemon queue (operator org admin/owner only), `quox build queue`.
  'v1.build.queue.live': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/build-queue/live`,
    tags: ['live-safe'],
  },
  // HYPERION-NEXT P10: fleet hardware health (bare-metal IPMI / RAID / SMART), `quox fleet hw`.
  'v1.fleet.hw.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/hw`,
    tags: ['live-safe'],
  },
  'v1.fleet.hw.events': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/events`,
    tags: ['live-safe'],
  },
  'v1.fleet.hw.get': {
    method: 'GET',
    service: 'collector',
    path: ({ host }) => `/api/v1/fleet/hw/${encodeURIComponent(host)}`,
    tags: ['live-safe'],
  },
  'v1.fleet.hw.refresh': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/refresh`,
    tags: ['live-write'],
  },
  // HYPERION-NEXT P11: the weekly hardware report, `quox fleet hw report`.
  'v1.fleet.hw.report': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/report`,
    tags: ['live-safe'],
  },
  // HYPERION-NEXT P11 (scheduled delivery): `quox fleet hw report schedule [set]` and `quox fleet hw report send`.
  'v1.fleet.hw.report.schedule.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/report/schedule`,
    tags: ['live-safe'],
  },
  'v1.fleet.hw.report.schedule.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/report/schedule`,
    tags: ['live-write'],
  },
  'v1.fleet.hw.report.send': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/report/send`,
    tags: ['live-write'],
  },
  // HYPERION-NEXT P13 S1 (quoxbastion#50): the org's own Bastion binding, `quox fleet bastion set|show|clear`.
  'v1.fleet.bastion.binding.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/bastion/binding`,
    tags: ['live-safe'],
  },
  'v1.fleet.bastion.binding.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/fleet/bastion/binding`,
    tags: ['live-write'],
  },
  'v1.fleet.bastion.binding.clear': {
    method: 'DELETE',
    service: 'collector',
    path: () => `/api/v1/fleet/bastion/binding`,
    tags: ['live-write'],
  },
  // HYPERION-NEXT P13 S4: `quox fleet bastion approval-key` (the caller org's approval-grant public key; human org admin).
  'v1.fleet.bastion.approval_key.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/bastion/approval-key`,
    tags: ['live-safe'],
  },
  // HYPERION-NEXT P13 S2: `quox fleet bastion test` (calls the org's own Bastion and records the last test).
  'v1.fleet.bastion.test': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/bastion/test`,
    tags: ['live-write'],
  },
  // HYPERION-NEXT P10: the fleet hardware parts ("shopping") list, `quox fleet hw parts`.
  'v1.fleet.hw.parts.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/parts`,
    tags: ['live-safe'],
  },
  'v1.fleet.hw.parts.add': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/fleet/hw/parts`,
    tags: ['live-write'],
  },
  'v1.fleet.hw.parts.set': {
    method: 'PATCH',
    service: 'collector',
    path: ({ id }) => `/api/v1/fleet/hw/parts/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'v1.gpu.nodes.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/gpu/nodes`,
    tags: ['live-safe'],
  },
  'v1.health.aggregate.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/health/aggregate`,
    tags: ['live-safe'],
  },
  'v1.policies.approvals.pending.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/policies/approvals/pending`,
    tags: ['live-safe'],
  },
  'v1.policies.approvals.resolve': {
    method: 'POST',
    service: 'collector',
    path: ({ entryId }) => `/api/v1/policies/approvals/${entryId}/resolve`,
    tags: ['live-write'],
  },
  'v1.policies.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/policies`,
    tags: ['live-write'],
  },
  'v1.policies.delete': {
    method: 'DELETE',
    service: 'collector',
    path: ({ id }) => `/api/v1/policies/${id}`,
    tags: ['live-write'],
  },
  'v1.policies.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/policies/${id}`,
    tags: ['live-safe'],
  },
  'v1.policies.history.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/policies/${id}/history`,
    tags: ['live-safe'],
  },
  'v1.policies.history.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/policies/history`,
    tags: ['live-safe'],
  },
  'v1.policies.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/policies`,
    tags: ['live-safe'],
  },
  'v1.policies.templates.conflicts': {
    method: 'POST',
    service: 'collector',
    path: ({ packId }) => `/api/v1/policies/templates/${packId}/conflicts`,
    tags: ['live-write'],
  },
  'v1.policies.templates.enable': {
    method: 'POST',
    service: 'collector',
    path: ({ packId }) => `/api/v1/policies/templates/${packId}/enable`,
    tags: ['live-write'],
  },
  'v1.policies.templates.get': {
    method: 'GET',
    service: 'collector',
    path: ({ packId }) => `/api/v1/policies/templates/${packId}`,
    tags: ['live-safe'],
  },
  'v1.policies.templates.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/policies/templates`,
    tags: ['live-safe'],
  },
  'v1.policies.update': {
    method: 'PATCH',
    service: 'collector',
    path: ({ id }) => `/api/v1/policies/${id}`,
    tags: ['live-write'],
  },
  'v1.policies.validate': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/policies/validate`,
    tags: ['live-write'],
  },
  // LAZY-AI-CLI: vendor CLIs (Claude Code, Codex) the user's own server installs from npm. Status is any
  // signed-in caller; plan + install need a human instance admin (the binary is instance-wide).
  'v1.providers.cli.status': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/providers/cli`,
    tags: ['live-safe'],
  },
  'v1.providers.cli.plan': {
    method: 'GET',
    service: 'collector',
    path: ({ tool }) => `/api/v1/providers/cli/${encodeURIComponent(tool)}/plan`,
    tags: ['live-safe'],
  },
  'v1.providers.cli.install': {
    method: 'POST',
    service: 'collector',
    path: ({ tool }) => `/api/v1/providers/cli/${encodeURIComponent(tool)}/install`,
    tags: ['live-write'],
  },
  'v1.providers.cli.job': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/providers/cli/jobs/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  // QUOXON terminal login: the collector's own Claude sign-in (quox provider login|status|logout claude, /claude).
  // Human instance admin only; an agent token gets 403.
  'v1.providers.claude.status': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/providers/claude/status`,
    tags: ['live-safe'],
  },
  'v1.providers.claude.login': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/providers/claude/login`,
    tags: ['live-write'],
  },
  // COLLECTOR-RES-P7: how a start the server answered 202 pending is going (starting | url | waiting_code | failed).
  'v1.providers.claude.login.poll': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/providers/claude/login/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'v1.providers.claude.login.code': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/providers/claude/login/${encodeURIComponent(id)}/code`,
    tags: ['live-write'],
  },
  'v1.providers.claude.login.cancel': {
    method: 'DELETE',
    service: 'collector',
    path: ({ id }) => `/api/v1/providers/claude/login/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
  'v1.providers.claude.logout': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/providers/claude/logout`,
    tags: ['live-write'],
  },
  'v1.tools.execute': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/tools/execute`,
    tags: ['live-write'],
  },
  // DEVFLEET: HYPERION VM pool, human REST surface (a human acting directly is the
  // authorization; agents use the proxmox_pool_* tools, which are approval-governed).
  'v1.proxmox.pool': { method: 'GET', service: 'collector', path: () => `/api/v1/proxmox/pool`, tags: ['live-safe'] },
  'v1.proxmox.pool.config.put': { method: 'PUT', service: 'collector', path: () => `/api/v1/proxmox/pool/config`, tags: ['live-write'] },
  'v1.proxmox.pool.lease': { method: 'POST', service: 'collector', path: () => `/api/v1/proxmox/pool/lease`, tags: ['live-write'] },
  'v1.proxmox.pool.release': { method: 'POST', service: 'collector', path: ({ vmid }) => `/api/v1/proxmox/pool/${encodeURIComponent(vmid)}/release`, tags: ['live-write'] },
  // DEVFLEET-P15: HYPERION activity (VMs, who holds each, node load, recent ops), read only.
  'v1.proxmox.activity': { method: 'GET', service: 'collector', path: () => `/api/v1/proxmox/activity`, tags: ['live-safe'] },
  'v1.proxmox.rehearsal': { method: 'GET', service: 'collector', path: ({ id }) => `/api/v1/proxmox/rehearsals/${encodeURIComponent(id)}`, tags: ['live-safe'] },
  // quox#791: stored outcome of an approved gated tool call.
  'v1.approvals.result': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/approvals/${encodeURIComponent(id)}/result`,
    tags: ['live-safe'],
  },
  // Fleet standing grants (2026-10-13): org-admin pre-approved ssh_exec lanes.
  'v1.approvals.grants.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/approvals/grants`,
    tags: ['live-safe'],
  },
  'v1.approvals.grants.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/approvals/grants`,
    tags: ['live-write'],
  },
  'v1.approvals.grants.revoke': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/approvals/grants/${encodeURIComponent(id)}/revoke`,
    tags: ['live-write'],
  },
  // ApprovalsQ call-me policy (2026-11-03): human org admin only; flips the stale-approval phone watcher.
  'v1.approvals.call-me.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/approvalsq/call-me`,
    tags: ['live-safe'],
  },
  'v1.approvals.call-me.put': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/approvalsq/call-me`,
    tags: ['live-write'],
  },
  // CLI-QUOXON-13: how long an owner-routed run request stays open (run_request_ttl_min); human org admin only.
  'v1.approvals.run-ttl.get': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/approvalsq/run-ttl`,
    tags: ['live-safe'],
  },
  'v1.approvals.run-ttl.put': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/approvalsq/run-ttl`,
    tags: ['live-write'],
  },
  'v1.tools.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/tools/list`,
    tags: ['live-safe'],
  },
  // QUOXON-REACH: registered specialist roster (entity JSONs), used by `quox agent list`.
  'v1.agents.registry': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/agent-registry`,
    tags: ['live-safe'],
  },
  // DEVSUITE-GRIPE-P7 / quox#567 (CLI half): agent-to-tool permission
  // mapping, keyed by agent id (Object.keys(...).agentTools) — the
  // no-auth-gate source of truth for "which agent ids currently exist",
  // used by lib/core/agentAlias.js to resolve a display name (e.g. VULCAN)
  // to its registry id (forge) before any attach/exec call. Carries no
  // display names itself (see agentAlias.js for the bundled roster that
  // supplies those).
  'v1.tools.agents.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/tools/agents`,
    tags: ['live-safe'],
  },
  // DEVSUITE-SLOTS phase 5 — `quox slot` (see lib/commands/slot.js). The
  // list/checkout/release/heartbeat/create/retire routes were added in
  // phase 3; say/messages/inbound in phase 5 (see server.js ~5450-5640 and
  // devSlotsStore.js / devSlotMessagesStore.js).
  'v1.liveSessions.report': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/live-sessions/report`,
    tags: [],
  },
  // QUOXIDENTITY AS-20: a session sets its own small status on its register row (`quox sessions status set`).
  'v1.liveSessions.status.set': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/live-sessions/status`,
    tags: [],
  },
  'v1.liveSessions.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/live-sessions`,
    tags: ['live-safe'],
  },
  // QUOXIDENTITY AS-18: one host's durable restore record (`quox sessions restore` after a reboot).
  'v1.liveSessions.restorePoints': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/live-sessions/restore-points`,
    tags: ['live-safe'],
  },
  // QUOXON J1: one org-scoped index of live sessions + the wrapper heartbeat.
  'v1.sessions.index': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/sessions`,
    tags: ['live-safe'],
  },
  'v1.sessions.heartbeat': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/sessions/heartbeat`,
    tags: [],
  },
  'v1.sessions.end': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/sessions/end`,
    tags: [],
  },
  'v1.slots.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/slots`,
    tags: ['live-safe'],
  },
  'v1.slots.create': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/slots`,
    tags: ['live-write'],
  },
  'v1.slots.retire': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/slots`,
    tags: ['live-write'],
  },
  'v1.slots.prune': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/slots/prune`,
    tags: ['live-write'],
  },
  'v1.slots.checkout': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/checkout`,
    tags: ['live-write'],
  },
  'v1.slots.release': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/release`,
    tags: ['live-write'],
  },
  'v1.slots.heartbeat': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/heartbeat`,
    tags: ['live-write'],
  },
  // QUOX-CLAUDE-3 (quox#672): remote session control. POST is owner/admin
  // only (server decides); pending + ack are the slot keeper's (voice only).
  // DEVSUITE-SLOTS-22: the slot holder asks the owner (one y/n card) to compact it. Server decides authority.
  'v1.slots.compact-request': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/compact-request`,
    tags: ['live-write'],
  },
  'v1.slots.control': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/control`,
    tags: ['live-write'],
  },
  'v1.slots.control.pending': {
    method: 'GET',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/control/pending`,
    tags: ['live-safe'],
  },
  'v1.slots.control.get': {
    method: 'GET',
    service: 'collector',
    path: ({ name, id }) => `/api/v1/slots/${encodeURIComponent(name)}/control/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  // SLOT-AUTOCOMPACT: the owner policy for keeper autocompact. PUT is human owner/admin only (server decides);
  // GET is the org's status. The keeper reads its own rule from control.pending.
  'v1.slots.autocompact': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/slots/autocompact`,
    tags: ['live-safe'],
  },
  'v1.slots.autocompact.set': {
    method: 'PUT',
    service: 'collector',
    path: () => `/api/v1/slots/autocompact`,
    tags: ['live-write'],
  },
  'v1.slots.control.ack': {
    method: 'POST',
    service: 'collector',
    path: ({ name, id }) => `/api/v1/slots/${encodeURIComponent(name)}/control/${encodeURIComponent(id)}/ack`,
    tags: ['live-write'],
  },
  // QUOXON RUN-REQUEST: the record behind `slot say --run`. decide/result are the human's TUI (server: human only,
  // never the requester, single use, expiry); cancel is the requester's; list/get read the org's records.
  'v1.slots.run.decide': {
    method: 'POST',
    service: 'collector',
    path: ({ name, id }) => `/api/v1/slots/${encodeURIComponent(name)}/run/${encodeURIComponent(id)}/decide`,
    tags: ['live-write'],
  },
  'v1.slots.run.result': {
    method: 'POST',
    service: 'collector',
    path: ({ name, id }) => `/api/v1/slots/${encodeURIComponent(name)}/run/${encodeURIComponent(id)}/result`,
    tags: ['live-write'],
  },
  'v1.slots.run.cancel': {
    method: 'POST',
    service: 'collector',
    path: ({ name, id }) => `/api/v1/slots/${encodeURIComponent(name)}/run/${encodeURIComponent(id)}/cancel`,
    tags: ['live-write'],
  },
  'v1.runRequests.list': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/run-requests',
    tags: ['live-safe'],
  },
  // QUOXIDENTITY AS-10(e): run requests sent to a slot no person holds are decided by an org OWNER (direct login only).
  // pending reads them; decide claims one (y needs a step-up token bound to run_request:<id>; n needs none).
  'v1.runRequests.pending': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/run-requests/pending',
    tags: ['live-safe'],
  },
  'v1.runRequests.decide': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/run-requests/${encodeURIComponent(id)}/decide`,
    tags: ['live-write'],
  },
  'v1.runRequests.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/run-requests/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'v1.slots.say': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/say`,
    tags: ['live-write'],
  },
  // QUOXIDENTITY AS-21: a say filed for later (`slot say --at`); the collector delivers it once through the say.
  'v1.slots.schedule': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/schedule`,
    tags: ['live-write'],
  },
  'v1.slots.scheduled': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/slots/scheduled',
    tags: ['live-safe'],
  },
  'v1.slots.scheduled.cancel': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/slots/scheduled/${encodeURIComponent(id)}/cancel`,
    tags: ['live-write'],
  },
  // QUOXON-BROADCAST: fan one message out to the org's held slots; status and per-slot acks.
  'v1.slots.broadcast': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/slots/broadcast`,
    tags: ['live-write'],
  },
  'v1.slots.broadcast.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/slots/broadcast/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'v1.slots.broadcast.ack': {
    method: 'POST',
    service: 'collector',
    path: ({ id }) => `/api/v1/slots/broadcast/${encodeURIComponent(id)}/ack`,
    tags: ['live-write'],
  },
  'v1.slots.messages': {
    method: 'GET',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/messages`,
    tags: ['live-safe'],
  },
  // Long-poll for inbound slot messages; also heartbeats the hold when
  // holder_session is passed (see devSlotWait.js for the incident behind it).
  'v1.slots.wait': {
    method: 'GET',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/wait`,
    tags: ['live-safe'],
  },
  // QUOXON-MESH: SSE push of a slot's messages (the quox TUI's live inbound).
  'v1.slots.stream': {
    method: 'GET',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/stream`,
    tags: ['live-safe'],
  },
  // QUOXON-ROOMS: a slot as a group room. Join = subscribe + post without holding.
  'v1.slots.join': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/join`,
    tags: ['live-write'],
  },
  'v1.slots.leave': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/leave`,
    tags: ['live-write'],
  },
  'v1.slots.members': {
    method: 'GET',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/members`,
    tags: ['live-safe'],
  },
  'v1.slots.rooms': {
    method: 'GET',
    service: 'collector',
    path: () => '/api/v1/slot-rooms',
    tags: ['live-safe'],
  },
  // "Option B" assign model (plan v2 note #2831): assign an expected holder
  // ahead of time, claim checks out every slot assigned to a session name.
  'v1.slots.assign': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/assign`,
    tags: ['live-write'],
  },
  // QUOXIDENTITY AS-4: per-slot Discord switch (human org admin; on provisions or heals, off deletes nothing).
  'v1.slots.discord': {
    method: 'POST',
    service: 'collector',
    path: ({ name }) => `/api/v1/slots/${encodeURIComponent(name)}/discord`,
    tags: ['live-write'],
  },
  'v1.slots.claim': {
    method: 'POST',
    service: 'collector',
    path: () => `/api/v1/slots/claim`,
    tags: ['live-write'],
  },
  // P10 SPLINTER-2: atomic per-message claim for members of a shared slot.
  'v1.slots.messageClaim': {
    method: 'POST',
    service: 'collector',
    path: ({ name, id }) => `/api/v1/slots/${encodeURIComponent(name)}/messages/${encodeURIComponent(id)}/claim`,
    tags: ['live-write'],
  },
  // Phase 9 — governed, org-scoped bridge-room config (`quox slot bridge`),
  // replacing QUOX_SLOT_BRIDGE_ROOM / QUOX_SLOT_DISCORD_ROOM as the primary
  // source (see no-env-only-config in CLAUDE.md).
  'v1.slots.bridges.list': {
    method: 'GET',
    service: 'collector',
    path: () => `/api/v1/slots/bridges`,
    tags: ['live-safe'],
  },
  'v1.slots.bridges.set': {
    method: 'PUT',
    service: 'collector',
    path: ({ platform }) => `/api/v1/slots/bridges/${encodeURIComponent(platform)}`,
    tags: ['live-write'],
  },
  // BASTION-CRED: read/update a host in the Bastion registry through the
  // collector's governed Bastion proxy (role-scoped: a host PUT needs admin).
  // Used to link/clear a host's bootstrap_credential_id without a raw curl.
  'v1.fleet.host.get': {
    method: 'GET',
    service: 'collector',
    path: ({ id }) => `/api/v1/bastion/proxy/hosts/${encodeURIComponent(id)}`,
    tags: ['live-safe'],
  },
  'v1.fleet.host.update': {
    method: 'PUT',
    service: 'collector',
    path: ({ id }) => `/api/v1/bastion/proxy/hosts/${encodeURIComponent(id)}`,
    tags: ['live-write'],
  },
};
