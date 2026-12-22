/**
 * Uptime Kuma agent tools (NQ-KUMA P2): VIGIL (agent id `beacon`) manages the org's
 * Uptime Kuma monitor list. All logic lives in lib/uptimeKuma/kumaMonitors.js, shared with
 * the HTTP routes (routes/kuma.js).
 *
 * Reads run directly. The five writes go through withApprovalGate (via kumaWrite) and are in
 * AGENT_ALWAYS_PROPOSE_TOOLS (approvalGate.js), so a call files a human-approvable proposal and
 * only executes on the approved resume (toolResume.js re-invokes these tools by name, which is why
 * they must be registered in TOOL_DEFS). Same shape as lib/discordProTools.js.
 */

'use strict';

const { kumaRead, kumaWrite } = require('./uptimeKuma/kumaMonitors');
const { getOrgKumaStatus, setLegacyProvider } = require('./uptimeKuma/kumaLiveStatus');
const kumaAlerts = require('./uptimeKuma/kumaAlerts');
const kumaDiagnose = require('./uptimeKuma/kumaDiagnose');
const kumaSlaReports = require('./uptimeKuma/kumaSlaReports');
const kumaSlaMath = require('./uptimeKuma/kumaSla');

// NQ-KUMA P3: the status snapshot reuses server.js's cached fetchKumaStatus path. server.js
// injects the provider (same pattern as kumaMonitors.setAuditFn) because that code lives there.
let _statusProvider = null;
function setStatusProvider(fn) { _statusProvider = typeof fn === 'function' ? fn : null; setLegacyProvider(_statusProvider); }

async function statusRead(onlyDown, ctx) {
  // NQ-KUMA-3: the org's vault Kuma is the live source; the instance status page is only the
  // fallback for an org with no credential (labelled source:'status_page'). Never merged.
  if (!_statusProvider && !(ctx && ctx.orgId)) return { success: false, error: 'not_configured', message: 'Uptime Kuma status is not available on this collector' };
  try {
    const r = await getOrgKumaStatus(ctx || {}, {
      onlyDown,
      deps: { legacyProvider: _statusProvider ? (c) => _statusProvider(c) : null, ...((ctx && ctx._kumaDeps) || {}) },
    });
    if (!r || r.success === false) {
      return { success: false, error: (r && r.error_code) || 'status_unavailable', message: (r && r.error) || 'Could not read the Uptime Kuma status' };
    }
    return r;
  } catch (err) {
    return { success: false, error: 'status_unavailable', message: String((err && err.message) || err).slice(0, 200) };
  }
}

const APPROVAL_FIELDS = {
  _approvalId: { type: 'string', description: 'Approval ID for re-invocation after approval' },
};

const MONITOR_FIELDS = {
  name: { type: 'string', description: 'Monitor display name' },
  type: { type: 'string', enum: ['http', 'keyword', 'port', 'ping', 'dns'], description: 'Monitor type' },
  url: { type: 'string', description: 'http/keyword: the URL to check (http or https)' },
  keyword: { type: 'string', description: 'keyword: text that must appear in the response' },
  invertKeyword: { type: 'boolean', description: 'keyword: alert when the keyword IS present' },
  method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'], description: 'http/keyword: HTTP method' },
  hostname: { type: 'string', description: 'port/ping/dns: host name or IP' },
  port: { type: 'integer', description: 'port/dns: TCP/UDP port' },
  interval: { type: 'integer', description: 'Check interval in seconds (20..86400)' },
  retryInterval: { type: 'integer', description: 'Retry interval in seconds (20..86400)' },
  maxretries: { type: 'integer', description: 'Retries before the monitor is marked down' },
  accepted_statuscodes: { type: 'array', items: { type: 'string' }, description: 'http/keyword: accepted status codes, e.g. ["200-299"]' },
  dns_resolve_server: { type: 'string', description: 'dns: resolver to ask' },
  dns_resolve_type: { type: 'string', description: 'dns: record type (A, AAAA, CNAME, MX, NS, PTR, SOA, SRV, TXT, CAA)' },
  description: { type: 'string', description: 'Free-text description' },
};

const GATED_NOTE = 'MUTATING. ALWAYS requires human approval before it executes: calling this tool files a proposal, it never applies the change directly. Tell the user it is awaiting approval and never imply the change is live until it has been executed.';

function gatedWrite(op, name, description, properties, required) {
  return {
    name,
    // QUOXTRUST C2/WP2: reaches outside the box, durable intent gated at the choke.
    externalEffect: true,
    // The approval gate runs INSIDE execute: the dispatch stamp lands at the real effect boundary.
    gatedInExecute: true,
    description: `${description} ${GATED_NOTE}`,
    input_schema: { type: 'object', properties: { ...properties, ...APPROVAL_FIELDS }, required },
    execute: async (input, ctx = {}) => kumaWrite(op, input || {}, ctx),
  };
}

const KUMA_TOOLS = {
  kuma_status: {
    name: 'kuma_status',
    description: "Current LIVE state of every monitor on the organisation's own Uptime Kuma (the vault credential; falls back to the public status page only when the org has none, labelled by `source`): up/down/pending/maintenance, last ping and 24h uptime, plus scannedAt and a stale flag (true when the snapshot is older than 10 minutes; report stale data as stale). Read-only.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx = {}) => statusRead(false, ctx),
  },
  kuma_down: {
    name: 'kuma_down',
    description: 'Only the monitors that are NOT up (down, pending or maintenance) on the Uptime Kuma status page, with scannedAt and a stale flag. allUp is true when nothing is down. Read-only.',
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx = {}) => statusRead(true, ctx),
  },
  kuma_incidents: {
    name: 'kuma_incidents',
    description: "Uptime Kuma alerts that became incidents for this organisation: monitor, target, when it went down, when it recovered, how long it lasted, last message. open=true returns only outages still going. Read-only.",
    input_schema: { type: 'object', properties: { open: { type: 'boolean', description: 'Only incidents still open' }, limit: { type: 'integer', description: 'Max rows (default 50, max 200)' } }, required: [] },
    execute: async (input, ctx = {}) => {
      if (!ctx.orgId) return { success: false, error: 'org_required', message: 'an organisation is required' };
      try {
        await kumaAlerts.reconcileOrphanIncidents(ctx.orgId);
        const incidents = kumaAlerts.listIncidents(ctx.orgId, { open: !!(input && input.open), limit: input && input.limit });
        return { success: true, count: incidents.length, incidents };
      } catch (err) {
        return { success: false, error: 'store_unavailable', message: String((err && err.message) || err).slice(0, 200) };
      }
    },
  },
  kuma_diagnose: {
    name: 'kuma_diagnose',
    description: "Find out WHY an Uptime Kuma monitor is down. Give an incident_id (from kuma_incidents) or a monitor_id. Runs outside-in checks (DNS, TCP, HTTP status and latency, TLS certificate expiry, keyword) and, only when the target is a managed fleet host, a fixed set of read-only host checks (uptime, disk, failed units, containers, recent errors) through the governed exec boundary. Returns a verdict (e.g. dns_fail, tcp_refused, http_5xx, tls_expired, timeout, keyword_missing, host_disk_full, unit_failed:<name>, container_exited:<name>), a one-line summary and the checks run. If the host checks would need approval they are skipped and the result says so. Read-only.",
    input_schema: { type: 'object', properties: { incident_id: { type: 'string', description: 'Kuma incident id (KINC_...)' }, monitor_id: { type: 'string', description: 'Kuma monitor id; diagnoses its newest open incident (else newest)' } }, required: [] },
    execute: async (input, ctx = {}) => {
      if (!ctx.orgId) return { success: false, error: 'org_required', message: 'an organisation is required' };
      try {
        const d = await kumaDiagnose.diagnoseByRef(ctx.orgId, { incidentId: input && input.incident_id, monitorId: input && input.monitor_id }, { trigger: 'agent' });
        return { success: true, ...d };
      } catch (err) {
        const code = (err && err.code) || 'diagnose_failed';
        return { success: false, error: code, message: String((err && err.message) || err).slice(0, 200) };
      }
    },
  },
  kuma_sla_report: {
    name: 'kuma_sla_report',
    description: "Generate a SIGNED, verifiable uptime (SLA) report from Uptime Kuma heartbeat history for a calendar month or a date range: per monitor uptime %, outages, total downtime, longest outage, MTTR, maintenance and coverage gaps, plus an organisation rollup. The report is hashed (sha256), signed with the WARD Ed25519 key, stored and witnessed; anyone can verify it. A monitor with no heartbeats is reported as no_data, never 100%. Give period as YYYY-MM, 'last_month' or 'this_month' (or from and to ISO dates). Returns the report id and hash to quote; verify with `quox kuma sla verify <id>`. Read-only on Kuma.",
    input_schema: { type: 'object', properties: {
      period: { type: 'string', description: "YYYY-MM, 'last_month' or 'this_month'" },
      from: { type: 'string', description: 'ISO start (with to), instead of period' },
      to: { type: 'string', description: 'ISO end, exclusive' },
    }, required: [] },
    execute: async (input, ctx = {}) => {
      if (!ctx.orgId) return { success: false, error: 'org_required', message: 'an organisation is required' };
      const i = input || {};
      const spec = {};
      if (i.from || i.to) { spec.from = i.from; spec.to = i.to; } else {
        const p = String(i.period || 'last_month');
        const d = new Date();
        if (p === 'this_month' || p === 'last_month') {
          const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (p === 'last_month' ? 1 : 0), 1);
          spec.month = new Date(base).toISOString().slice(0, 7);
        } else spec.month = p;
      }
      const out = await kumaSlaReports.generateReport(ctx.orgId, spec, { ...ctx, agentId: ctx.agentId || 'beacon' });
      if (!out.success) return { success: false, error: out.error_code, message: out.error };
      const r = out.report;
      return {
        success: true,
        report_id: out.report_id, report_sha256: out.report_sha256, trust_anchored: out.trust_anchored,
        period: r.period, rollup: r.rollup,
        monitors: r.monitors.map((m) => ({
          monitor_id: m.monitor_id, name: m.name, status: m.status, uptime_pct: m.uptime_pct,
          outages: m.outages.count, downtime: kumaSlaMath.fmtDuration(m.outages.total_downtime_seconds),
          longest: kumaSlaMath.fmtDuration(m.outages.longest_seconds), mttr: kumaSlaMath.fmtDuration(m.outages.mttr_seconds),
          maintenance_beats: m.beats.maintenance, coverage_gaps: m.coverage.gaps.length,
        })),
        verify: `quox kuma sla verify ${out.report_id}`,
      };
    },
  },
  kuma_sla_verify: {
    name: 'kuma_sla_verify',
    description: "Check a stored SLA report's integrity and signature: recomputes the sha256 over the report, checks the signature is bound to that hash and verifies the Ed25519 signature against the pinned WARD key. Give the report_id (KSLA_..., from kuma_sla_report or `quox kuma sla list`). Returns valid, hash_ok, binding_ok, signature_ok, key_source and trust_anchored (false means the report was signed with an ephemeral key: integrity only). Only this organisation's reports can be checked. Read-only.",
    input_schema: { type: 'object', properties: { report_id: { type: 'string', description: 'Report id (KSLA_...)' } }, required: ['report_id'] },
    execute: async (input, ctx = {}) => {
      if (!ctx.orgId) return { success: false, error: 'org_required', message: 'an organisation is required' };
      const id = input && input.report_id ? String(input.report_id) : '';
      if (!id) return { success: false, error: 'report_id_required', message: 'give the report_id (KSLA_...)' };
      let v;
      try { v = kumaSlaReports.verifyStored(ctx.orgId, id); } catch (err) {
        return { success: false, error: 'verify_failed', message: String((err && err.message) || err).slice(0, 200) };
      }
      if (!v) return { success: false, error: 'not_found', message: `no SLA report ${id} in this organisation` };
      return { success: true, ...v };
    },
  },
  // chatgen16-kuma-sla-reports (QXN_1794668034413_mw3las): VIGIL owns the SLA reports but could not list them, so a
  // "how many reports have we saved" hand-off came back empty. Same store as `quox kuma sla list`, org scoped.
  kuma_sla_list: {
    name: 'kuma_sla_list',
    description: "List this organisation's stored, signed uptime (SLA) reports, newest first: report_id, period, from, to, days covered and created_at, plus count (every report saved, even beyond this page), returned (this page) and truncated, and the shortest and longest report across all of them. The same store as `quox kuma sla list`. Use it for 'how many SLA reports do we have' or 'which dates does a report cover'; verify one with kuma_sla_verify. Read-only.",
    input_schema: { type: 'object', properties: { limit: { type: 'integer', description: 'How many to return (default 20, max 100)' } }, required: [] },
    execute: async (input, ctx = {}) => {
      if (!ctx.orgId) return { success: false, error: 'org_required', message: 'an organisation is required' };
      let rows; let stats;
      try {
        rows = kumaSlaReports.listReports(ctx.orgId, { limit: input && input.limit });
        stats = kumaSlaReports.reportStats(ctx.orgId);
      } catch (err) {
        return { success: false, error: 'list_failed', message: String((err && err.message) || err).slice(0, 200) };
      }
      const list = rows.map((r) => {
        const ms = Date.parse(r.to) - Date.parse(r.from);
        return { ...r, days: Number.isFinite(ms) ? Math.round((ms / 86400000) * 10) / 10 : null };
      });
      // count is every report this org has saved; returned is this page. shortest/longest span ALL of them.
      return {
        success: true, count: stats.total, returned: list.length, truncated: stats.total > list.length,
        reports: list, shortest: stats.shortest, longest: stats.longest,
      };
    },
  },
  kuma_list_monitors: {
    name: 'kuma_list_monitors',
    description: "List every monitor in the organisation's Uptime Kuma: id, name, type, url, hostname, port, interval, active, tags. Read-only. Needs the org's Uptime Kuma vault credential with an admin username and password.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (_input, ctx = {}) => kumaRead('list', {}, ctx),
  },
  kuma_get_monitor: {
    name: 'kuma_get_monitor',
    description: 'Get one Uptime Kuma monitor by numeric id. Read-only.',
    input_schema: { type: 'object', properties: { id: { type: 'integer', description: 'Monitor id' } }, required: ['id'] },
    execute: async (input, ctx = {}) => kumaRead('get', { id: input && input.id }, ctx),
  },
  kuma_monitor_add: gatedWrite('add', 'kuma_monitor_add',
    'Add a monitor to Uptime Kuma. http needs url; keyword needs url and keyword; port needs hostname and port; ping needs hostname; dns needs hostname.',
    { monitor: { type: 'object', description: 'The new monitor. Allowed fields only.', properties: MONITOR_FIELDS, required: ['name', 'type'] } },
    ['monitor']),
  kuma_monitor_edit: gatedWrite('edit', 'kuma_monitor_edit',
    'Edit fields of an existing Uptime Kuma monitor. Only the fields you pass change.',
    { id: { type: 'integer', description: 'Monitor id' }, changes: { type: 'object', description: 'Fields to change. Allowed fields only.', properties: MONITOR_FIELDS } },
    ['id', 'changes']),
  kuma_monitor_pause: gatedWrite('pause', 'kuma_monitor_pause',
    'Pause an Uptime Kuma monitor (stops checks and alerts for it).',
    { id: { type: 'integer', description: 'Monitor id' } }, ['id']),
  kuma_monitor_resume: gatedWrite('resume', 'kuma_monitor_resume',
    'Resume a paused Uptime Kuma monitor.',
    { id: { type: 'integer', description: 'Monitor id' } }, ['id']),
  kuma_monitor_wire_alerts: gatedWrite('wire-alerts', 'kuma_monitor_wire_alerts',
    'Attach the default Quox alert (the Uptime Kuma default notification) to an existing monitor, so its outages reach Quox incident capture. A monitor with no alert is invisible to Quox.',
    { id: { type: 'integer', description: 'Monitor id' } }, ['id']),
  kuma_monitor_delete: gatedWrite('delete', 'kuma_monitor_delete',
    'Permanently delete an Uptime Kuma monitor and its history.',
    { id: { type: 'integer', description: 'Monitor id' } }, ['id']),
};

// NQ-KUMA P6: coverage audit. kuma_coverage is a read; kuma_coverage_propose files one kuma_monitor_add
// approval per chosen item (it never adds directly, the gate holds each one for a human).
const kumaCoverage = require('./uptimeKuma/kumaCoverage');
const coverageFail = (err) => ({ success: false, error: 'coverage_failed', message: String((err && err.message) || err).slice(0, 200) });
KUMA_TOOLS.kuma_coverage = {
  name: 'kuma_coverage',
  description: "Coverage audit: which of the organisation's fleet hosts, verified domains and Quox install URL are watched by an Uptime Kuma monitor, which are not, and which monitors match nothing in the inventory (orphans, informational). Headline reads like '9 of 14 watched'; a failed inventory source is reported as partial, never as zero. Read-only.",
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async (_input, ctx = {}) => {
    try { return await kumaCoverage.coverageAudit(ctx); } catch (err) { return coverageFail(err); }
  },
};
KUMA_TOOLS.kuma_coverage_propose = {
  name: 'kuma_coverage_propose',
  externalEffect: true,
  description: `Propose Uptime Kuma monitors for unwatched items found by kuma_coverage. items is the list of item names to cover (omit for all unwatched; at most ${kumaCoverage.MAX_PROPOSALS} per call). Each one files a kuma_monitor_add proposal that a human must approve; nothing is added directly. Set dry_run=true to only list what would be proposed. Tell the user the proposals are awaiting approval.`,
  input_schema: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' }, description: 'Names of unwatched items to propose monitors for' }, dry_run: { type: 'boolean', description: 'Only list, file nothing (default false for this tool when items are named)' } }, required: [] },
  execute: async (input, ctx = {}) => {
    const names = input && Array.isArray(input.items) ? input.items : [];
    const dryRun = input && input.dry_run === true ? true : !names.length;
    try { return await kumaCoverage.proposeMissing(ctx, { names, dryRun }); } catch (err) { return coverageFail(err); }
  },
};

// NQ-KUMA P8: maintenance windows (planned work does not page people) and customer-safe status-page comms.
// kuma_maintenance_list and kuma_status_incident_draft are reads. The four writes go through the approval gate
// (kumaGated.runGated -> withApprovalGate) and are in AGENT_ALWAYS_PROPOSE_TOOLS; they are in TOOL_DEFS so the
// approved resume can re-invoke them by name.
const kumaMaintenance = require('./uptimeKuma/kumaMaintenance');
const kumaStatusIncident = require('./uptimeKuma/kumaStatusIncident');

function gatedTool(run, op, name, description, properties, required) {
  return {
    name,
    externalEffect: true,
    gatedInExecute: true,
    description: `${description} ${GATED_NOTE}`,
    input_schema: { type: 'object', properties: { ...properties, ...APPROVAL_FIELDS }, required },
    execute: async (input, ctx = {}) => run(op, input || {}, ctx),
  };
}

KUMA_TOOLS.kuma_maintenance_list = {
  name: 'kuma_maintenance_list',
  description: "List the Uptime Kuma maintenance windows: id, title, state, start and end. Read `state` (scheduled, running, ended, paused), NOT `active`: Kuma keeps active true on a window that has already ended. start and end are ISO UTC strings (the zone Kuma used is in `timezone`; if `times` is kuma_server_local the zone was unknown and start_local/end_local are Kuma's own server-local times). Read-only.",
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async (_input, ctx = {}) => kumaMaintenance.maintenanceList(ctx),
};
KUMA_TOOLS.kuma_maintenance_open = gatedTool(kumaMaintenance.maintenanceWrite, 'open', 'kuma_maintenance_open',
  `Open a one-off Uptime Kuma maintenance window so planned work (a deploy, a reboot) does not page anyone. Give a title, how long (minutes, 1..${1440}) or an explicit end, and the monitors: 'all', a list of monitor ids, or a tag name. Monitors inside a window do not alert.`,
  {
    title: { type: 'string', description: 'Window title, e.g. "Deploy 14:30"' },
    description: { type: 'string', description: 'Optional note' },
    minutes: { type: 'integer', description: 'Length in minutes from now (or from start)' },
    start: { type: 'string', description: 'Optional ISO start (default now)' },
    end: { type: 'string', description: 'Optional ISO end, instead of minutes' },
    monitors: { description: "'all', or an array of monitor ids, or an object {tag: '<name>'}", oneOf: [{ type: 'string', enum: ['all'] }, { type: 'array', items: { type: 'integer' } }, { type: 'object', properties: { tag: { type: 'string' } } }] },
  }, ['title', 'monitors']);
KUMA_TOOLS.kuma_maintenance_end = gatedTool(kumaMaintenance.maintenanceWrite, 'end', 'kuma_maintenance_end',
  'End an Uptime Kuma maintenance window early (alerting resumes for its monitors).',
  { id: { type: 'integer', description: 'Maintenance window id from kuma_maintenance_list' } }, ['id']);
KUMA_TOOLS.kuma_status_incident_draft = {
  name: 'kuma_status_incident_draft',
  description: "Draft the public status-page notice for a Kuma incident (an id from kuma_incidents), in plain customer words: {title, content, style}. Hostnames, IPs, URLs, unit and container names and secrets are never in it. Show the draft to the user before proposing it with kuma_status_incident_publish. Read-only.",
  input_schema: { type: 'object', properties: { incident_id: { type: 'string', description: 'Kuma incident id (KINC_...)' } }, required: ['incident_id'] },
  execute: async (input, ctx = {}) => kumaStatusIncident.statusIncidentDraft(input && input.incident_id, ctx),
};
KUMA_TOOLS.kuma_status_incident_publish = gatedTool(kumaStatusIncident.statusIncidentWrite, 'publish', 'kuma_status_incident_publish',
  'Post the customer-safe notice for a Kuma incident to a PUBLIC Uptime Kuma status page. The text is the kuma_status_incident_draft text, fixed at proposal time; customers read exactly what the approver saw. HIGH risk.',
  { incident_id: { type: 'string', description: 'Kuma incident id (KINC_...)' }, slug: { type: 'string', description: 'Status page slug' } }, ['incident_id', 'slug']);
KUMA_TOOLS.kuma_status_incident_resolve = gatedTool(kumaStatusIncident.statusIncidentWrite, 'resolve', 'kuma_status_incident_resolve',
  'Take the pinned incident notice down from a PUBLIC Uptime Kuma status page (unpin). HIGH risk.',
  { slug: { type: 'string', description: 'Status page slug' } }, ['slug']);

// NQ-KUMA-4 (quox#2217): register an existing Quox alert hook in Uptime Kuma as a default webhook notification. In
// AGENT_ALWAYS_PROPOSE_TOOLS; registered here so the approved resume can re-invoke it by name. The hook secret is
// rotated into Kuma inside the approved effect and never appears in the input, the card or the result.
const kumaHookConnect = require('./uptimeKuma/kumaHookConnect');
KUMA_TOOLS.kuma_hook_connect = gatedTool(kumaHookConnect.hookConnectWrite, 'connect', 'kuma_hook_connect',
  "Register one of this org's Quox Kuma alert hooks inside Uptime Kuma as a webhook notification (default on for new monitors, existing monitors untouched; attach those with kuma_monitor_wire_alerts). If Kuma already posts to the hook, nothing changes. Otherwise the hook secret is rotated straight into Kuma and the secret shown at hook create stops working. The secret is never shown.",
  {
    hook_id: { type: 'string', description: 'Kuma alert hook id (kh_...) from kuma hooks list' },
    collector_url: { type: 'string', description: 'Optional: base URL Uptime Kuma reaches Quox on, for example https://quox.example:9848 (no path). Defaults to the collector configured URL.' },
    allow_http: { type: 'boolean', description: 'Allow plain http to a private LAN IP address (the secret then travels unencrypted on the LAN).' },
  }, ['hook_id']);

// NQ-KUMA-11: the board snapshot, the same picture `quox kuma board` prints (one shared renderer,
// lib/uptimeKuma/kumaBoardRender.js). Plain text, no ANSI: chat shows it in a code block. The
// per-beat arrays stay out of the model's context; it gets the picture plus a slim per-monitor list.
const kumaBoard = require('./uptimeKuma/kumaBoard');
const { renderBoard } = require('./uptimeKuma/kumaBoardRender');

const BOARD_COLUMNS = 72;

async function boardRead(input, ctx) {
  if (!ctx || !ctx.orgId) return { success: false, error: 'org_required', message: 'an organisation is required' };
  try {
    const r = await kumaBoard.getOrgKumaBoard(ctx, {
      limit: input && input.beats,
      deps: { legacyProvider: _statusProvider ? (c) => _statusProvider(c) : null, ...(ctx._kumaDeps || {}) },
    });
    if (!r || r.success === false) {
      return { success: false, error: (r && r.error_code) || 'status_unavailable', message: (r && r.error) || 'Could not read Uptime Kuma' };
    }
    const label = r.source === 'vault' ? 'vault' : `status_page${r.slug ? ` ${r.slug}` : ''}`;
    const board = renderBoard({ ...r, label }, { color: false, columns: BOARD_COLUMNS, beats: r.limit });
    return {
      success: true,
      source: r.source, kumaVersion: r.kumaVersion || null, scannedAt: r.scannedAt, stale: r.stale === true,
      beatsAvailable: r.beatsAvailable !== false, summary: r.summary, total: r.total,
      board,
      // NQ-KUMA-11: the chat turn shows this verbatim, fenced, at the top of the reply (lib/delegatePassthrough.js).
      display_block: board,
      monitors: (r.monitors || []).map(({ beats, ...m }) => ({ ...m, beats_shown: Array.isArray(beats) ? beats.length : 0 })),
    };
  } catch (err) {
    return { success: false, error: 'status_unavailable', message: String((err && err.message) || err).slice(0, 200) };
  }
}

KUMA_TOOLS.kuma_board = {
  name: 'kuma_board',
  description: "The Uptime Kuma BOARD: a plain-text picture of every monitor on the organisation's own Kuma, the same one `quox kuma board` prints. Worst state first; per monitor a heartbeat bar (last ~50 beats, oldest left: █ up, x down, ~ pending, m maintenance, · no beat), a response-time sparkline, current/avg ping and 24h/30d uptime, plus a header with N/M up and a freshness line. Use this FIRST for any 'status / uptime / how are my sites / what is down' ask. When the result says display_shown, the board is already at the top of the reply: do not copy it and do not restate its numbers. Otherwise put the `board` text in a code block, unchanged. Then add only what it shows, in a few short lines (patterns: flapping, a slow ping trend, a monitor that keeps going down). `monitors` carries the same numbers without the beats. Report stale data as stale. Read-only.",
  input_schema: { type: 'object', properties: { beats: { type: 'integer', description: 'Beats per bar (1..100, default 50)' } }, required: [] },
  execute: async (input, ctx = {}) => boardRead(input || {}, ctx),
};

module.exports = { KUMA_TOOLS, setStatusProvider };
