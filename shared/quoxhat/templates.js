/**
 * QUOXHAT P1 — built-in hat templates (QUOXHAT_STUDY.md §4).
 *
 * Versioned templates installed lazily into org-owned quoxhat_hats records.
 * Bump TEMPLATE_VERSION on any membership change: the store appends a new
 * reviewable revision ONLY for hats whose latest revision is still
 * template-authored; org-customised hats are never overwritten (study §3).
 *
 * HONESTY: memberships below are curated starting sets drawn from the real
 * agent/tool registry at authoring time. They ship in 'preview' status —
 * nothing enforces them until P2, and P2's publication gate must validate
 * every membership against the live server registry before 'published'.
 */

import { QUOXHAT_SCHEMA_VERSION } from './contract.js'

export const TEMPLATE_VERSION = 72

// QUOXPLAN-TERMINAL P18 v72 (ev_mxo1n2z2_f14b4f): quox holds quoxplan_timeline (the server's schedule and critical path,
// the data `quox plan timeline` draws) beside quoxplan_stream_brief, so chat stops inferring the schedule from depends_on.
// A read, on demand on Default (outside the 128 cap); the D3 roadmap-schedule route offers it.

// QINTEL R5 chat rung v70 (2026-11-28, owner 2026-11-27 "report for approval or decisions"): quox holds reports_list and
// reports_show (the org's QuoxReports, inert-data digests; reads, on demand on Default, outside the 128 cap) and
// reports_generate (appends one report built from reads, policy-mediated, a per-kind allowlist and a per-org hourly cap).
// A write, so it joins the Assistant hat's 'reports' bundle (budget 92 -> 93); the D3 reports-generate route offers it.
// QINTEL proposals loop piece 4 v69 (2026-11-27, VULCAN ruling 21:19Z): quox holds proposals_request_decision (FILES a
// decision request card bound to a proposal's revision and round; a person decides it by approving the card, chat never
// decides). A write (always-propose), so it sits in the Assistant hat's new 'proposal-decisions' bundle (budget 91 -> 92),
// like the intel writes; the D3 decide-request route offers it on Default's permissive grant.

// QINTEL undo v68 (2026-11-24, owner card 01M86TPTJZ779ARWJY4K3X775W): quox holds intel_withdraw (take back the person's
// OWN intel add as an appended withdrawal; anyone else's record is refused in chat). A write, so it joins the Assistant
// hat's 'intel' bundle (budget 90 -> 91); the D3 intel-write route offers it.

// QINTEL-R3 slice 3 v67 (2026-11-23, rebased from v65 onto main's v66 lens writes): quox holds the intelligence-model
// writes (intel_target_add, intel_observe, intel_hypothesis_add, intel_evidence_add, intel_predict,
// intel_hypothesis_reassess, intel_prediction_resolve), as the person, on the store `quox intel` writes. Default is at its
// 128 cap and writes never sit in on_demand_reads, so they sit in the Assistant hat's 'intel' bundle (budget 83 -> 90),
// like the LI-4 and lens writes; the D3 intel-write route offers them on Default's permissive grant. Reassess and resolve
// are always-propose (approvalGate.js).

// SCOUT-OUTCOMES v63 (2026-11-21, quox#1917, proofs chatgen-scout-outcomes-goals-hit / -show-reading: chat said no goal
// existed): quox holds outcomes_list and outcomes_show (the org's outcome measurements: success definition, baseline,
// readings, a person's verdict; the store `quox outcomes list|show` reads). Reads, on demand on Default (outside the 128
// cap); the D3 outcomes route offers them. Defining, recording and resolving stay in the CLI.

// QINTEL-P1 slice 2 v65 (2026-11-21, rebased from v62): quox holds lens_library_list and lens_library_show (the org's own lens library), reads on demand on Default, inert-data digests.
// QINTEL-P1 slice 3 v66 (2026-11-21, rebased from v63): quox holds lens_library_add and lens_library_edit (writes, as the person); Default is at its 128 cap and writes never sit in on_demand_reads, so they sit in the Assistant hat's 'lenses' bundle (budget 81 -> 83), like the LI-4 writes; the D3 lens-library-write route offers them on Default's permissive grant.

// WAZ v61 (2026-11-20, SEER proof monitoring/wazuh-report-show-latest FAILED: "my tools can't open its contents"): quox and
// ARGUS hold wazuh_report_show, a read of a stored Wazuh posture report (newest by default, org from the turn, never the
// signature). On demand on Default (outside the 128 cap); the D3 wazuh-report-show route offers it.

// LUCID-INTELLIGENCE LI-4 v60 (2026-11-20, free-org ask "switch on goal ranking" answered "no such switch"): quox holds
// lucid_settings, the LUCID Herald's Pro switches (goal ranking, interruption budget): get reads them with the plan words,
// set FILES one approval card (refused plainly without the plan or an admin). A write (it files a card), so it sits in the
// Assistant hat's 'lucid-settings' bundle behind hat_load_bundle, like lucid_insight_feedback_request (Default is at its
// 128 cap). The D3 lucid-settings route offers it on a goal-ranking or interruption-budget ask.

// QINTEL-R3 slice 2 v59 (2026-11-18, rebased from v54): quox holds intel_targets and intel_target_brief (the org's intelligence
// model: watch targets, hypotheses with evidence for and against, predictions). Reads, on demand on Default (outside the
// 128 cap); the D3 intel route offers them. Stored and fetched-source text comes back as inert quoted data.

// QINTEL-R2 v58 (2026-11-18, chat rung; rebased from v56): quox holds opportunities_list and opportunities_show (the org's opportunities,
// ranked list and one with its append-only history; the store `quox opportunities list|show` reads). Reads, on demand
// on Default (outside the 128 cap); the D3 opportunities route offers them. Qualifying and promoting stay a person's act
// in the CLI.

// VAULT-OAUTH P4 v57 (2026-11-18, rebased from v52): quox holds connect_link and connect_status (a one-time connect link for the
// person of this turn, and its state). On demand on Default and the Assistant hat; the connect-my-account pin offers them.

// LUCID-INTELLIGENCE v56 (2026-11-18, live scratch ask "What does LUCID reckon needs me today?"): quox holds lucid_brief
// (LUCID's short brief, read-only, free). On demand on Default (outside the 128 cap), like lucid_goals and lucid_insights;
// the lucid-brief intent pin offers it on a "what needs me today / what's on / morning brief" ask.

// LUCID-INTELLIGENCE LI-4 v54 (2026-11-17, chat feedback path): quox holds lucid_insight_feedback_request, which FILES one
// approval card for a person's feedback on a LUCID insight (useful / not useful / wrong); the person's approval records it
// as theirs. A write (it files a card), so it sits in the Assistant hat's 'lucid-feedback' bundle behind hat_load_bundle,
// like commitments_request_transition (Default is at its 128 cap). The D3 lucid-insight-feedback route offers it on a
// feedback ask only.

// QINTEL v51 (2026-11-16, main red on quoxhatRegistryInvariant): proposals_draft and proposals_from_seo FILE a pending
// proposal, so VULCAN LOW (564dfed7c) made them writes; as on_demand_reads the executeTool gate then refused them as a
// write via a read-only path. They move to Default's 'proposals' bundle (like send_notification): a governed load, each
// call still files for a person to decide and never decides. The D3 quoxproposals-draft / -from-seo routes are unchanged.

// QUOXPROPOSALS P3 v50 (2026-11-16): quox holds proposals_from_seo, which FILES one pending QuoxProposals proposal from a
// QuoxSEO finding (the from-seo route's core) for a person to decide and never decides. Same reasoning as proposals_draft
// below: on demand on Default (outside the 128 cap); the D3 quoxproposals-from-seo route offers it on a promote ask only.

// QINTEL-Q6 v49 (2026-11-14): quox holds proposals_draft, which FILES one pending QuoxProposals proposal (a QuoxPlan
// handoff) for a person to decide and never decides. Like blog_draft_submit (files, never publishes) it is on demand on
// Default (outside the 128 cap); the D3 quoxproposals-draft route offers it on a drafting ask only, read turns withhold it.

// QUOXPROPOSALS-CHAT v47 (2026-11-14, proof approvals/chatgen-proposals-list): quox holds proposals_list, proposals_show
// and proposals_receipts (QuoxProposals, the org's decision proposals; chat had answered from InboxQ mail proposals).
// Reads, on demand on Default (outside the 128 cap); the D3 quoxproposals route offers them. Deciding stays a person's act.

// VULCAN v44 (2026-11-12): quox holds web_fetch_allowlisted (the governed GET for org-admin-allowlisted URL prefixes)
// BESIDE web_read. A read, on demand on Default (outside the 128 cap). D3 routes one way: an allowlisted URL in the
// ask offers web_fetch_allowlisted and withdraws web_read; any other URL keeps web_read (turnToolSelection.js).

// HYPERION-NEXT P10 v43 (2026-11-11, the hardware parts list): quox and beacon hold fleet_hw_parts ("what hardware do I
// need to buy?", the org's server-side hardware parts list). A read, on demand on Default (outside the 128 cap); the D3
// fleet-hw-parts route offers it. Adding and marking items is a person's job (quox fleet hw parts add / set).

// AQ-9H LADON P1a v42 (2026-11-10): the commitments store tools (lib/commitments/tools.js). quox holds them as a
// TEMPORARY grant until Ladon exists (Phase 2 removes them from quox). The two reads, commitments_list and
// commitments_show, are on demand on Default (on-demand reads do not count toward the 128 cap); the three
// writes (commitments_add, commitments_propose, commitments_request_transition, the last always an approval
// card) sit in the Assistant hat's Commitments bundle beside the P8 commitment_* tools.

// QINTEL 2a v41 (2026-11-10): quoxlens_panel (the QuoxLens Critic consensus panel) joins quoxlens_apply in the
// approval-gated governance bundle; quox held it with no hat (quoxhatRegistryInvariant).

// QINTEL 1b v40 (2026-11-10, the loop in chat): quox holds quoxplan_read_plan (a stream's full plan doc + version list)
// beside quoxplan_stream_brief. A read, on demand on Default (outside the 128 cap); the D3 plan-critique route offers it.
// The plan/stream/follow-up WRITES stay with ROADY and are reached by delegation, so no write joins any hat here.

// HYPERION-NEXT P10 v39 (owner 2026-11-10, bare-metal hardware health): quox holds fleet_hw_read (the stored per-host
// hardware report: fans, PSUs, RAM/ECC, CPU machine checks, RAID battery, BMC event log). A read, on demand on Default
// (outside the 128 cap); the D3 fleet-hw route offers it for "is any hardware failing?".

// QUOXPLAN-TERMINAL v38 (owner 2026-11-08): QuoxPlan "action items" are named follow-ups. quox holds quoxplan_followups
// (open follow-ups on a roadmap: raised when a stream goes BLOCKED or needs a DECISION, plus manual ones) beside
// quoxplan_brief. A read, on demand on Default (on-demand reads do not count toward the 128 cap); the D3 roadmap
// follow-ups route offers it. It is not the Action Tracker board (action_list), which chat had confused it with.

// QUOXPLAN-TERMINAL v37 (2026-11-08): quox holds quoxplan_brief (whole-roadmap summary, first reach for priorities /
// blocked / what next) and quoxplan_search beside quoxplan_stream_brief. Both are reads, on demand on Default because
// Default is at its 128 cap; the D3 roadmap routes offer them. The DevOps work bundle (READS.work) is at its 65 budget,
// so they are not added there; a DevOps conversation still reaches quoxplan_stream_brief and quoxplan_streams.

// quox#1514 v36 (2026-11-05): the assistant hat's InboxQ email bundle carries inbox_propose_draft beside the other
// InboxQ propose tools (queues a reply draft + one Approvals item, the held email_send; never sends). Budget 72 -> 73.

// quox#1505 v34 (2026-11-05): security_verify_engagement (an engagement's WARD witness verdict, the same code as
// `quox engagement verify`) joins Default's on_demand_reads beside security_get_engagement, and NSOC's diagnostic
// bundle. Read-only; Default stays at its 128 cap.

// QUOXON v33 (owner decision A, 2026-11-04): Default gains action_analyse in on_demand_reads (quox now holds the
// read-only Action board analysis beside the board writes). Default stays at its 128 cap.

// CONTACTSQ v28 (owner 2026-10-25, "can not add contacts"): contacts_add (the conversation write, non-privileged, gated
// as a proposal for an agent and authorized by the user's own direct ask) takes the place of contacts_focus in Default's
// contacts bundle, and contacts_list (the complete paged list) joins contacts_focus in the on-demand reads, so no
// capability leaves Default and it stays at 128.

// BRAIN2 v26 (2026-10-19, proof mind/t3-brain-suggestions): quox holds brain_suggestions (the brain's starter
// questions, a read like its brain_* siblings). On demand on Default because Default is at its 128 cap.

// QUOXON v20 (quox#908, owner 2026-10-14 option 1): Default gains tools.on_demand_reads, read-only
// tools D3 offers only when a question needs them; they do not count toward max_manifest (128).
// The reads evicted for cap room on 2026-10-14 come back through it: grafana_dashboards,
// security_check_policy, security_get_engagement, security_list_findings, calibration_self_audit,
// agh_chain_leaderboard, x_budget_status, contacts_resolve, contacts_find. Invariant tests keep every
// entry read-only, non-privileged and real.

// CONTACTSQ v19 (owner 2026-10-14, "add the contacts count and brief tools"): contacts_count (how many
// contacts, by kind/status/relationship) is explicit on Default and joins the Assistant contacts bundle
// with contacts_brief. Cap room: contacts_find (substring name find) leaves quox's grant and Default's
// people bundle; contacts_search (ranked, same store) covers name lookups there, and the contactsq,
// inboxq and action-q agents keep contacts_find. Default stays at 128.

// QUOXON-PROOF v16: proof_status (the proof board, "what's working") is explicit on Default.
// Cap room: x_budget_status (an X posting budget read, rarely asked of the orchestrator; the X
// publishing hat keeps it and `quox x budget` covers it) leaves quox's grant and Default's ops
// bundle; Default stays at 128.

// QUOXON-PROOF v17: security_list_engagements (count + by_status) and notesq_list (collection and
// tag facets) are explicit on Default (notesq_list moves out of the workspace bundle, count
// neutral). Cap room for the engagement read: grafana_dashboards leaves quox's grant and the
// infra bundle (the DevOps hats and the metrics agents keep it). Default stays at 128.

// QUOXON-PROOF v15: files_plugin_list (Files plugin store, `quox file list`) is explicit on
// Default. Cap room: quoxchat_simulate_message (a widget test-send, rarely asked of the
// orchestrator) leaves quox's grant and the ops bundle; Default stays at 128.
//
// QUOXON-PROOF v14 (lane P1, quox#864 #878): inbox_stats (HITL inbox counts, read) is explicit
// on Default and in the Assistant inbox bundle. safety_status and quoxseo_summary move from
// Default's read bundles to its explicit list (count unchanged), so every read a proof-suite
// `tool` check names is presented without a bundle step (test/proofSuiteDefaultReach.test.js).
// Cap room: contacts_dial leaves Default's contacts bundle (it stays on the Assistant hat's
// contacts bundle; on Default a direct human ask still runs it, the J2 rule, never a switch card).
//
// QUOXON-PROOF v12 (lane I, quox#822-#825): llm_status, llm_policy, backup_overview and
// live_sessions join the awareness bundle; prompt_list and prompt_read join workspace.
// All read-only and org-scoped from the turn.

// QUOXON-REACH v11 (SITE-CLI proof matrix, 2026-10-13): 101 of 158 agent tools sat in
// no hat, so a scoped conversation could never be offered them (lucid_situation among
// them, though sitrep is core). v11 puts every tool the orchestrator holds in a hat:
// every READ is reachable from Default through a loadable bundle (Default reaches
// every capability without carrying every tool), reads also join the scoped hat they
// belong to, and WRITES go to the hat that owns them, host/infra effects only in the
// privileged hats (DevOps, NSOC). Enforced by services/collector/test/
// quoxhatRegistryInvariant.test.js.
//
// v13 QUOXON lane S: slot_create / slot_checkout in DevOps delivery beside slot_say /
// slot_assign (the Default hat is at the 128-tool hard cap; under enforcement a Default
// user reaches them through hat_propose_switch).
//
// QUOXON-ASK v12 (lane J): quox_cli (any read-class CLI leaf, as the caller) is explicit
// in Default, so the conversation reaches every CLI read without a bundle step;
// quox_cli_write (write-class leaves, always an approval card) sits only in the
// privileged hats' approval-gated bundles (DevOps change, NSOC active-ops).
//
// Read bundles shared by Default and the scoped hats. Pure reads: org-scoped from the
// turn, no effect, so loading one is never a privilege step.
// v14: reads presented explicitly on Default (a read-only ask names them directly), so the
// Default hat's bundles leave them out and the fully loaded count stays within the cap.
const DEFAULT_EXPLICIT_READS = ['inbox_stats', 'safety_status', 'quoxseo_summary', 'files_plugin_list', 'proof_status', 'security_list_engagements', 'notesq_list', 'objective_counts', 'voice_calls']
// v51: also skips Default's on_demand_reads, so a read moved on demand for cap room leaves the bundle (never double-listed).
const notOnDefaultExplicit = (tools) => tools.filter((n) => !DEFAULT_EXPLICIT_READS.includes(n) && !DEFAULT_ON_DEMAND_READS.includes(n))

const READS = {
  awareness: ['lucid_situation', 'lucid_item', 'org_directory', 'agent_directory', 'identity_status', 'install_status', 'license_status', 'plugin_list', 'spend_status', 'reach_agent', 'safety_status', 'standing_grants_list', 'llm_status', 'llm_policy', 'backup_overview', 'live_sessions'],
  knowledge: ['quoxbrain_read', 'brain_context', 'brain_check', 'brain_why', 'brain_brief', 'brain_related', 'brain_neighbours', 'brain_history', 'memory_history', 'session_search', 'web_read', 'codebase_query', 'recall'],
  workspace: ['prompt_list', 'prompt_read', 'notesq_search', 'notesq_list', 'notesq_read', 'calendar_layers_list', 'calendar_agenda', 'calendar_coverage_status', 'calendar_event_get', 'list_files', 'search_files', 'read_file', 'vault_list', 'vault_types'],
  mail: ['inbox_accounts', 'inbox_zones', 'inbox_search', 'inbox_report_latest', 'list_approvals', 'email_read', 'commitment_list'],
  people: ['contactability_check', 'call_provider_readiness', 'contacts_context'],
  work: ['list_workflows', 'get_workflow', 'list_executions', 'get_execution', 'list_schedules', 'validate_workflow', 'execution_intelligence', 'get_objective_results', 'quoxplan_roadmaps', 'quoxplan_streams', 'quoxplan_stream_brief', 'quoxplan_notes', 'action_list', 'slot_list', 'slot_read', 'skills_list', 'skill_view', 'plan_artifact_get', 'plan_artifact_diff'],
  evidence: ['governance_read', 'compliance_read', 'quoxlens_read', 'noc_tool_outcomes', 'ward_verify', 'ward_status', 'delegation_router_advise', 'query_envelopes', 'get_envelope_chain', 'list_evidence', 'security_audit'],
  // Host and cluster health reads (no exec: ssh_exec, network_check, db_query and the
  // proxmox/docker change tools stay in the privileged hats).
  infra: ['docker_status', 'proxmox_cluster_status', 'tls_cert_info', 'doneengine_readiness', 'core_health'],
  ops: ['quoxagent_status', 'quoxagent_logs', 'screencap_status', 'screencap_list_pages', 'screencap_compare', 'screencap_validate', 'quoxchat_read', 'quoxchat_search_knowledge', 'quoxseo_summary', 'quoxseo_issues', 'quoxseo_changes', 'quoxseo_urls'],
}

// Tools deliberately in NO hat, each with the reason. Empty today: every tool the
// orchestrator holds has a hat. An entry here is a decision, never a default.
export const HATLESS_TOOLS = {}

// quox#908: read-only tools reachable on Default only when D3 routes them for the turn.
export const DEFAULT_ON_DEMAND_READS = [
  'grafana_dashboards',
  // LUCID-INTELLIGENCE 2026-11-12: the person's goals from LUCID's World Model (read), for "my goal <title>" asks
  // (proof lucid/chatgen-lucid-goals-show); here, not in the awareness bundle, because Default sits at its 128 cap.
  'lucid_goals',
  // lucid_insights (2026-11-14): LUCID's insights with their confidence, read on demand for the same cap.
  'lucid_insights',
  // lucid_told (quox#2165): what LUCID told the person (`quox lucid told`), read on demand for the same cap.
  'lucid_told',
  // lucid_brief (2026-11-18): the person's office brief, read on demand for the same cap.
  'lucid_brief',
  'security_check_policy', 'security_get_engagement', 'security_list_findings', 'security_verify_engagement',
  'calibration_self_audit', 'agh_chain_leaderboard',
  'x_budget_status',
  'contacts_resolve', 'contacts_find', 'contacts_list', 'contacts_focus',
  // quox#1062: backup totals and success/failure counts (keeper's backup-status call), beside backup_overview;
  // on demand because Default is at its 128 cap.
  'backup_status',
  // WAZ-11 2026-11-12: verify an EXISTING signed Wazuh posture report (read, WARD key only), offered when the
  // wazuh-report-verify route fires; on demand because Default is at its 128 cap.
  'wazuh_report_verify',
  // WAZ v61 2026-11-20 (proof monitoring/wazuh-report-show-latest): read what an EXISTING posture report found (newest by
  // default), offered when the wazuh-report-show route fires; on demand because Default is at its 128 cap.
  'wazuh_report_show',
  // v64 2026-11-21: v62's on-demand wazuh_incident_get is withdrawn (it broke the argus-only pin in
  // wazuhIncidentsArgusTool.test.js and ranked onto a credential ask); ARGUS alone holds the incident reads again.
  // QUOXON-PROOF 3abe6fd97: the backup job list beside backup_overview ('list my backups'), on demand for the same cap.
  'keeper_backup_list',
  // QVOICE P18 be07caff2: per-line voice policy (opener/brand/ivr/voice), org-scoped read; on demand for the cap.
  'voice_numbers',
  // LUCID-INTELLIGENCE 2026-11-12: caller identities (caller number -> user, masked), on demand for the same cap.
  'voice_identities',
  // HYPERION-NEXT P10 v39: bare-metal hardware report (fleet_hw_read), on demand for the cap.
  'fleet_hw_read',
  // HYPERION-NEXT P10 v43: the hardware parts ("shopping") list (fleet_hw_parts), on demand for the cap.
  'fleet_hw_parts',
  // OBJECTIVES-CHAT: an objective's envelope ids + WARD status ("show me the evidence for that"), on demand for the cap.
  'objective_evidence',
  // CONTACTSQ v22: handoff notes, masked (count and age only, never the text); quox reached for it and was refused.
  'contacts_handoffs',
  // BRAIN2 v26: the brain's starter questions ("what could I ask my brain"); on demand for the cap.
  'brain_suggestions',
  // QORTEX-VNEXT P3 v53: who first said an idea, a person or the AI (GET /brain/first), offered by the D3 brain-first
  // route (proof chatgen18-brain-first called brain_history on a Qortex note); on demand for the cap.
  'brain_first',
  // QUOXON owner decision A (2026-11-04): the read-only Action board analysis ("what's open, anything overdue
  // or stale"), now in quox's grant beside the board writes; on demand for the cap.
  'action_analyse',
  // quox#908 browser lane: the governed qlarity read tier for page-inspection asks.
  // qlarity_eval (arbitrary JS, always a human approval) is never on Default.
  'qlarity_open', 'qlarity_inspect', 'qlarity_close',
  // VULCAN v44: the governed allowlisted GET, offered only for a URL on the org's fetch allowlist (web_read otherwise).
  'web_fetch_allowlisted',
  // AQ-9H LADON P1a v39: the person's commitments (promises with a counterparty and the verbatim source line), reads
  // scoped to the signed-in person; on demand for the cap.
  'commitments_list', 'commitments_show',
  // AQ-9H LADON P7 slice 1: the person's own daily close / weekly review (a person-scoped read from receipts); on demand.
  'ladon_review',
  // Proof blitz 2026-10-14 (security lane): compliance posture, reports and scheduled jobs (reads only;
  // generate / schedule / cancel stay with auditus).
  'compliance_posture', 'compliance_get_reports', 'compliance_list_jobs',
  // quox#911 / #909 purpose routes (turnToolSelection.js): reads the D3 purpose rows offer.
  'ward_query_entries', 'ward_verify_chain', 'loop_sessions', 'loop_suggest',
  // Proof run 2026-10-14 (notes lane): NotesQ reads beyond list/search/read, offered by the D3 notes routes.
  'notesq_health', 'notesq_history', 'notesq_related', 'notesq_suggest_links',
  // Proof run 2026-10-15 (calendar lane): Calendar-Q reads beyond the workspace bundle, offered by the D3 calendar routes.
  'calendar_overlay', 'calendar_clashes', 'calendar_schedules_overview', 'calendar_changes', 'calendar_prep', 'calendar_brief_input',
  // Proof run 2026-10-15 (mail lane): InboxQ reads beyond the email bundle (message body, folders, proposals, blocked senders).
  'inbox_get', 'inbox_folders', 'inbox_proposals', 'inbox_blocked',
  // Proof blitz 2026-10-15 (receipts lane): AEE and VOLT evidence reads (certify / bundle writes stay with auditus).
  'aee_get_stats', 'aee_query_envelopes', 'volt_list_runs', 'volt_verify_run',
  // REL424-EVIDENCE (4.2.4 fresh-install proof): AOCL enforcement decisions (read, org scoped).
  'aocl_get_decisions',
  // PRESENCE-CHAT (owner 2026-10-19): people online from the presence store (read, org scoped).
  'presence_list',
  // AWAY MODE slice 1 (owner card 01K7JFEGU7THVMC24W0JK06NN9): the grouped away digest (read, org scoped).
  'away_digest',
  // Proof blitz 2026-10-15 (code lane, quox#942): BOB's build reads, offered by the D3 bob-build route (writes stay with BOB).
  'bob_build_status', 'bob_build_history', 'bob_log_tail', 'bob_detect_repeated_failures', 'bob_preflight', 'bob_build_targets',
  // BOB-DEVSUITE 2026-10-28: verify_deploy is a read; quox must verify independently before calling a build good.
  'bob_verify_deploy',
  // v30 MAIN-RED: inbox_sync (QLOOP, pulls new mail in before a mail read; the mail D3 route offers it) and blog_draft_submit
  // (BLOG-DRAFT, saves a note + hands off to the publisher, never publishes) were granted to quox with no hat.
  'inbox_sync', 'blog_draft_submit',
  // DEV-SERVERS chat (v31): read-only dev server views (registry, doctor checks, skill-pack state, tmux list), offered by the D3 dev-servers route.
  'dev_servers_list', 'dev_server_doctor', 'dev_skills_status', 'dev_sessions_list',
  // Terminal hand-off: proposes a slash command to the user's TUI (read-only, executes nothing), offered by the D3 terminal-command route.
  'terminal_suggest_command',
  // QUOXPLAN-TERMINAL v37: the whole-roadmap brief and roadmap search, offered by the D3 roadmap routes; on demand for the cap.
  'quoxplan_brief', 'quoxplan_search',
  // QUOXPLAN-TERMINAL v38: QuoxPlan follow-ups (server: action items), offered by the D3 roadmap follow-ups route.
  'quoxplan_followups',
  // QINTEL 1b v40: a stream's full plan doc + versions, offered by the D3 plan-critique route.
  'quoxplan_read_plan',
  // QUOXPLAN-TERMINAL P18 v72: the roadmap schedule and critical path, offered by the D3 roadmap-schedule route.
  'quoxplan_timeline',
  // QUOXPROPOSALS-CHAT v47: the org's decision proposals (QuoxProposals), offered by the D3 quoxproposals route.
  'proposals_list', 'proposals_show', 'proposals_receipts',
  // QINTEL-R2 v56: the org's opportunities (read-only), offered by the D3 opportunities route.
  'opportunities_list', 'opportunities_show',
  // SCOUT-OUTCOMES v62: the org's outcome measurements (read-only), offered by the D3 outcomes route.
  'outcomes_list', 'outcomes_show',
  // v51 cap room (no cap raise): the QuoxPlan roadmap list and stream brief, offered by the D3 roadmap routes like quoxplan_brief.
  'quoxplan_roadmaps', 'quoxplan_stream_brief',
  // QINTEL-R3 slice 2 v59: the org's intelligence model (watch targets, one target's brief), offered by the D3 intel route.
  'intel_targets', 'intel_target_brief',
  // QINTEL-P1 slice 2 v65: the org's own lens library (list, one lens with its versions), offered by the D3 lens-library route.
  'lens_library_list', 'lens_library_show',
  // QINTEL R5 v70: the org's QuoxReports (list, one report as written), offered by the D3 reports route.
  'reports_list', 'reports_show',
  // v51: proposals_draft / proposals_from_seo moved to the 'proposals' bundle (they file, so they are writes).
  // v57 VAULT-OAUTH P4: connect_link (a one-time link for the person of this turn, no secret field, no outward effect until
  // they open it) and connect_status (its state, read), offered by the connect-my-account pin; on demand for the cap.
  'connect_link', 'connect_status',
]

const base = (def) => ({ schema_version: QUOXHAT_SCHEMA_VERSION, ...def })

export const HAT_TEMPLATES = {
  default: {
    name: 'Default',
    template_version: TEMPLATE_VERSION,
    definition: base({
      purpose: 'General conversation with discovery and delegation; reaches every capability without carrying every tool.',
      agents: { orchestrator: 'quox', specialists: [] },
      tools: {
        explicit: [
          'hat_catalogue', 'hat_load_bundle', 'hat_propose_switch',
          'delegate_to_agent', 'memory_search', 'memory_save',
          'create_inbox_item', 'fleet_status', 'metrics_query',
          // v6 CONTACTSQ: read-only, masked cards only (never a raw number/email).
          // contacts_brief (counts) is explicit; contacts_resolve (phone/email to card) leaves quox and Default (cap 128); contactsq, action-q and Assistant keep it.
          // contacts_count (owner 2026-10-14): "how many contacts" binds to a named count read.
          'contacts_search', 'contacts_brief', 'contacts_count',
          // v7 CONTACTSQ P2: which channel may I use (read-only), and live objection
          // capture, explicit because "stop contacting me" must be instant (reduces reach only).
          'contacts_best_channel', 'contacts_record_objection',
          // v8 CONTACTSQ P3: interaction history, refs only (read-only).
          'contacts_timeline',
          // v9 QUOXHAT #721: "jot this down" must reach NotesQ. The Default hat is
          // permissive, so brain_save was already AUTHORIZED by the grant ceiling;
          // it was missing from PRESENTATION, so the model reached for memory_save.
          'brain_save',
          // v12 QUOXON-ASK: every read-class quox CLI leaf, as the caller (lib/quoxCliTools.js).
          'quox_cli',
          // v13 QUOXON-ASK J2 (quox#868): "say hello to the X slot" / "make a slot quox3" are
          // ordinary asks; out of the hat they turned into a hat-switch card. slot_say is
          // witnessed; slot_create/slot_checkout run only on the user's own direct request.
          'slot_say', 'slot_create', 'slot_checkout',
          // v14 QUOXON-PROOF (quox#864 #878): reads a proof-suite ask names directly.
          ...DEFAULT_EXPLICIT_READS,
        ],
        // quox#657 (M4): send_notification was explicit (base, un-gated) —
        // the only notable write tool reachable with zero governed step.
        // Moved into a bundle so it requires hat_load_bundle first.
        bundles: [
          { key: 'notify', name: 'Notifications', tools: ['send_notification'] },
          // v51 QINTEL: filing a proposal for a person to decide is a write, so it sits behind hat_load_bundle.
          { key: 'proposals', name: 'Proposals (file for a person to decide)', tools: ['proposals_draft', 'proposals_from_seo'] },
          // v6 CONTACTSQ: reaching a person is an outward effect, so it sits behind
          // hat_load_bundle; each call is still gated (approval or standing grant).
          // v14: contacts_dial moved to the Assistant hat only (cap room for inbox_stats).
          { key: 'contacts', name: 'Contacts & calling', tools: ['contacts_add'] },
          // v13 (cap room for the slot tools, no cap raise): contacts_send and the batch
          // dial/send tools live on the Assistant hat's contacts bundle; a direct human ask
          // for one is not turned into a hat switch (non-privileged tools).
          // v11 QUOXON-REACH: every read the orchestrator holds, by domain, one load away.
          { key: 'awareness', name: 'Situation, identity & install (read)', tools: notOnDefaultExplicit(READS.awareness) },
          { key: 'knowledge', name: 'Knowledge & history (read)', tools: notOnDefaultExplicit(READS.knowledge) },
          { key: 'workspace', name: 'Notes, calendar, files & vault names (read)', tools: notOnDefaultExplicit(READS.workspace) },
          { key: 'mail', name: 'Mail & approvals (read)', tools: notOnDefaultExplicit(READS.mail) },
          { key: 'people', name: 'People & reachability (read)', tools: notOnDefaultExplicit(READS.people) },
          { key: 'work', name: 'Workflows, plans, skills & slots (read)', tools: notOnDefaultExplicit(READS.work) },
          { key: 'evidence', name: 'Governance & evidence (read)', tools: notOnDefaultExplicit(READS.evidence) },
          { key: 'infra', name: 'Host & cluster health (read)', tools: notOnDefaultExplicit(READS.infra) },
          { key: 'ops', name: 'Agents, captures, chat widgets & SEO (read)', tools: notOnDefaultExplicit(READS.ops) },
        ],
        connector_families: [],
        // v20 quox#908: D3-routed reads beyond the cap (read-only; never presented wholesale).
        on_demand_reads: DEFAULT_ON_DEMAND_READS,
      },
      // v11: fully loaded the Default hat carries every read (the invariant test sums it);
      // what the model sees first stays initial_tool_target, and D3 bounds each turn.
      budgets: { initial_tool_target: 12, max_manifest: 128 },
      selection: { mode: 'manual' },
      transitions: { allowed: 'any', confirm: 'none', privileged: false },
    }),
  },
  assistant: {
    name: 'Assistant',
    template_version: TEMPLATE_VERSION,
    definition: base({
      purpose: 'Personal organisation: InboxQ email, pending approvals, notifications and memory.',
      agents: { orchestrator: 'quox', specialists: [] },
      tools: {
        explicit: [
          'hat_catalogue', 'hat_load_bundle', 'hat_propose_switch',
          'delegate_to_agent', 'memory_search', 'memory_save',
          'create_inbox_item',
        ],
        bundles: [
          // v4 (2026-10-01): populated from quox's LIVE resolved grant —
          // bundle tools materialize only via grant intersection, so every
          // name here was verified against /api/v1/tools/list?agent_id=quox.
          // Specialist depth (InboxQ internals etc.) stays via delegation.
          // quox#657 (M4): send_notification moved here from explicit — it
          // was the only notable write tool reachable with zero governed
          // step; now it requires hat_load_bundle('inbox') first.
          { key: 'inbox', name: 'Inbox & approvals', tools: ['list_approvals', 'inbox_stats', 'approve_request', 'deny_request', 'send_notification'] },
          // v11: the InboxQ reads join email (they were reachable only by delegation).
          { key: 'email', name: 'InboxQ email', tools: ['email_read', 'email_send', 'inbox_accounts', 'inbox_zones', 'inbox_search', 'inbox_report_latest', 'inbox_propose_block', 'inbox_propose_create_folder', 'inbox_propose_move', 'inbox_propose_draft'] },
          { key: 'organisation', name: 'Commitments & recall', tools: ['commitment_create', 'commitment_list', 'commitment_resolve', 'recall', 'entity_note', 'commitments_list', 'commitments_show', 'commitments_add', 'commitments_propose', 'commitments_request_transition'] },
          // v11 QUOXON-REACH: notes, calendar, files and vault names (read), and the
          // personal writes: the Action Tracker board, memory/brain corrections on the
          // user's own notes, and standing watches (a proposal, never a trip).
          { key: 'workspace', name: 'Notes, calendar & files (read)', tools: READS.workspace },
          // SEER calendar/event-propose (2026-11-16): propose an event (no external effect, the calendar OWNER only; the
          // create stays off quox and always needs an approval).
          { key: 'calendar-propose', name: 'Propose a calendar event', tools: ['calendar_event_propose'] },
          // v54 LI-4: feedback on a LUCID insight files an approval card; the person's approval records it as theirs.
          { key: 'lucid-feedback', name: 'LUCID insight feedback (files for a person to approve)', tools: ['lucid_insight_feedback_request'] },
          // v60 LI-4: LUCID's Pro switches (goal ranking, interruption budget); a change files an approval card.
          { key: 'lucid-settings', name: 'LUCID Pro switches (a change files for a person to approve)', tools: ['lucid_settings'] },
          // v66 QINTEL-P1: the person's own lens library writes (add a lens, change one they may change).
          { key: 'lenses', name: 'Lens library (add or change a lens)', tools: ['lens_library_add', 'lens_library_edit'] },
          // v67 QINTEL-R3: the intelligence-model writes (watch a target, record a state, hypotheses, evidence, predictions).
          // v70 QINTEL R5: generate one QuoxReports report (proposals summary, signal digest, plan progress) from reads.
          { key: 'reports', name: 'Reports (generate a proposals summary, signal digest or plan progress report)', tools: ['reports_generate'] },
          { key: 'intel', name: 'Intelligence model (watch, observe, hypothesise, predict)', tools: ['intel_target_add', 'intel_observe', 'intel_hypothesis_add', 'intel_evidence_add', 'intel_predict', 'intel_hypothesis_reassess', 'intel_prediction_resolve', 'intel_withdraw'] },
          // v69 QINTEL piece 4: a decision request files an approval card; a person decides the proposal.
          { key: 'proposal-decisions', name: 'Proposal decisions (file a card for a person to decide)', tools: ['proposals_request_decision'] },
          { key: 'tasks', name: 'Actions, memory & watches', tools: ['action_list', 'action_add', 'action_move', 'action_update', 'action_delete', 'memory_update', 'memory_forget', 'brain_update', 'brain_restore', 'brain_delete', 'standing_watch_register'] },
          // v6 CONTACTSQ: find a person, then call/message them without ever holding the number.
          // v10 CONTACTSQ P5: propose a fact for human review (ungated) and read confirmed context (approval-gated lease).
          { key: 'contacts', name: 'Contacts & calling', tools: ['contacts_search', 'contacts_brief', 'contacts_count', 'contacts_resolve', 'contacts_best_channel', 'contacts_record_objection', 'contacts_timeline', 'contacts_log_touchpoint', 'contacts_propose_fact', 'contacts_context', 'contacts_dial', 'contacts_send', 'contacts_dial_batch', 'contacts_send_batch'] },
          // v11: who may be reached and on which line, then raising or closing a call
          // (each call is still gated; opt-in is a proposal for human review).
          // v30 MAIN-RED: loop_halt (QLOOP, always an approval card) was granted to quox with no hat.
          { key: 'loops', name: 'Halt a running loop', tools: ['loop_halt'] },
          { key: 'calls', name: 'Reachability & calls', tools: ['contacts_find', 'contactability_check', 'call_provider_readiness', 'contactability_propose_optin', 'call_raise_intent', 'call_summarize_and_end'] },
        ],
        connector_families: [],
        // v57 VAULT-OAUTH P4: "connect my Gmail" on the Assistant hat, offered by the connect-my-account pin (read class).
        on_demand_reads: ['connect_link', 'connect_status'],
      },
      // AQ-9H LADON P1a v39: the five commitments tools join the Commitments bundle. Budget 73 -> 78.
      budgets: { initial_tool_target: 12, max_manifest: 93 }, // 79: + calendar_event_propose (SEER calendar/event-propose, 2026-11-16); 80: + lucid_insight_feedback_request (LI-4, 2026-11-17); 81: + lucid_settings (LI-4, 2026-11-20); 83: + lens_library_add, lens_library_edit (QINTEL-P1, 2026-11-21); 90: + the seven intel writes (QINTEL-R3, 2026-11-23); 91: + intel_withdraw (QINTEL undo, 2026-11-24); 92: + proposals_request_decision (QINTEL piece 4, 2026-11-27); 93: + reports_generate (QINTEL R5, 2026-11-28)
      selection: { mode: 'manual' },
      transitions: { allowed: 'any', confirm: 'none', privileged: false },
    }),
  },
  nsoc: {
    name: 'NSOC',
    template_version: TEMPLATE_VERSION,
    definition: base({
      purpose: 'Network and security operations: investigation first, active operations gated.',
      agents: { orchestrator: 'quox', specialists: ['sentinel', 'argus', 'beacon', 'cipher'] },
      tools: {
        explicit: ['hat_catalogue', 'hat_load_bundle', 'hat_propose_switch', 'delegate_to_agent', 'memory_search', 'fleet_status', 'network_check'],
        bundles: [
          // v4: from quox's live grant; wazuh/network depth belongs to the
          // specialists (sentinel/argus/beacon/cipher) via delegation.
          { key: 'discovery', name: 'Discovery & telemetry', tools: ['metrics_query', 'grafana_dashboards', 'tls_cert_info', 'core_health'] },
          { key: 'diagnostic', name: 'Diagnostics & evidence', tools: ['security_audit', 'query_envelopes', 'get_envelope_chain', 'list_evidence', 'security_verify_engagement'] },
          // v11 QUOXON-REACH: the governance/evidence reads, then policy and compliance
          // authoring (propose-only or server-staged) and the QuoxLens judgments.
          { key: 'evidence', name: 'Governance & evidence (read)', tools: READS.evidence },
          { key: 'governance', name: 'Policy, compliance & risk decisions (approval-gated)', tools: ['governance_propose_policy', 'governance_change_policy', 'compliance_create', 'compliance_update', 'quoxlens_apply', 'quoxlens_panel', 'quoxlens_accept_risk'] },
          { key: 'active-ops', name: 'Active operations (approval-gated)', tools: ['ssh_exec', 'remote_ssh', 'alerts_manage', 'system_admin', 'db_query', 'quox_cli_write'] },
        ],
        connector_families: [],
      },
      budgets: { initial_tool_target: 12, max_manifest: 48 },
      selection: { mode: 'manual' },
      // Switching INTO NSOC is a privilege escalation: user confirm minimum,
      // org policy may raise to approver (study §6).
      transitions: { allowed: 'any', confirm: 'user', privileged: true },
    }),
  },
  devops: {
    name: 'DevOps',
    template_version: TEMPLATE_VERSION,
    definition: base({
      purpose: 'Infrastructure diagnosis and controlled change through the infrastructure specialists.',
      agents: { orchestrator: 'quox', specialists: ['nova', 'atlas', 'forge', 'bob'] },
      tools: {
        explicit: ['hat_catalogue', 'hat_load_bundle', 'hat_propose_switch', 'delegate_to_agent', 'memory_search', 'fleet_status', 'docker_status', 'metrics_query'],
        bundles: [
          // v4: from quox's live grant; deep host/container forensics stay
          // with nova/atlas/forge/bob via delegation.
          // v11: quoxagent_status/logs exist now (the v5 note below predates them).
          { key: 'diagnose', name: 'Diagnosis', tools: ['proxmox_cluster_status', 'grafana_dashboards', 'core_health', 'doneengine_readiness', 'quoxagent_status', 'quoxagent_logs'] },
          // quox#657 audit: quoxagent_status/logs/execute/install and
          // proxmox_vm_start/stop are dead names (no registered tool
          // resolves to them). The real surfaces are the single internal
          // executor tool 'quoxagent' (dotted actions quoxagent.status/
          // .execute/.logs/.install dispatch under this one name) and the
          // single 'proxmox_vm_action' (no per-action start/stop tools
          // exist). quoxagent appears once here, not duplicated into
          // diagnose, since it is the only path for both read and write.
          // v11 QUOXON-REACH: 'quoxagent' was a dead name (no tool defines it); the real
          // tools are quoxagent_execute/install. Per-VM start/stop, passwordless-sudo
          // setup and SQL against a vault database are host effects: this bundle only.
          { key: 'change', name: 'Controlled change (approval-gated)', tools: ['ssh_exec', 'remote_ssh', 'docker_extended', 'proxmox_vms', 'proxmox_vm_action', 'proxmox_vm_start', 'proxmox_vm_stop', 'quoxagent_execute', 'quoxagent_install', 'system_sudo_setup', 'db_query', 'execute_workflow', 'quox_cli_write'] },
          // v11: the delivery pipeline. Reads first, then workflow/objective/plan changes
          // and slot messages (each still passes the approval gate where one applies).
          { key: 'work', name: 'Workflows, plans, skills & slots (read)', tools: READS.work },
          { key: 'delivery', name: 'Workflows, objectives, plans & slots (change)', tools: ['orchestrate_objective', 'save_as_workflow', 'create_workflow', 'update_workflow', 'delete_workflow', 'activate_workflow', 'deactivate_workflow', 'import_n8n_workflow', 'deploy_template', 'quoxplan_add_note', 'quoxplan_set_status', 'quoxplan_tick_phase', 'quoxplan_request_complete', 'plan_artifact_create', 'skill_manage', 'slot_say', 'slot_assign', 'slot_create', 'slot_checkout'] },
        ],
        connector_families: [],
      },
      // v35 (QUOXON ev_mw2xvgfj_b1bcf2): 64 -> 65 for update_workflow, the in-place repair beside create_workflow.
      budgets: { initial_tool_target: 12, max_manifest: 65 },
      selection: { mode: 'manual' },
      // v5 (quox#657 audit): switching INTO DevOps is a privilege escalation —
      // its change bundle carries ssh_exec/remote_ssh/proxmox/quoxagent/
      // execute_workflow, strictly more dangerous than NSOC's active-ops set,
      // which is correctly privileged. Non-privileged made it auto-matchable to
      // the general orchestrator with only the bundle-load step as a gate.
      transitions: { allowed: 'any', confirm: 'user', privileged: true },
    }),
  },
  marketing: {
    name: 'Marketing',
    template_version: TEMPLATE_VERSION,
    definition: base({
      purpose: 'Research, content preparation and governed channel publishing; drafting and publishing stay distinct.',
      // v5 (quox#657): xtwitter (HERALD) owns x_post/x_thread in the publish
      // bundle; without it here, automatic selection never routes HERALD to the
      // only publishing-capable hat and it falls through to the publish-less
      // default. facebook/instagram/tiktok are the same class: their publish
      // tools (facebook_pages_publish_page_post, instagram_publish_media,
      // tiktok_publish_video) are connector-bridge tools gated by
      // CONNECTOR_FAMILIES (agentTools.js), not native tools, so they join via
      // connector_families below (facebook_pages/instagram/tiktok, matching
      // the connector ids in connectors/registry.js), same pattern as
      // linkedin/youtube.
      agents: { orchestrator: 'quox', specialists: ['linkedin', 'youtube', 'xtwitter', 'facebook', 'instagram', 'tiktok'] },
      tools: {
        explicit: ['hat_catalogue', 'hat_load_bundle', 'hat_propose_switch', 'delegate_to_agent', 'memory_search', 'memory_save'],
        bundles: [
          // v4: from quox's live grant; channel depth via linkedin/youtube
          // specialists + connector families below.
          { key: 'draft', name: 'Drafting & research', tools: ['quoxbrain_search', 'gemini_image_generate', 'screencap_capture', 'quoxchat_search_knowledge', 'recall'] },
          // v11 QUOXON-REACH: page captures, chat widgets and SEO (read); a widget test
          // message is a probe of the org's own widget, not a publish.
          { key: 'ops', name: 'Captures, chat widgets & SEO (read)', tools: READS.ops.filter((t) => !t.startsWith('quoxagent_') && !['quoxchat_search_knowledge'].includes(t)) },
          { key: 'publish', name: 'Governed publishing (approval-gated)', tools: ['x_post', 'x_thread', 'x_budget_status', 'send_notification', 'x_delete', 'x_like', 'x_repost', 'screencap_upload'] },
        ],
        connector_families: ['linkedin', 'youtube', 'facebook_pages', 'instagram', 'tiktok'],
      },
      budgets: { initial_tool_target: 12, max_manifest: 32 },
      selection: { mode: 'manual' },
      transitions: { allowed: 'any', confirm: 'none', privileged: false },
    }),
  },
}
