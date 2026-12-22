'use strict';
/**
 * CLI-QUOXON Q2: pure helpers that turn the governed tool loop's internal
 * events into the conversation events of docs/QUOXON_EVENTS_v1.md
 * (tool.started / tool.finished / approval.requested).
 *
 * Everything shown to a client is scrubbed to ONE short line. Only an
 * allowlist of argument keys is ever echoed (never "everything except").
 */

const { inputIdsField } = require('./toolInputIds.js');

const SAFE_ARG_KEYS = ['host', 'action', 'container_id', 'container', 'vmid', 'node', 'target', 'name', 'agent_id'];
const TARGET_KEYS = ['host', 'container_id', 'container', 'vmid', 'node', 'target', 'name'];

const CMD_KEYS = ['command', 'cmd', 'script', 'shell', 'commandline', 'command_line'];
const CMD_MAX = 500;
const TARGET_MAX = 200;

/** Strip terminal control sequences (OSC, CSI, lone ESC, BEL, C0/C1 except \n \t, DEL). */
function stripControl(text) {
  return String(text)
    .replace(/\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]?/g, '')
    .replace(/\u001b[P^_X][^\u001b]*(?:\u001b\\)?/g, '')
    .replace(/\u001b[@-Z\\-_]?/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function redact(s) {
  return s
    // URL userinfo: scheme://user:pass@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[redacted]@')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+){1,2}/g, '[redacted]') // JWT
    // Key shapes need their separator: a bare `sk` prefix matched the tool names skills_list/skill_view (quox#814).
    .replace(/\b(?:(?:sk|pk)[-_]|(?:ghp|gho|ghs)_|xox[a-z]-)[-_A-Za-z0-9]{8,}/g, '[redacted]')
    .replace(/\bAKIA[A-Z0-9]{12,}/g, '[redacted]')
    // quoted or bare credential-ish keys, with = or : and a quoted or bare value
    .replace(/(["']?)\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|authorization|auth|cookie|session[_-]?id)[A-Za-z0-9_.-]*)\b\1\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1$2$1=[redacted]')
    // CLI flags: --password hunter2 / -p style long flags
    .replace(/(--?(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|auth)[A-Za-z0-9_-]*)\s+(?!-)\S+/gi, '$1 [redacted]')
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, '[redacted]');
}

/** Control-strip, collapse to one line, redact secret shapes. Not length-bounded. */
function cleanLine(text) {
  return redact(stripControl(text == null ? '' : text).replace(/\s+/g, ' ').trim());
}

/** Like scrubLine but never cuts silently: returns the explicit marker when cut. */
function scrubBounded(text, max) {
  const s = cleanLine(text);
  if (s.length <= max) return { text: s, truncated: false };
  return { text: `${s.slice(0, max)} [truncated]`, truncated: true };
}

/** Collapse to one line, strip control sequences, redact secret shapes, bound the length. */
function scrubLine(text, max = 120) {
  const s = cleanLine(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function pickSafeArgs(input, keys) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  for (const k of keys) {
    const v = input[k];
    if (typeof v === 'string' || typeof v === 'number') out.push([k, scrubLine(v, 40)]);
  }
  return out;
}

/** "docker_status host=docker01" (<= 80 chars, no secrets). */
// SITE-CLI coverage wave: which CLI leaf a quox_cli / quox_cli_write call resolves to (command words only), so a proof
// case can check the leaf that ran, not just that quox_cli ran.
function cliLeafField(tool, input) {
  if (tool !== 'quox_cli' && tool !== 'quox_cli_write') return {};
  let leaf = null;
  try { leaf = require('./quoxCliTools.js').cliLeafOf(input, { tool }); } catch { leaf = null; }
  return typeof leaf === 'string' && /^[a-z0-9][a-z0-9 -]{0,80}$/.test(leaf) ? { cli_leaf: leaf } : {};
}
// cli_args (WEB-TERMINAL 2026-12-20): the id-shaped argument values of that call (allowlisted shapes only), so a proof case
// can bind the leaf to the id the user asked about.
function cliArgsField(tool, input) {
  if (tool !== 'quox_cli' && tool !== 'quox_cli_write') return {};
  let args = null;
  try { args = require('./quoxCliTools.js').cliArgsOf(input); } catch { args = null; }
  return Array.isArray(args) && args.length ? { cli_args: args } : {};
}

function summarizeToolCall(tool, input) {
  const args = pickSafeArgs(input, SAFE_ARG_KEYS).map(([k, v]) => `${k}=${v}`).join(' ');
  return scrubLine(args ? `${tool} ${args}` : String(tool), 80);
}

function classifyToolStatus(result) {
  if (!result || typeof result !== 'object') return 'failed';
  const err = String(result.error || result.message || '');
  if (result.status === 'outcome_unknown' || result.status === 'effect_unknown' || /outcome_unknown|effect_unknown/i.test(err)) return 'effect_unknown';
  if (result.status === 'denied' || result.system_actor === true || result.operator_only === true) return 'denied';
  if (result.status === 'failed' || result.status === 'error') return 'failed';
  if (result.success !== false && !result.error) return 'ok';
  if (/not authori[sz]ed|denied|forbidden|not permitted|policy/i.test(err)) return 'denied';
  return 'failed';
}

/** Why a tool call failed, never blank: '' when it did not fail, else `code: clipped message`, or 'unknown_error: <raw>' with no code. */
function failureReason(result) {
  if (result && typeof result === 'object' && !approvalFromResult(result) && classifyToolStatus(result) === 'ok') return '';
  // cleanLine: control-strip and redact secret shapes, as every other line this module puts on the stream
  const clip = (v, n) => cleanLine(v).slice(0, n);
  // chatgen-ladon-commitment-done-held ev_mx0o3gaa_406f68 (2026-11-28): a HELD result had no `error`, so its whole JSON
  // was clipped below with the long `outcome` first and `"pending": true` cut off: a held call read as a failed one.
  // A pending approval leads with the marker and its id, inside the clip. Denied or expired results are not pending.
  const pending = approvalFromResult(result);
  if (pending) return clip(`pending_approval: {"pending": true, "approval_id": "${pending.approval_id}"} a human must confirm before it executes`, 190);
  if (result && typeof result === 'object' && typeof result.error === 'string' && result.error.trim()) {
    const code = clip(result.error, 80);
    const msg = clip(result.message, 100);
    return clip(msg && msg !== code ? `${code}: ${msg}` : code, 190);
  }
  let raw; try { raw = typeof result === 'string' ? result : JSON.stringify(result); } catch { raw = String(result); }
  return clip(`unknown_error: ${raw}`, 190);
}

function summarizeToolResult(result) {
  if (!result || typeof result !== 'object') return scrubLine(result, 120);
  if (result.success === false || result.error) return scrubLine(`error: ${result.error || result.message || 'failed'}`, 120);
  if (typeof result.message === 'string' && result.message) return scrubLine(result.message, 120);
  if (Array.isArray(result.logs)) {
    const n = result.logs.length;
    return `${n} log ${n === 1 ? 'line' : 'lines'}`;
  }
  if (result.operation === 'inspect' && result.details && typeof result.details === 'object') {
    const d = result.details, h = d.health;
    const hs = h && h.status ? `, health ${h.status}${h.failing_streak ? ` (failing ${h.failing_streak} times)` : ''}` : '';
    return scrubLine(`inspect: ${d.status || 'ok'}${hs}`, 120);
  }
  const parts = [];
  for (const [k, v] of Object.entries(result)) {
    if (k === 'success') continue;
    if (Array.isArray(v)) parts.push(`${k}: ${v.length}`);
    else if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}: ${v}`);
    if (parts.length >= 3) break;
  }
  return scrubLine(parts.length ? parts.join(', ') : 'ok', 120);
}

/** QUOXON-FW3: who a delegation targets, by display name, and a scrubbed gist of the task. */
function delegationFields(tool, input) {
  if (tool !== 'delegate_to_agent' || !input || typeof input !== 'object' || typeof input.agent_id !== 'string') return {};
  const id = scrubLine(input.agent_id, 40);
  let name = id;
  try {
    const a = require('./entityAssistantLoader').getAssistant(id);
    if (a && a.identity && typeof a.identity.name === 'string' && a.identity.name) name = scrubLine(a.identity.name, 40);
  } catch { /* display name is best-effort; the id is always true */ }
  const out = { agent_id: id, agent_name: name };
  if (typeof input.task === 'string' && input.task) out.task_gist = scrubLine(input.task, 100);
  return out;
}

const NESTED_TOOL_STATUSES = new Set(['ok', 'failed', 'denied', 'effect_unknown']);
// SITE-CLI/SEER 2026-10-19: the licence gate's own refusal (agentTools licenceRefusal: status 'denied',
// licenseRequired true, plugin) names its plugin on tool.finished, so the proof engine can tell a structured licence
// refusal from any other failure. Only that exact shape; never free text, never the licence-unavailable shape.
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
function licenceRequiredOf(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.licenseRequired !== true || result.status !== 'denied' || result.success !== false) return null;
  return typeof result.plugin === 'string' && PLUGIN_ID_RE.test(result.plugin) ? result.plugin : null;
}
// terminal_suggest_command proposes by design; approve_request / deny_request hand the TUI /approvals when the
// thing asked about is an objective checkpoint already waiting for the human (lib/objectivePendingGate.js).
const SUGGEST_TOOLS = new Set(['terminal_suggest_command', 'approve_request', 'deny_request']);
/** terminal_suggest_command: the proposed slash command rides on tool.finished for the TUI to ask y/N. */
function suggestCommandFields(tool, result) {
  if (!SUGGEST_TOOLS.has(tool) || !result || typeof result !== 'object' || result.success === false) return {};
  if (typeof result.suggested_command !== 'string' || !result.suggested_command) return {};
  return {
    suggest_command: result.suggested_command.slice(0, 120),
    ...(typeof result.reason === 'string' && result.reason ? { suggest_reason: scrubLine(result.reason, 160) } : {}),
    ...(result.explicit === true ? { suggest_explicit: true } : {}),
  };
}

// HITL-INBOX-BAR: a list answer is facts first. The tool's own rows ride on tool.finished as `card` so the TUI can draw a
// table above the model's prose. A whitelisted, scrubbed projection per tool (never the raw result); extend by adding a key.
const CARD_ROWS = 10;
// QUOXON-RENDER (owner 2026-11-16 "kuma could use some styling"): Uptime Kuma reads as a status table. Name, state,
// uptime, latency and type only; incidents: name, open, opened_at, duration. Never the target URL or the check message
// (it can carry hostnames). Not-up monitors first so a capped card
// still shows what is wrong.
const KUMA_STATES = new Set(['up', 'down', 'pending', 'maintenance']);
const KUMA_ORDER = { down: 0, pending: 1, maintenance: 2, unknown: 3, up: 4 };
const finiteOrNull = (v) => { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const countOf = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
function kumaStatusCard(tool) {
  return (result) => {
    const ms = Array.isArray(result.monitors) ? result.monitors : [];
    const s = result.summary && typeof result.summary === 'object' ? result.summary : {};
    const rows = ms.map((m, i) => ({ m, i, state: KUMA_STATES.has(m && m.state) ? m.state : 'unknown' }))
      .sort((a, b) => KUMA_ORDER[a.state] - KUMA_ORDER[b.state] || a.i - b.i)
      .slice(0, CARD_ROWS)
      .map(({ m, state }) => ({
        name: scrubLine((m && m.name) || '', 80), state,
        uptime24h: finiteOrNull(m && m.uptime24h), ping: finiteOrNull(m && m.ping),
        type: scrubLine((m && m.type) || '', 16) || null,
      }));
    return {
      type: 'table', tool, title: 'Uptime Kuma',
      ...(Number.isInteger(result.total) ? { total: tool === 'kuma_down' && Number.isInteger(result.count) ? result.count : result.total } : {}),
      stale: result.stale === true, source: result.source === 'status_page' ? 'status_page' : 'vault',
      summary: { up: countOf(s.up), down: countOf(s.down), pending: countOf(s.pending), maintenance: countOf(s.maintenance) },
      rows,
    };
  };
}
const RESULT_CARDS = {
  kuma_status: kumaStatusCard('kuma_status'),
  kuma_down: kumaStatusCard('kuma_down'),
  kuma_incidents: (result) => {
    const items = Array.isArray(result.incidents) ? result.incidents : [];
    return {
      type: 'table', tool: 'kuma_incidents', title: 'Uptime Kuma incidents',
      ...(Number.isInteger(result.count) ? { total: result.count } : {}),
      rows: items.slice(0, CARD_ROWS).map((it) => ({
        name: scrubLine(it.monitor_name || '', 80), open: it.open === true,
        opened_at: typeof it.opened_at === 'string' ? it.opened_at.slice(0, 32) : null,
        duration_s: Number.isFinite(it.duration_s) ? Math.max(0, Math.round(it.duration_s)) : null,
      })),
    };
  },
  inbox_pending: (result) => {
    const items = Array.isArray(result.items) ? result.items : [];
    return {
      type: 'table', tool: 'inbox_pending', title: 'Inbox',
      ...(Number.isInteger(result.total) ? { total: result.total } : {}),
      rows: items.slice(0, CARD_ROWS).map((it) => ({
        id: typeof it.id === 'string' ? it.id.slice(0, 64) : null,
        title: scrubLine(it.title || '', 100), kind: scrubLine(it.kind || '', 24), priority: scrubLine(it.priority || '', 12),
        status: scrubLine(it.status || '', 16), created_at: typeof it.created_at === 'string' ? it.created_at.slice(0, 32) : null,
      })),
    };
  },
};
function resultCardFields(tool, result) {
  const build = RESULT_CARDS[tool];
  if (!build || !result || typeof result !== 'object' || result.success === false || result.error) return {};
  try { const card = build(result); return card && card.rows && card.rows.length ? { card } : {}; } catch { return {}; }
}

// Router tools run exactly one narrow executor and say which (result.routed_tool). That executor is
// reported as a nested tool with the router's own outcome. Allowlisted per router, so no other tool's
// result can claim a nested call.
const ROUTER_TOOLS = {
  quoxchat_read: new Set(['quoxchat_list_widgets', 'quoxchat_list_conversations', 'quoxchat_get_transcript', 'quoxchat_get_availability']),
};

// The Claude CLI path runs a router through `quox tool exec`, which prints the data only, so result.routed_tool
// never arrives there. The narrow executor is a pure function of the router's input (its view), so it is named
// from the input when the result did not say. A view that maps to nothing names nothing.
const QUOXCHAT_VIEW_TOOL = { widgets: 'quoxchat_list_widgets', conversations: 'quoxchat_list_conversations', transcript: 'quoxchat_get_transcript', availability: 'quoxchat_get_availability' };
const PROXMOX_VIEW_TOOL = {
  cluster: 'proxmox_cluster_status', ha: 'proxmox_ha_status', vms: 'proxmox_vms', containers: 'proxmox_containers', templates: 'proxmox_templates_list',
  node: 'proxmox_node_resources', vm: 'proxmox_vm_resources', snapshots: 'proxmox_snapshots_list', backups: 'proxmox_backup_status',
  resolve: 'proxmox_vm_resolve', pool: 'proxmox_pool_status', rehearsal: 'proxmox_rehearsal_status', doctor_report: 'proxmox_doctor_report',
};
const viewOf = (input) => (input && typeof input === 'object' ? String(input.view || '').trim().toLowerCase() : '');
const ROUTED_BY_INPUT = {
  quoxchat_read: (input) => QUOXCHAT_VIEW_TOOL[viewOf(input)],
  proxmox_read: (input) => {
    const v = viewOf(input);
    if (v === 'storage') return input.warn_percent !== undefined ? 'proxmox_storage_usage' : 'proxmox_storage';
    return Object.prototype.hasOwnProperty.call(PROXMOX_VIEW_TOOL, v) ? PROXMOX_VIEW_TOOL[v] : undefined;
  },
};

/** The narrow tool a router ran, from the router's input, or null. Used by the specialist (delegated) paths. */
function routedToolOf(tool, input) {
  const f = ROUTED_BY_INPUT[tool];
  if (!f) return null;
  try { return f(input) || null; } catch { return null; }
}
// Every narrow tool a router can name from its input: the only routed_tool values a specialist outcome may carry.
const NARROW_ROUTED = new Set([...Object.values(QUOXCHAT_VIEW_TOOL), ...Object.values(PROXMOX_VIEW_TOOL), 'proxmox_storage', 'proxmox_storage_usage']);

function routedResultFields(tool, result, input, status) {
  const allowed = ROUTER_TOOLS[tool];
  const rt = result && typeof result === 'object' && allowed && allowed.has(result.routed_tool) ? result.routed_tool : null;
  const inferred = !rt && ROUTED_BY_INPUT[tool] ? ROUTED_BY_INPUT[tool](input) : null;
  const routed = rt || inferred;
  if (!routed) return {};
  const failed = (result && typeof result === 'object' && result.success === false) || (status !== undefined && status !== 'ok');
  return { nested_tools: [{ tool: routed, status: failed ? 'failed' : 'ok' }] };
}

function delegationResultFields(tool, result, input, status) {
  if (ROUTER_TOOLS[tool] || ROUTED_BY_INPUT[tool]) return routedResultFields(tool, result, input, status);
  if (tool !== 'delegate_to_agent' || !result || typeof result !== 'object') return {};
  const out = {};
  const t = result.tools_used;
  if (Array.isArray(t)) out.tools_used = t.length;
  else if (typeof t === 'number') out.tools_used = t;
  // #889: name the specialist's tool calls and how each ended. Without this the turn's evidence
  // showed only "delegate_to_agent ... tools_used: 4", so nobody (user, grader, proof engine)
  // could tell WHICH governed tools ran. Status is the tool runner's own classification; an
  // unrecognised value is reported as 'unknown', never upgraded to ok.
  if (Array.isArray(result.tool_outcomes) && result.tool_outcomes.length) {
    out.nested_tools = result.tool_outcomes.slice(0, 25)
      .filter((o) => o && typeof o.tool === 'string' && o.tool)
      .flatMap((o) => {
        const n = { tool: scrubLine(o.tool, 60), status: NESTED_TOOL_STATUSES.has(o.status) ? o.status : 'unknown',
          ...(o.status === 'denied' && typeof o.licence_required === 'string' && PLUGIN_ID_RE.test(o.licence_required) ? { licence_required: o.licence_required } : {}),
          // quox#1392: why a delegated call failed, so the evidence row and the board are never a bare "failed" (redacted, bounded)
          ...((o.status === 'failed' || o.status === 'denied') && typeof o.error === 'string' && o.error.trim() ? { error: scrubLine(o.error, 190) } : {}) };
        // TOOLS-ROUTING: a router the specialist ran also credits the narrow tool it routed to (same status), as the top-level path does
        // journey-ladon-closure 2026-11-21: a specialist's own ok hand-off credits the tools ITS specialist ran ok
        // (delegated_tools, server-recorded by lib/delegationToolCheck.js), so a depth-2 tool run shows in the evidence.
        if (o.tool === 'delegate_to_agent' && n.status === 'ok' && Array.isArray(o.delegated_tools)) {
          return [n, ...o.delegated_tools.filter((d) => typeof d === 'string' && d).slice(0, 20).map((d) => ({ tool: scrubLine(d, 60), status: 'ok' }))];
        }
        return ROUTED_BY_INPUT[o.tool] && NARROW_ROUTED.has(o.routed_tool) ? [n, { tool: o.routed_tool, status: n.status }] : [n];
      });
  }
  return out;
}

/** The gate's pending shape -> ids. Returns null when the call was not held. */
function approvalFromResult(result) {
  if (!result || typeof result !== 'object') return null;
  const held = result.pending === true || result._approval?.status === 'pending';
  if (!held) return null;
  const approvalId = result.approvalId || result._approval?.id || null;
  if (!approvalId) return null;
  return { approval_id: approvalId, inbox_item_id: result.inbox_item_id || null };
}

function dashboardUrlFor(origin, inboxItemId) {
  if (!origin || !inboxItemId) return null;
  return `${String(origin).replace(/\/+$/, '')}/inbox/${encodeURIComponent(inboxItemId)}`;
}

/**
 * @param {{emit:(type:string, fields:object)=>void, dashboardOrigin?:string}} p
 * @returns {(ev:object)=>void} onEvent for executeOpenAICompatibleToolLoop
 */
// QINTEL (VULCAN, FND_01M86TJWJ433KW2FJQWSJSWK3E): the gate's own input fingerprint (lazy: approvalGate loads the
// collector runtime). Hash only; null when there is no input object or the hash cannot be computed (a proof then fails closed).
function inputFingerprintOf(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  try { return require('./approvalGate.js').computeInputFingerprint(input); } catch { return null; }
}
// QINTEL 2026-11-30 (VULCAN review): the CARD's own stored fingerprint, the value the person approved and the one
// approvals result returns. A tool that binds its input before the card (proposals_request_decision pins proposal_id/
// revision/round/action_hash into a copy) files a card whose fingerprint covers the bound input, so hashing the chat's
// raw input made every correct, human-approved execution look like a mismatch. approval.requested is emitted only for a
// filed card, so no readable row (a race or a store fault), a row of another org, or no turn org gives NULL: a real-
// looking raw-input hash would be confidently wrong for a binding tool. Hash only, never the input.
function heldFingerprintOf(ev, orgId) {
  if (!ev || !ev.approval_id || !orgId) return null;
  try {
    const r = require('./approvalGate.js').getStoredInputFingerprint(String(ev.approval_id));
    if (r && r.ok && r.row && r.row.org_id === orgId && typeof r.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(r.fingerprint)) return r.fingerprint;
  } catch { /* store fault: null below */ }
  return null;
}

function createToolEventBridge({ emit, dashboardOrigin = '', trace, corr = '', onQuoxEvent = null, orgId = null }) {
  // QUOX-ANNOUNCE A2: read-only report of the Quox effect, derived from the raw event (input + result) this bridge already holds.
  // A separate sink (not `emit`): callers that do not opt in see exactly the frames they saw before.
  const reportQuoxEffect = (type, ev) => {
    if (typeof onQuoxEvent !== 'function') return;
    try { const qe = require('./quoxEvents.js').quoxEventFor(type, ev); if (qe) onQuoxEvent(qe); } catch { /* reporting only */ }
  };
  const doTrace = (t) => { if (typeof trace === 'function') { try { trace(t); } catch { /* trace is best-effort */ } } };
  return function onEvent(ev) {
    if (!ev || !ev.type) return;
    switch (ev.type) {
      case 'tool.started':
        emit('tool.started', { call_id: ev.call_id, tool: ev.tool, summary: summarizeToolCall(ev.tool, ev.input), ...(ev.cli_command ? { cli_command: ev.cli_command } : {}), ...cliLeafField(ev.tool, ev.input), ...cliArgsField(ev.tool, ev.input), ...delegationFields(ev.tool, ev.input), ...inputIdsField(ev.input) });
        break;
      case 'tool.finished':
        emit('tool.finished', {
          call_id: ev.call_id, tool: ev.tool, status: ev.status,
          result_summary: summarizeToolResult(ev.result), duration_ms: ev.duration_ms,
          envelope_id: ev.envelope_id || null,
          ...(ev.cli_command ? { cli_command: ev.cli_command } : {}),
          ...delegationResultFields(ev.tool, ev.result, ev.input, ev.status),
          ...suggestCommandFields(ev.tool, ev.result),
          ...resultCardFields(ev.tool, ev.result),
          ...(licenceRequiredOf(ev.result) ? { licence_required: licenceRequiredOf(ev.result) } : {}),
          // quox#1553: identifier-shaped input values only (lib/toolInputIds.js), so a proof can name the object acted on.
          ...inputIdsField(ev.input),
          // WARD witnessing is asynchronous: the seq is not known at response time.
          receipt: null,
        });
        reportQuoxEffect('tool.finished', ev);
        if (ev.envelope_id) {
          doTrace({ protocol: 'aee', label: 'envelope opened', ref: ev.envelope_id, detail: `ops.tool · ${ev.tool} ${ev.status} · corr ${String(corr).slice(0, 8)}` });
        }
        break;
      case 'approval.requested': {
        const input = ev.input && typeof ev.input === 'object' ? ev.input : {};
        const tk = TARGET_KEYS.find((k) => typeof input[k] === 'string' || typeof input[k] === 'number');
        let cliLine = null;
        if (ev.tool === 'quox_cli_write') { try { cliLine = require('./quoxCliTools.js').summarizeWriteCall(input); } catch { cliLine = null; } }
        const target = cliLine ? scrubBounded(cliLine, TARGET_MAX) : (tk ? scrubBounded(input[tk], TARGET_MAX) : null);
        const action = typeof input.action === 'string' ? scrubLine(input.action, 40) : null;
        const ck = CMD_KEYS.find((k) => typeof input[k] === 'string' && input[k]);
        const command = ck ? scrubBounded(input[ck], CMD_MAX) : null;
        // Describable: the card names a concrete command, target, or action, or the call has no arguments at all.
        const describable = !!(command || target || action) || Object.keys(input).length === 0;
        emit('approval.requested', {
          call_id: ev.call_id, inbox_item_id: ev.inbox_item_id || null, approval_id: ev.approval_id, tool: ev.tool,
          target: target ? target.text : null,
          target_truncated: target ? target.truncated : false,
          command: command ? command.text : null,
          command_truncated: command ? command.truncated : false,
          describable,
          scope: action ? `${ev.tool}:${action}` : ev.tool,
          risk: typeof ev.risk === 'string' ? ev.risk : null,
          dashboard_url: dashboardUrlFor(dashboardOrigin, ev.inbox_item_id),
          // QINTEL (VULCAN, FND_01M86TJWJ433KW2FJQWSJSWK3E): the held input's fingerprint, HASH ONLY (the gate's own
          // computeInputFingerprint, the value getStoredInputFingerprint later returns), so a proof binds the approval's
          // execution record to this exact input. Null without an input object, never the hash of an invented {}.
          input_fingerprint: heldFingerprintOf(ev, orgId),
        });
        reportQuoxEffect('approval.requested', ev);
        doTrace({ protocol: 'aee', label: 'approval requested', ref: ev.approval_id, detail: `${ev.tool} held for a human` });
        break;
      }
      case 'steer.applied':
        emit('steer.accepted', { text: scrubLine(ev.text, 500), applied_at: ev.applied_at === 'mid_answer' ? 'mid_answer' : 'model_boundary' });
        break;
      default:
        break;
    }
  };
}

module.exports = { cliLeafField, cliArgsField, routedToolOf, failureReason, licenceRequiredOf, ROUTER_TOOLS, scrubLine, summarizeToolCall, summarizeToolResult, classifyToolStatus, approvalFromResult, dashboardUrlFor, createToolEventBridge, delegationResultFields, resultCardFields };
