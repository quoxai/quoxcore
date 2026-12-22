/**
 * QUOXON E1: the capabilities the terminal (and later the dashboard) can talk
 * about. This file DECLARES what each capability needs; it never declares
 * whether it is available. Availability is computed in ./index.js from real
 * signals only: service health, licence, plugin install state, provider
 * status and org data. The one static state is `planned: true`, which is a
 * statement about the product (not built yet), never about this install.
 *
 * Requirement kinds (evaluated in order; the first `unavailable` wins, else
 * the first `requires_setup`, else the capability is installed):
 *   { licence: '<pluginId>', name }  entitlement via the auth has-plugin check
 *   { service: '<key>' }             health of a backing service (SERVICES below)
 *   { install: '<pluginId>', name }  org plugin install row (absent or disabled)
 *   { provider: 'openai'|'anthropic'|'claude_subscription'|<B5 preset id>|'any' }
 *   { count: '<probe>', none, setup, setupNeeds? }  org data (0 = needs setup)
 *   { check: '<probe>', fail }       a boolean probe on this collector
 *
 * Drift fields (QUOXON-REACH, pinned by test/capabilitiesDrift.test.js):
 *   cli: ['<top-level quox command>']  the `quox` command groups this capability owns
 *   plugins: ['<pluginId>']            shipped plugin ids (src/config/plugins/index.js)
 *                                      it covers, beyond those named in `requires`
 * Anything shipped that no capability claims must be listed in
 * CAPABILITY_EXEMPT_CLI / CAPABILITY_EXEMPT_PLUGINS below, with a reason.
 *
 * Interfaces: where a person can use it today. conversation = the quox
 * terminal / CommanderQ chat, cli = a `quox` verb, dashboard = a web view.
 */

/** Backing services: the health key the evaluator asks for, and the name a person reads. */
const SERVICES = {
  auth: { label: 'Auth service', health: '/health' },
  memory: { label: 'Memory service', health: '/health' },
  tasks: { label: 'Tasks service (objectives)', health: '/health' },
  quoxflow: { label: 'Workflow Engine (quoxflow)', health: '/health' },
  quoxbrain: { label: 'Qortex (quoxbrain)', health: '/health' },
  quoxplan: { label: 'QuoxPlan service', health: '/health' },
  quoxseo: { label: 'QuoxSEO service', health: '/health' },
  qlarity: { label: 'QLarity browser service', health: '/health' },
  quoxsignal: { label: 'QuoxSignal service', health: '/health' },
  voice: { label: 'Voice service (quox-voice)', health: '/healthz' },
};

const ALL = ['conversation', 'cli', 'dashboard'];

const BASE_CATALOG = [
  // ---- talking to a model ---------------------------------------------------------------
  {
    id: 'chat', name: 'Chat', interfaces: ALL,
    intent: 'Ask Quox anything in plain language; CommanderQ routes it to the right agent.',
    evidence: 'An AEE envelope per turn (model request, tools, reply), WARD-witnessed.',
    requires: [{ provider: 'any' }],
    setup: '/connect openai (or /connect anthropic)', setupNeeds: 'admin',
  },
  {
    id: 'provider.openai', name: 'OpenAI', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'Use OpenAI GPT models for your org.',
    evidence: 'Key stored in your org vault; only a fingerprint (label …last4) is audited.',
    requires: [{ provider: 'openai' }],
    setup: '/connect openai', setupNeeds: 'admin',
  },
  {
    id: 'provider.anthropic', name: 'Claude API', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'Use Anthropic Claude models with an API key.',
    evidence: 'Key stored in your org vault; only a fingerprint (label …last4) is audited.',
    requires: [{ provider: 'anthropic' }],
    setup: '/connect anthropic', setupNeeds: 'admin',
  },
  {
    id: 'provider.claude_subscription', name: 'Claude subscription', interfaces: ['dashboard'],
    intent: 'Use a signed-in Claude subscription on this server.',
    evidence: 'Sign-in happens in the dashboard terminal; no key passes through chat.',
    requires: [{ provider: 'claude_subscription' }],
    // LAZY-AI-CLI: prebuilt images ship without the Claude CLI; `quox provider install claude-code` adds it first.
    setup: 'Install Claude Code on this server if it is missing (quox provider install claude-code, or say yes when the Quox terminal offers it), then in the dashboard: Settings, Core Integrations, open the Terminal and run /login', setupNeeds: 'admin',
  },
  // CLI-QUOX B5: OpenAI-compatible presets (served by /chat/stream as openai_compatible).
  ...[
    ['openrouter', 'OpenRouter', 'one key, many models, real per-call cost'],
    ['huggingface', 'Hugging Face', 'open models through the Inference Providers router'],
    ['groq', 'Groq', 'fast open-model inference'],
    ['together', 'Together AI', 'open-model inference'],
  ].map(([id, name, what]) => ({
    id: `provider.${id}`, name, interfaces: ['conversation', 'cli'],
    intent: `Use ${name} for your org (${what}). Hosted: a third party in the data path, gated by your org's AI data sharing consent.`,
    evidence: 'Key stored in your org vault; only a fingerprint (label …last4) is audited. Every turn is an AEE envelope.',
    requires: [{ provider: id }],
    setup: `/connect ${id}`, setupNeeds: 'admin',
  })),
  ...[
    ['lmstudio', 'LM Studio'],
    ['vllm', 'vLLM'],
  ].map(([id, name]) => ({
    id: `provider.${id}`, name, interfaces: ['conversation', 'cli'],
    intent: `Use models served by your own ${name} server on your network (no third party added).`,
    evidence: 'The server URL is stored in your org vault; a LAN address needs the operator LAN gate and an exact-origin allowance.',
    requires: [{ provider: id }],
    setup: `/connect ${id} http://<host>`, setupNeeds: 'admin',
  })),
  // QUOXON-PROOF (quox#822): Ollama serves turns (provider 'ollama' on /chat/stream) and
  // had no row. Self-hosted: no third party is added to the data path.
  {
    id: 'provider.ollama', name: 'Ollama', interfaces: ['conversation', 'cli'],
    intent: 'Use models served by your own Ollama server (no third party added).',
    evidence: 'The server URL is stored in your org vault (no secret); every turn is an AEE envelope naming the model and host that ran.',
    requires: [{ provider: 'ollama' }],
    setup: '/connect ollama http://<host>:11434', setupNeeds: 'admin',
  },
  {
    id: 'provider.custom', name: 'Custom OpenAI-compatible endpoint', interfaces: ['conversation', 'cli'],
    intent: 'Use any public https OpenAI-compatible endpoint. Hosted: a third party in the data path, gated by your org\'s AI data sharing consent.',
    evidence: 'URL and optional key stored in your org vault; only a fingerprint is audited.',
    requires: [{ provider: 'custom' }],
    setup: '/connect custom https://<host>/v1', setupNeeds: 'admin',
  },
  // ---- core governance ------------------------------------------------------------------
  {
    id: 'memory', name: 'Memory', interfaces: ALL,
    intent: 'Remember and recall facts for your org, with where each one came from.',
    evidence: 'Each memory keeps its provenance (who, when, source); writes are audited.',
    requires: [{ service: 'memory' }],
  },
  {
    id: 'qortex', name: 'Qortex', interfaces: ['cli', 'dashboard'],
    intent: 'Search your org knowledge brain for past decisions and history.',
    evidence: 'Search results cite the stored entries they came from.',
    requires: [{ service: 'quoxbrain' }],
  },
  {
    id: 'approvals', name: 'Approvals', interfaces: ALL,
    intent: 'See what is waiting for your decision and approve or deny it.',
    evidence: 'Every decision is recorded with who decided, when, and what was approved.',
    requires: [{ service: 'auth' }],
  },
  {
    id: 'receipts', name: 'Receipts and verify', interfaces: ALL,
    intent: 'Show the proof of what happened and check it has not been altered.',
    evidence: 'AEE envelopes chained and witnessed by WARD; verify recomputes the chain.',
    requires: [{ check: 'collectorEvidence', fail: 'The evidence store is not open on this QuoxCORE' }],
  },
  {
    id: 'vault', name: 'Vault', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'Store credentials for integrations and lend them to agents just in time.',
    evidence: 'Every lease and write is audited by label and type, never by value.',
    requires: [{ service: 'auth' }],
  },
  {
    id: 'agents', name: 'Agents', interfaces: ALL,
    intent: 'Talk to a specialist agent directly (/attach) or let CommanderQ pick one.',
    evidence: 'Replies carry the agent identity in their envelope.',
    requires: [{ service: 'auth' }],
  },
  // ---- automation -----------------------------------------------------------------------
  {
    id: 'workflows', name: 'Workflows', interfaces: ALL,
    intent: 'Run multi-step workflows with approval gates and an evidence chain.',
    evidence: 'Each run and step is an envelope; approval gates record the decision.',
    requires: [{ service: 'quoxflow' }],
  },
  {
    id: 'skills', name: 'Skills', interfaces: ALL,
    intent: 'Reusable procedures an agent follows, governed and versioned.',
    evidence: 'Each run is recorded against the skill edition that ran.',
    requires: [{ service: 'quoxflow' }],
  },
  {
    id: 'crystals', name: 'Crystals', interfaces: ['cli', 'dashboard'],
    intent: 'Turn a proven workflow into a deterministic replay once it has earned it.',
    evidence: 'Promotion needs a run history that passes the crystalliser gate, and an approval.',
    requires: [{ service: 'quoxflow' }],
  },
  {
    id: 'objectives', name: 'Objectives', interfaces: ALL,
    intent: 'Give Quox a goal; it plans, checks in at checkpoints, and reports.',
    evidence: 'The plan approval and every checkpoint decision are recorded.',
    requires: [{ service: 'tasks' }],
  },
  {
    id: 'loops', name: 'Loops (QLoop)', interfaces: ['cli', 'dashboard'],
    intent: 'Let a model work toward a goal turn by turn on a governed dev server.',
    evidence: 'Every turn is WARD-witnessed; budget and risk gates stop it.',
    requires: [
      { licence: 'dev-servers', name: 'Dev Servers' },
      { service: 'tasks' },
      { count: 'devServers', none: 'No dev server enrolled for your org', setup: 'quox dev enable <hostId>', setupNeeds: 'admin' },
    ],
  },
  // ---- awareness ------------------------------------------------------------------------
  {
    id: 'lucid', name: 'LUCID', interfaces: ALL,
    intent: 'What is going on, what needs you, and what Quox cannot see.',
    evidence: 'Read from the persisted LUCID journal; nothing is summarised by a model.',
    requires: [{ check: 'lucidReady', fail: 'The LUCID journal is not open on this QuoxCORE' }],
  },
  // ---- connected work -------------------------------------------------------------------
  {
    id: 'mail', name: 'Mail (InboxQ)', interfaces: ALL,
    intent: 'Triage your inbox and propose filing, blocking or drafting, with your approval.',
    evidence: 'Every proposal and its approval are recorded; moves are witnessed.',
    requires: [
      { licence: 'inboxq', name: 'InboxQ' },
      { count: 'mailAccounts', none: 'No mailbox connected yet', setup: 'quox mail connect' },
    ],
  },
  {
    id: 'calendar', name: 'Calendar (Calendar-Q)', interfaces: ALL,
    intent: 'Read your agenda and propose events, with your approval.',
    evidence: 'Write proposals and their approvals leave receipts.',
    requires: [
      { licence: 'calendar-q', name: 'Calendar-Q' },
      { count: 'calendarConnections', none: 'No calendar connected yet', setup: 'Dashboard: Calendar-Q, connect a calendar' },
    ],
  },
  {
    // QINTEL (QuoxIntelligence #314) critique and investigation verbs. Distinct from the 'lens' estate-exposure entry.
    id: 'investigate', name: 'Investigate and critique', interfaces: ['conversation', 'cli'],
    intent: 'Critique a plan, page or claim through a declared lens, and take a question through research, critique and revision to a decision.',
    evidence: 'Lens findings quote the text they judge; an investigation ends in no action or a QuoxPlan stream with its decisions.',
    requires: [],
  },
  {
    // AQ-9H LADON Phase 1a: the commitments store (/api/v1/commitments, `quox commitments`, the commitments_* chat tools).
    // No licence or connection of its own: it ships with the collector. Agents only propose; a person confirms or closes.
    id: 'commitments', name: 'Commitments', interfaces: ['conversation', 'cli'],
    intent: 'Keep track of what you promised and what is owed to you; Quox proposes, you confirm or close.',
    evidence: 'Each commitment keeps its verbatim source line, and every change is a witnessed history row.',
    requires: [],
  },
  {
    id: 'seo', name: 'SEO (QuoxSEO)', interfaces: ['cli', 'dashboard', 'conversation'],
    intent: 'Crawl your sites, track search performance, and show what changed.',
    evidence: 'Crawls and changes are signed and chained; quox seo verify rechecks them.',
    requires: [
      { licence: 'quoxseo', name: 'QuoxSEO' },
      { install: 'quoxseo', name: 'QuoxSEO' },
      { service: 'quoxseo' },
    ],
  },
  {
    id: 'plan', name: 'Plan (QuoxPlan)', interfaces: ALL,
    intent: 'Read and update your roadmap: streams, phases and notes.',
    evidence: 'Edits through Quox are recorded as quoxplan.* envelopes.',
    requires: [
      { licence: 'quoxplan', name: 'QuoxPlan' },
      { install: 'quoxplan', name: 'QuoxPlan' },
      { service: 'quoxplan' },
    ],
  },
  {
    id: 'qlarity', name: 'QLarity', interfaces: ['cli', 'dashboard', 'conversation'],
    intent: 'Inspect a live web page: styles, console, network, screenshots.',
    evidence: 'Each inspection is receipted; running arbitrary script always needs an approval.',
    requires: [
      { licence: 'qlarity', name: 'QLarity' },
      { install: 'qlarity', name: 'QLarity' },
      { service: 'qlarity' },
    ],
  },
  {
    id: 'voice', name: 'Voice', interfaces: ['cli', 'dashboard'],
    intent: 'Talk to Quox by phone or in the browser.',
    evidence: 'Calls keep a summary and turns; actions on a call are recorded.',
    requires: [
      { install: 'quox-voice', name: 'Quox Voice' },
      { service: 'voice' },
    ],
  },
  {
    id: 'slots', name: 'Slots', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'Give a session a durable address people can message (/slot).',
    evidence: 'Checkouts and messages are recorded against the slot.',
    requires: [
      { licence: 'quoxslots', name: 'QuoxSlots' },
      { install: 'quoxslots', name: 'QuoxSlots' },
    ],
  },
  {
    id: 'fleet', name: 'Fleet', interfaces: ['cli', 'dashboard', 'conversation'],
    intent: 'Run governed commands on your hosts; risky ones wait for approval.',
    evidence: 'Every command, its approval and its output are recorded.',
    requires: [
      { licence: 'bastion-fleet', name: 'Bastion Fleet' },
      { install: 'bastion-fleet', name: 'Bastion Fleet' },
    ],
  },
  {
    id: 'signal', name: 'Signal (QuoxSignal)', interfaces: ['cli', 'dashboard'],
    intent: 'Turn sources you follow into proposals worth acting on.',
    evidence: 'Each proposal cites the sources it came from.',
    requires: [
      { licence: 'quoxsignal', name: 'QuoxSignal' },
      { service: 'quoxsignal' },
    ],
  },
  // ---- QUOXON-REACH: shipped domains the catalogue used to omit -------------------------
  // Core domains served by this collector use the `collectorCore` check (this
  // very process serves the route), or the backing service they really call.
  {
    id: 'safety', name: 'Safety (kill switch and DEFCON)', interfaces: ['cli', 'dashboard'],
    intent: 'Stop one agent at once (E-STOP), or raise the whole instance DEFCON level.',
    evidence: 'Every flip is appended to an audit trail with who did it; only a signed-in human admin can change it.',
    requires: [{ check: 'collectorCore', fail: 'The safety gate is not served by this QuoxCORE' }],
  },
  {
    id: 'hats', name: 'Hats (QuoxHat)', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'See which hat (tools, mode, enforcement) each agent wears, and switch with approval.',
    evidence: 'A hat has a revision; a switch is a proposal that leaves a receipt.',
    requires: [{ check: 'collectorCore', fail: 'Hats are not served by this QuoxCORE' }],
  },
  {
    id: 'contacts', name: 'Contacts (ContactsQ)', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'Governed contacts: find a person, resolve a caller, log a touchpoint, suppress.',
    evidence: 'Writes are quox.contacts.* envelopes; contact data is encrypted at rest.',
    requires: [{ licence: 'contactsq', name: 'ContactsQ' }],
    setup: 'quox licence status', setupNeeds: 'admin',
  },
  {
    id: 'notes', name: 'Notes (NotesQ)', interfaces: ['conversation', 'cli', 'dashboard'],
    intent: 'Governed markdown notes: list, read, write, see history and restore.',
    evidence: 'Each change is a quox.notes.* envelope (never the note text) and keeps a restorable history.',
    requires: [
      { licence: 'notesq', name: 'NotesQ' },
      { service: 'quoxbrain' },
    ],
  },
  // ContentOps (docs/STATUS_AND_LIMITS_CONTENTOPS.md): the reads were proven live by chat and CLI on
  // 2026-12-01; every write (new brand, rule changes, ingest, drafting, queueing) is still Experimental,
  // so the intent names the reads and the limit says writes are not proven. No dashboard yet (CO P8).
  // `contentops` is the bundle plugin of the two; it does not yet grant brandq or contentq on its own.
  {
    id: 'brand', name: 'Brand profile (BrandQ)', interfaces: ['conversation', 'cli'], cli: ['brand'],
    plugins: ['contentops'],
    intent: 'Read your brand profile and its writing rules, see its history and gaps, and check text against it. Creating brands and changing rules is not yet proven live.',
    evidence: 'Brand changes are designed as append-only revisions with a digest (not yet proven live); a check lists each rule that passed or failed.',
    requires: [{ licence: 'brandq', name: 'BrandQ' }],
    setup: 'quox licence status', setupNeeds: 'admin',
  },
  {
    id: 'content', name: 'Content drafts (ContentQ)', interfaces: ['conversation', 'cli'], cli: ['content'],
    plugins: ['contentops'],
    intent: 'See your content drafts, their brand check receipts, publishing slots and standing grants. Drafting, queueing and publishing are not yet proven live.',
    evidence: 'Designed so each draft carries a brand check receipt and publishing goes through an approval; not yet proven live.',
    requires: [{ licence: 'contentq', name: 'ContentQ' }],
    setup: 'quox licence status', setupNeeds: 'admin',
  },
  {
    id: 'actions', name: 'Action tracker', interfaces: ['cli', 'dashboard'], // cli: `quox actions list|get` (read-only), driven 2026-10-15
    intent: 'Track actions and follow-ups that came out of your work.',
    evidence: 'Each action keeps its source and status changes.',
    requires: [
      { licence: 'action-tracker', name: 'Action Tracker' },
      { install: 'action-tracker', name: 'Action Tracker' },
    ],
  },
  {
    id: 'quoxchat', name: 'QuoxChat', interfaces: ALL, cli: ['quoxchat'],
    intent: 'A chat widget for your website that answers from your own knowledge.',
    evidence: 'Answers cite the knowledge entries they used; widget traffic is metered per org.',
    requires: [
      { licence: 'quoxchat', name: 'QuoxChat' },
      { install: 'quoxchat', name: 'QuoxChat' },
    ],
  },
  {
    id: 'lens', name: 'Lens (QuoxLens)', interfaces: ['conversation', 'dashboard'],
    intent: 'Read what your estate exposes and apply or accept the risk on a finding.',
    evidence: 'Applying a fix or accepting a risk is a recorded decision with who and why.',
    requires: [
      { licence: 'quoxlens', name: 'QuoxLens' },
      { install: 'quoxlens', name: 'QuoxLens' },
    ],
  },
  ...[
    ['x', 'X (Twitter)', ['conversation', 'cli', 'dashboard'], 'x'],
    ['linkedin', 'LinkedIn', ['cli', 'dashboard'], 'linkedin'],
    ['facebook', 'Facebook Pages', ['cli', 'dashboard'], 'facebook'],
    ['instagram', 'Instagram', ['cli', 'dashboard'], 'instagram'],
    ['tiktok', 'TikTok', ['cli', 'dashboard'], 'tiktok'],
    ['youtube', 'YouTube', ['cli', 'dashboard'], 'youtube'],
  ].map(([id, name, interfaces, cli]) => ({
    id: `social.${id}`, name, interfaces, ...(cli ? { cli: [cli] } : {}),
    intent: `Publish to ${name} through a governed queue: nothing goes out without a human approval.`,
    evidence: 'Each post is a proposal in the Approvals inbox; the approval and the publish are recorded.',
    requires: [
      { licence: id, name },
      { install: id, name },
    ],
  })),
  {
    // Two shipped plugins, two rows: alerts are core-comms (the plugin orgs install), rooms are the
    // Matrix pilot `comms`. One row reading only `comms` reported alerts "not installed" in an org
    // that had core-comms on (owner TUI 2026-11-08).
    id: 'comms', name: 'Comms alerts', interfaces: ['dashboard'],
    intent: 'Notifications on Telegram, Slack or email when an approval or a critical alert needs you.',
    evidence: 'Notifications point at the approval; the decision itself is recorded in Approvals.',
    requires: [{ install: 'core-comms', name: 'CoreComms' }],
  },
  {
    id: 'comms.rooms', name: 'Comms rooms (Matrix, pilot)', interfaces: ['dashboard'],
    intent: 'Real-time Matrix chat rooms for people and agents, inside the dashboard.',
    evidence: 'Room history lives on the Quox Matrix homeserver, not in the browser.',
    requires: [{ install: 'comms', name: 'Comms rooms' }],
  },
  {
    id: 'comms.telegram', name: 'Telegram Pro', interfaces: ['cli', 'dashboard'], cli: ['tg'],
    intent: 'Reach Quox from Telegram, bound to the owner, with session leases.',
    evidence: 'Owner binding and each lease are recorded.',
    requires: [
      { licence: 'telegram-pro', name: 'Telegram Pro' },
      { install: 'telegram-pro', name: 'Telegram Pro' },
    ],
  },
  {
    id: 'comms.discord', name: 'Discord Pro', interfaces: ['cli', 'dashboard'], cli: ['discord'],
    intent: 'Bind Discord channels to Quox agents and slots.',
    evidence: 'Each binding and relayed message is recorded.',
    requires: [
      { licence: 'discord-pro', name: 'Discord Pro' },
      { install: 'discord-pro', name: 'Discord Pro' },
    ],
  },
  {
    // Not 'conversation': a token mint prints a live credential, so the CLI leaves are classed never in chat.
    id: 'quoxmcp', name: 'QuoxMCP (Claude Desktop)', interfaces: ['cli', 'dashboard'], cli: ['mcp'],
    intent: 'Connect Claude Desktop to Quox with a personal MCP token that expires within 90 days, or download a personalised .mcpb.',
    evidence: 'Every tool call through QuoxMCP goes through the same org scope, role caps and approvals as any agent call, and is recorded.',
    requires: [{ service: 'auth' }],
  },
  {
    id: 'dev.servers', name: 'Dev Servers', interfaces: ALL,
    intent: 'See which of your dev servers are enrolled, last seen, and on the current skill pack, and check one.',
    evidence: 'Reads the dev server registry and skill-pack records and says when each host was last seen; it does not probe hosts live.',
    requires: [
      { licence: 'dev-servers', name: 'Dev Servers' },
      { count: 'devServers', none: 'No dev server enrolled for your org', setup: 'quox dev enable <hostId>', setupNeeds: 'admin' },
    ],
  },
  {
    id: 'code.build', name: 'Builds (QuoxBuild)', interfaces: ['cli', 'dashboard'], cli: ['build'],
    intent: 'Dispatch and inspect governed builds on your dev servers.',
    evidence: 'Each build, its outcome and the deploy check are recorded.',
    requires: [
      { licence: 'quoxbuild', name: 'QuoxBuild' },
      { install: 'quoxbuild', name: 'QuoxBuild' },
    ],
  },
  {
    id: 'code.github', name: 'GitHub (GitQ)', interfaces: ['cli', 'dashboard'], cli: ['gripe'], plugins: ['gripe', 'developer-tools'],
    intent: 'Let agents read repos and file issues or pull requests, and file a quick gripe.',
    evidence: 'Each write goes through the connector and leaves a receipt.',
    requires: [
      { licence: 'github', name: 'GitHub' },
      { install: 'github', name: 'GitHub' },
    ],
  },
  {
    id: 'code.nucleus', name: 'Codebase questions (Nucleus)', interfaces: ['cli', 'dashboard'], cli: ['nucleus'], plugins: ['codebase-mirror'],
    intent: 'Ask your codebase a question and get cited snippets, not whole files.',
    evidence: 'Each query is audited and answers cite file and line.',
    requires: [
      { licence: 'quox-nucleus', name: 'Quox Nucleus' },
      { install: 'quox-nucleus', name: 'Quox Nucleus' },
    ],
  },
  {
    id: 'security', name: 'Security engagements', interfaces: ['conversation', 'cli', 'dashboard'], cli: ['engagement'],
    plugins: ['quox-security'],
    intent: 'Run a scoped security engagement: targets, scanners, findings and verification.',
    evidence: 'Scope checks, findings and verifications are recorded and closed on the WARD chain.',
    // The engagement store (/api/v1/security/engagements, `quox engagement`) is gated on auth and
    // org only, never on a quox-security licence or install row (that plugin is just the dashboard
    // view). Same source of truth as the feature: this collector answering.
    requires: [{ check: 'collectorCore', fail: 'This QuoxCORE is not answering' }],
  },
  {
    id: 'spend', name: 'Spend and budgets', interfaces: ['conversation', 'cli', 'dashboard'], cli: ['budget'],
    intent: 'Set spend and usage budgets (org, objective, execution) and see what was used.',
    evidence: 'Budget limits and breaches are recorded against the scope they apply to.',
    requires: [{ service: 'quoxflow' }],
  },
  {
    id: 'files', name: 'Files', interfaces: ['conversation', 'cli', 'dashboard'], cli: ['file'],
    intent: 'Keep and share org files with access control.',
    evidence: 'Uploads, reads and shares are audited by file id.',
    requires: [
      { licence: 'files', name: 'Files' },
      { install: 'files', name: 'Files' },
    ],
  },
  {
    id: 'plugins', name: 'Plugins', interfaces: ['conversation', 'cli', 'dashboard'], cli: ['plugin'],
    intent: 'See which plugins your org has installed, install them, and turn them on or off.',
    evidence: 'Installs and toggles are recorded against the org and the admin who made them.',
    requires: [{ service: 'auth' }],
    setup: 'quox plugin list', setupNeeds: 'admin',
  },
  {
    id: 'identity', name: 'Identity and access', interfaces: ['conversation', 'cli', 'dashboard'],
    cli: ['org', 'invites', 'team', 'department', 'scope', 'sso', 'role', 'domain', 'security', 'scim', 'mfa', 'account', 'admin', 'settings', 'consent', 'notification', 'tag', 'webhook', 'users', 'verify-email', 'resend-verification'], // users: org admins list, suspend, unsuspend and reset members; verify-email, resend-verification: confirm a CLI-only signup's email
    intent: 'Orgs, teams, roles, single sign-on, directory sync, MFA and org settings.',
    evidence: 'Membership, role and policy changes are audited with who changed them.',
    requires: [{ service: 'auth' }],
  },
  {
    id: 'install', name: 'Your install', interfaces: ['conversation', 'cli'],
    cli: ['server', 'update', 'shortcut', 'setup', 'doctor', 'onboard', 'status', 'service', 'health', 'licence', 'license', 'connect', 'snapshots', 'collector'], // snapshots: your last quox doctor and profile list results with their age; collector: `quox collector status|jobs`, the collector's boot state, loop lag and background jobs (COLLECTOR-RES P0c)
    intent: 'Check, update and roll back this self-hosted Quox, and see its licence and health.',
    evidence: 'Health and licence answers come from the running services, not a cached claim.',
    requires: [{ check: 'collectorCore', fail: 'This QuoxCORE is not answering' }],
  },
  {
    id: 'mind', name: 'QuoxMind (cognitive implants)', interfaces: ['conversation', 'cli'],
    intent: 'See what each QuoxMind implant is for, whether it is healthy and what it did recently.',
    evidence: 'Read-only: status and activity come from the running implants; asking changes nothing.',
    requires: [{ check: 'collectorCore', fail: 'This QuoxCORE is not answering' }],
  },
  {
    id: 'rows', name: 'Status rows', interfaces: ['cli'], cli: ['rows'],
    intent: 'Put up to 3 live lines above the quox window\'s status bar: approvals waiting, hosts up, a plugin\'s status, your own script.',
    evidence: 'url, quox and plugin rows sync to your account; command rows stay on the machine that made them, are never shared, and a conversation can read rows but never add one.',
    requires: [],
  },
  {
    id: 'ext', name: 'Extensions (quoxon)', interfaces: ['cli'], cli: ['ext'],
    intent: 'List, add or remove optional quoxon extensions (an installed npm package the terminal loads), from `quox ext`.',
    evidence: 'The extension list is a local file on the machine that made it; `quox ext list` shows exactly what the terminal will load.',
    requires: [],
  },
  {
    id: 'image', name: 'Image generation', interfaces: ['cli'], cli: ['image'],
    intent: 'Generate an image from a prompt with the providers your org has connected (Gemini first, OpenAI on quota), via `quox image generate`.',
    evidence: 'The result says which provider made the image; if every provider fails you get a plain failure message, not a blank image.',
    requires: [],
  },
  // Shipped (was `planned: true` until 2026-11-08 while residents ran live): a resident is a full
  // claude session on an enrolled dev server, holding a slot, deployed by `quox dev resident` and
  // answered headlessly by `quox dev supervisor`. `dev` is claimed by loops, so no cli claim here.
  {
    id: 'residents', name: 'Resident agents', interfaces: ['cli'],
    intent: 'Hand a job to an agent that keeps running on your dev server after you leave: quox dev resident deploy --host <hostId>, then talk to it in its slot with quox slot say.',
    evidence: 'Deploy, reboot and retire go through the governed tmux and slots planes; each slot checkout and message is recorded against the org.',
    requires: [
      { licence: 'dev-servers', name: 'Dev Servers' },
      { count: 'devServers', none: 'No dev server enrolled for your org', setup: 'quox dev enable <hostId>', setupNeeds: 'admin' },
    ],
  },
];

/**
 * Claims for the capabilities declared above (cli groups and plugin ids). Kept
 * beside the entries, merged in below, so the drift test reads one catalogue.
 */
const CLAIMS = {
  chat: { cli: ['chat', 'chat-status', 'conversation', 'llm', 'llm-policy', 'peek', 'aside', 'provider', 'llama'] }, // peek, aside: id lookup and the no-tools side question; provider: connect/list/test/install the AI chat runs on; llama: read-only status of the org's local model servers (QLLAMA)
  memory: { cli: ['memory', 'entity'], plugins: ['advanced-memory'] },
  qortex: { cli: ['brain'], plugins: ['quox-brain2'] },
  approvals: { cli: ['approvals', 'inbox', 'ask', 'presence', 'proposals', 'run-request', 'away', 'outcomes', 'waiting', 'runbook'] }, // runbook: check, then run on the owner's own terminal, a sha-pinned owner runbook an approved card names, and verify its results; waiting: everything waiting for you to answer as one numbered list; ask: a session puts a decision in the Approvals inbox (quox ask); presence: is the human away (approvals queue); proposals: proposals waiting on a person (list, show, decide, receipts); run-request: ask the human to run one command and read back its exit code and output; outcomes: success fixed up front for an approved action, readings, and the verdict a person gives
  actions: { cli: ['actions'] },
  mind: { cli: ['mind'] },
  receipts: { cli: ['aee', 'volt', 'trace', 'done', 'evidence', 'compliance', 'trust', 'fairness', 'review'], plugins: ['decision-evidence'] }, // fairness: read-only Fair Testing ledger for a second reviewer, a thin wrapper over scripts/matrix/fairness.mjs like `done`; review: signed Ed25519 review receipts for a patch digest (attest, show, missing); compliance: scheduled compliance report jobs over the evidence store (`quox compliance jobs list`); trust: `quox trust audit` scores every trust-layer check over the receipts (WARD chain, TSA anchors, facts receipt), `quox trust keys list` / `quox trust ward-format show` cover the signed key set and the WARD chain hash format
  vault: { cli: ['vault', 'integration'] },
  agents: { cli: ['agent', 'assistant', 'tool', 'powers', 'prompt'], plugins: ['prompts-library'] },
  workflows: { cli: ['workflow', 'run', 'trigger'], plugins: ['workflow-library'] },
  skills: { cli: ['skills'] },
  objectives: { cli: ['objective', 'loop'] },
  loops: { cli: ['dev'], plugins: ['qloop'] },
  lucid: { cli: ['lucid', 'aware', 'sitrep', 'awareness', 'oculus'] }, // oculus: the observer that watches your sessions and says what is waiting on you
  mail: { cli: ['mail'] },
  calendar: { cli: ['calendar'] },
  commitments: { cli: ['commitments', 'ladon'] }, // ladon: the office assistant's brief over what you promised, what needs you and its feed state (status, brief)
  investigate: { cli: ['lens', 'investigate', 'intel', 'rivals', 'reports'] }, // rivals: alias of intel (QuoxRivals); intel: watched targets, hypotheses with evidence for and against, predictions; reports: investigation briefings and opportunity portfolios, each line citing the record revision
  seo: { cli: ['seo'] },
  plan: { cli: ['plan'] },
  qlarity: { cli: ['qlarity', 'browser'], plugins: ['browser-q'] }, // browser: BrowserQ's verbs over the same plugin (capabilities, origins, inspect/read/console/network/screenshot, saved sequences and videos)
  voice: { cli: ['voice'], plugins: ['advanced-voice'] },
  slots: { cli: ['slot', 'claude', 'codex', 'wrap', 'sessions', 'active', 'restore'] }, // active: who is doing what across sessions, slots and agents; restore: bring sessions back after a reboot (AS-18)
  fleet: {
    // vm: Proxmox VMs + the disposable VM pool (HYPERION); offload: run a heavy command on a pool VM;
    // hyperion: HYPERION's VM activity view; router: MikroTik RouterOS read-only views via NETWATCH. wazuh: Wazuh triage + coverage reads (WAZ-5).
    // terminal: recordings of dashboard shell sessions to your hosts (SSH and local host shell).
    cli: ['fleet', 'quoxbox', 'backup', 'monitoring', 'mon', 'watch', 'vm', 'offload', 'hyperion', 'router', 'kuma', 'wazuh', 'terminal'],
    plugins: ['quoxagent-fleet', 'docker-fleet', 'proxmox', 'mikrotik-routeros', 'tailscale', 'wazuh', 'grafana', 'prometheus', 'uptime-kuma', 'backup-restore', 'system-maintenance'],
  },
  safety: { cli: ['safety', 'governance', 'policy', 'reach', 'inventory', 'fetch', 'research'] }, // fetch: the governed agent fetch allowlist; research: trusted research domains (org setting)
  hats: { cli: ['hat'] },
  contacts: { cli: ['contacts'] },
  signal: { cli: ['signal', 'opportunities', 'opp'] }, // signal: QuoxSignal sources, items and ideas (read only); opportunities/opp: the opportunities drawn from them and from people, scored, qualified and promoted
  'dev.servers': { cli: ['devbox'] }, // devbox: dev box mirrors (RepoBrain feed, Metron and Precompacticus usage, session-mail inboxes)
  notes: { cli: ['notes', 'blog'] }, // blog: `quox blog draft` saves a NotesQ draft and hands it to the blog publisher (never publishes)
};

const CAPABILITY_CATALOG = BASE_CATALOG.map((c) => (CLAIMS[c.id] ? { ...c, ...CLAIMS[c.id] } : c));

/**
 * Top-level `quox` commands that are deliberately not a capability, with why.
 * The drift test fails for any shipped command in neither a capability's `cli`
 * nor this map.
 */
const CAPABILITY_EXEMPT_CLI = {
  login: 'session plumbing, not a capability',
  logout: 'session plumbing, not a capability',
  whoami: 'session plumbing, not a capability',
  signup: 'account creation before any capability exists',
  open: 'opens a quox:// link; a convenience, not a domain',
  motion: 'the brand motion gallery; cosmetic',
  tips: 'terminal tips registry; cosmetic',
  capabilities: 'this very report',
  capability: 'alias of `quox capabilities` (this report and its `find`)',
  dashboard: 'opens the web dashboard signed in; a launcher, not a domain',
  config: 'local CLI profile and config, not an org capability',
  welcome: 'shows the welcome screen again; a convenience, not a domain',
};

/** Shipped plugin ids no capability covers yet, with why. */
const CAPABILITY_EXEMPT_PLUGINS = {
  quoxtrade: 'trading dashboard plugin; no governed Quox verb or agent surface yet',
  'cognitive-topology': 'visualisation plugin; dashboard-only view of existing data',
  'aocl-compliance-suite': 'AOCL protocol bundle; surfaced under governance docs, not a runtime capability',
  'aocl-developer-kit': 'AOCL protocol bundle; developer kit, not a runtime capability',
  opsdeck: '3D ops view of existing fleet data; dashboard-only',
  'local-inference': 'local model host; reported through the provider capabilities when connected',
  visualizations: 'dashboard visual pack; cosmetic',
  cogcore3d: '3D view of existing data; dashboard-only',
  'quoxmind-pro': 'QuoxMind tier bundle; entitlement package, not a distinct capability',
  'quoxmind-complete': 'QuoxMind tier bundle; entitlement package, not a distinct capability',
  'quoxbox-macmini': 'QuoxBox Mac-mini agent; hardware-specific, reported by `quox quoxbox`',
  'chief-team-small': 'Chief team size bundle; entitlement package',
  'chief-team-medium': 'Chief team size bundle; entitlement package',
  'chief-team-enterprise': 'Chief team size bundle; entitlement package',
};

module.exports = { CAPABILITY_CATALOG, CAPABILITY_EXEMPT_CLI, CAPABILITY_EXEMPT_PLUGINS, SERVICES };
