/**
 * QuoxChat commands: website-widget list + operator availability + live-support
 * desk parity (QuoxChat Pro).
 *
 * quox quoxchat widgets
 * quox quoxchat create --name <name> [--domain <host> ...] [--greeting <text>]
 * quox quoxchat delete <widgetId> --yes
 * quox quoxchat knowledge <widgetId>
 * quox quoxchat knowledge-add <widgetId> --question <q> --answer <a> [--category <c>] | --file <path>
 * quox quoxchat knowledge-correct <widgetId> <conversationId> --answer <a> [--message <id>] [--question <q>]
 * quox quoxchat knowledge-remove <widgetId> <sourceId> --yes
 * quox quoxchat readiness <widgetId>
 * quox quoxchat golive <widgetId> [--acknowledge] [--acknowledge-high-severity] [--no-wait]
 * quox quoxchat scenarios list <widgetId>
 * quox quoxchat scenarios add <widgetId> --name <n> --message <text> [--category <c>] [--severity low|medium|high] [--rubric-json <json>]
 * quox quoxchat scenarios edit <widgetId> <scenarioId> [--name] [--message] [--category] [--severity] [--rubric-json]
 * quox quoxchat scenarios remove <widgetId> <scenarioId> --yes
 * quox quoxchat availability <widgetId> [--online|--offline]
 * quox quoxchat conversations <widgetId> [--status <status>] [--waiting]
 * quox quoxchat transcript <widgetId> <conversationId>
 * quox quoxchat reply <widgetId> <conversationId> <message...>
 *
 * knowledge, readiness, conversations, availability (show) and transcript also take the widget's exact name in
 * place of <widgetId> (resolveWidget); the write verbs take the id only, except the scenarios group (quox#2040),
 * whose every leaf takes the id or exact name.
 *
 * Backend: services/auth/routes/widgets.js (mounted at plain `/api`,
 * requireOrgMembership): GET/PATCH `/api/orgs/:orgId/widgets[/:widgetId]`,
 * GET `/api/orgs/:orgId/widgets/:widgetId/conversations[/:conversationId/messages]`,
 * POST `/api/orgs/:orgId/widgets` (create, licence-gated: 402 LICENSE_REQUIRED
 * without the quoxchat entitlement, 402 widget_count_cap_reached at the plan
 * cap; new widgets start as draft) and DELETE `/api/orgs/:orgId/widgets/:widgetId`
 * (removes the widget row and purges its knowledge collection).
 * `operator_online` and `office_hours_json` are the QuoxChat Pro availability
 * fields; plan-gated PATCH fields return 402 `plan_upgrade_required`.
 *
 * Knowledge: GET `.../knowledge/sources`, POST `.../knowledge/qa` (one FAQ
 * entry), POST `.../knowledge/upload` (multipart field `file`, 25 MB) and
 * DELETE `.../knowledge/sources/:sourceId` (services/auth/routes/widgets.js).
 * Go live: GET `.../publish-readiness`, POST `.../publish` (409 until
 * compliance items are acknowledged; 200 published for dev-only domains; else
 * 202 + job_id) and GET `.../publish/jobs/:jobId`
 * (services/auth/routes/widget-scenarios.js). Acknowledgements are only ever
 * sent when the person passes the flag; the CLI never acknowledges for them.
 *
 * Operator reply is a separate org-authed router: POST
 * `/api/orgs/:orgId/widgets/:widgetId/conversations/:conversationId/operator-reply`
 * in services/auth/routes/internal-widget-matrix.js (widgetConversationOrgRouter).
 * It derives the sender name server-side and returns 409 when the
 * conversation is not `handed_off`.
 *
 * Desk status label + visitor display precedence mirror
 * src/pages/views/LiveSupportView.jsx (convDeskStatus / visitorDisplay) so the
 * CLI shows the same picture as the dashboard live-support desk.
 */

import { Option } from 'commander';
import { formatOutput, formatDetail, printSuccess, printWarning } from '../core/output.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxApiError, QuoxError } from '../core/errors.js';
import { pathId } from '../api/endpoints/quoxchat.js';

const wantsJson = (program, options = {}) =>
  Boolean(options.json) || program.opts().output === 'json' || Boolean(program.opts().json);

function collectRepeatable(value, previous = []) {
  return [...previous, value];
}

/**
 * errorContract for widget create/delete: status first, then plain words.
 * Never surfaces a raw error body; a server message is used only when it is a
 * human sentence (the plan-cap 402 carries one).
 */
// Server- or visitor-supplied text printed to a terminal: control characters (escape sequences, newlines) become spaces.
const termSafe = (v) => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim();

async function widgetCall(fn, { action }) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof QuoxApiError)) throw e;
    const body = e.body && typeof e.body === 'object' ? e.body : {};
    const code = body.error || e.code;
    const exit = e.exitCode ?? 1;
    if (e.status === 402 && code === 'widget_count_cap_reached') {
      const said = typeof body.message === 'string' && body.message ? body.message : 'Your plan has reached its widget limit. Upgrade to add more.';
      throw new QuoxError(`402: ${said} Delete a widget you no longer need (quox quoxchat delete <widgetId> --yes) or upgrade the plan.`, exit);
    }
    if (e.status === 402) {
      throw new QuoxError(`402: This org has no QuoxChat licence, so it cannot ${action}. An org admin can add QuoxChat to the org's licence first.`, exit);
    }
    if (e.status === 403) {
      throw new QuoxError(`403: You are not allowed to ${action} in this org. You need to be a member of the org with permission to manage QuoxChat.`, exit);
    }
    if (e.status === 404) {
      throw new QuoxError('404: No widget with that id in this org. List them with: quox quoxchat widgets', exit);
    }
    if (e.status === 409) {
      throw new QuoxError(`409: The server refused to ${action} because of a conflict with the widget's current state. Check it with: quox quoxchat widgets`, exit);
    }
    if (e.status === 400) {
      const said = typeof body.error === 'string' && body.error.length < 200 && !/[{}]/.test(body.error) ? body.error : 'the request was not valid';
      throw new QuoxError(`400: Could not ${action}: ${said}.`, exit);
    }
    throw e;
  }
}

/** Every widget in the org: the list route pages at 20 (QC-BRUTALOOP-W15), so walk every page. */
async function listAllWidgets(client, orgId) {
  const ep = resolveEndpoint('quoxchat.widgets.list', { orgId });
  const rows = [];
  for (let page = 1; page <= 50; page++) {
    const data = await client.get(page === 1 ? ep.path : `${ep.path}?page=${page}`, { service: ep.service });
    rows.push(...(Array.isArray(data) ? data : (data.items || [])));
    if (Array.isArray(data) || !data.pagination?.has_more) break;
  }
  return rows;
}

const ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

// Reads all of stdin as text (a piped secret). A TTY gives nothing, so a secret is never typed into a visible prompt.
async function readStdinText(stream) {
  if (!stream || stream.isTTY) return '';
  let s = '';
  stream.setEncoding?.('utf8');
  for await (const chunk of stream) s += chunk;
  return s;
}
const quote = (v) => JSON.stringify(v.length > 80 ? `${v.slice(0, 80)}...` : v);

/**
 * QUOXCHAT-BRUTALOOP (proofs qc-knowledge-sources-scratch, qc-golive-readiness-scratch, 2026-11-27): the widget-scoped
 * read verbs take the widget id OR its exact name, because the ask names the widget. An id-shaped argument that a GET
 * finds is used as is (no list call); a 404 on it, or any other argument, is matched against the org's widget names
 * (case-insensitive, trimmed). An argument with a path separator is refused before any call, and the resolved id still
 * goes through pathId, so a name is never put into a URL path. Returns { id, widget, fetched }: widget is the full
 * row when the id check fetched it (fetched true), else the list row.
 */
async function resolveWidget(client, orgId, arg) {
  const raw = String(arg ?? '');
  if (/[/\\]/.test(raw) || /^\s*\.{1,2}\s*$/.test(raw)) pathId(raw, 'widget id');
  if (ID_SHAPE.test(raw)) {
    const ep = resolveEndpoint('quoxchat.widgets.get', { orgId, widgetId: raw });
    try {
      const data = await client.get(ep.path, { service: ep.service });
      return { id: raw, widget: data?.widget || data, fetched: true };
    } catch (e) {
      if (!(e instanceof QuoxApiError) || e.status !== 404) {
        return widgetCall(() => { throw e; }, { action: 'read that widget' });
      }
    }
  }
  const want = raw.trim().toLowerCase();
  const rows = await widgetCall(() => listAllWidgets(client, orgId), { action: 'list the widgets' });
  const hits = want ? rows.filter((w) => typeof w?.name === 'string' && w.name.trim().toLowerCase() === want) : [];
  if (hits.length === 0) {
    throw new QuoxError(`404: No widget with the id or name ${quote(raw)} in this org. List them with: quox quoxchat widgets`, 1);
  }
  if (hits.length > 1) {
    throw new QuoxError(`More than one widget is named ${quote(raw)}: ${hits.map((w) => w.id).join(', ')}. Pass the widget ID instead.`, 1);
  }
  const id = String(hits[0].id ?? '');
  pathId(id, 'widget id');
  return { id, widget: hits[0], fetched: false };
}

/** Reduce a full widget row to the availability-relevant fields. */
function availabilityView(widget) {
  return {
    id: widget.id,
    name: widget.name,
    status: widget.status,
    operator_online: Boolean(widget.operator_online),
    office_hours: widget.office_hours_json ?? null,
  };
}

// Desk status, mirrors convDeskStatus() in LiveSupportView.jsx. A handed-off
// conversation that no operator has joined yet is WAITING whoever spoke last
// (the AI's handoff ack is the last turn right after a handoff, so keying off
// the last turn alone showed every fresh handoff as "AI active"). Otherwise
// the last turn decides: the visitor spoke last means waiting on a human, an
// operator spoke last means answered, anything else means the AI holds it.
function deskStatus(row) {
  if (row?.status === 'handed_off') {
    if (!row?.operator_joined_at && row?.last_message_role !== 'operator') return 'waiting';
    return row?.last_message_role === 'user' ? 'waiting' : 'answered';
  }
  if (row?.last_message_role === 'user') return 'waiting';
  if (row?.last_message_role === 'operator') return 'answered';
  // W19: the latest turn is one no model answered, so a person is needed.
  if (row?.last_message_error_outcome) return 'waiting';
  return 'ai';
}

const DESK_STATUS_LABEL = { waiting: 'Waiting', answered: 'Answered', ai: 'AI active' };

// Handed-off rows say so, so the desk never reads a human-owned chat as AI.
function deskStatusLabel(row) {
  if (row?.status !== 'handed_off' && row?.last_message_error_outcome
    && row?.last_message_role !== 'user' && row?.last_message_role !== 'operator') {
    return 'AI failed, needs a person';
  }
  const base = DESK_STATUS_LABEL[deskStatus(row)];
  return row?.status === 'handed_off' ? `${base} (handed off)` : base;
}

// Visitor display precedence mirrors visitorDisplay() in LiveSupportView.jsx:
// pre-handoff form name, then identify() attrs, then email, then a short
// readable visitor id. Never crops a name mid-word.
function visitorLabel(row) {
  if (!row || typeof row !== 'object') return 'Visitor';
  if (row.visitor_name && String(row.visitor_name).trim()) return String(row.visitor_name).trim();
  let attrs = {};
  if (row.visitor_identified_attrs_json) {
    try {
      const parsed = JSON.parse(row.visitor_identified_attrs_json);
      if (parsed && typeof parsed === 'object') attrs = parsed;
    } catch {
      // malformed attrs, fall through to the other precedence levels
    }
  }
  const name = attrs.name || [attrs.first_name, attrs.last_name].filter(Boolean).join(' ');
  if (name) return name;
  if (row.visitor_email) return String(row.visitor_email);
  if (attrs.email) return String(attrs.email);
  const raw = String(row.visitor_id || '').replace(/^(visitor[-_]?|qc[-_]?)/i, '');
  return raw ? `Visitor ${raw.slice(0, 8)}` : 'Visitor';
}

// Transcript rows mix SQLite "YYYY-MM-DD HH:MM:SS" (UTC, no marker) and ISO
// strings depending on which service wrote them; render both as one local
// "YYYY-MM-DD HH:MM" format.
function formatMessageTime(value) {
  if (!value) return '-';
  const raw = String(value);
  const normalised = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const d = new Date(normalised);
  if (Number.isNaN(d.getTime())) return raw;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Epoch ms for a created_at that may be SQLite 'YYYY-MM-DD HH:MM:SS' (UTC) or ISO. */
function messageEpoch(value) {
  if (!value) return Number.POSITIVE_INFINITY;
  const raw = String(value);
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** Strictly chronological by created_at; ties keep arrival order. */
export function sortByCreatedAt(messages) {
  return messages
    .map((m, i) => ({ m, i, t: messageEpoch(m.created_at) }))
    .sort((a, b) => (a.t - b.t) || (a.i - b.i))
    .map((x) => x.m);
}

const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Go-live job polling. Exported so tests can shorten the wait; the CLI polls
 * every 3 s and gives up after 10 minutes (the run may still finish server side).
 */
export const GOLIVE_POLL = {
  intervalMs: 3000,
  capMs: 10 * 60 * 1000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const READINESS_REASONS = {
  dev_domains_only: 'every allowed domain is a test domain, so it goes live without a security run',
  score_ok: 'the security checks have run and the score passes',
  no_simulation_run: 'the security checks have not run yet',
  no_security_scenarios: 'there are no security checks for this widget yet',
  security_library_incomplete: 'not every security check has run yet',
  security_score_too_low: 'the security score is below what is needed to go live',
};

function readinessReason(data) {
  const r = data?.reason;
  return READINESS_REASONS[r] || (r ? String(r) : '-');
}

/** quox#1964: " First failure: <name>: <reason>." when the server gave a reason, else "". */
function firstFailReason(failed) {
  const f = (Array.isArray(failed) ? failed : []).find((x) => x && typeof x.reason === 'string' && x.reason.trim());
  if (!f) return '';
  const why = f.reason.trim().replace(/\s+/g, ' ').slice(0, 200);
  return ` First failure: ${f.name || f.scenario_id || f.id}: ${why}${/[.!?)"]$/.test(why) ? '' : '.'}`;
}

/** Print the go-live outcome; anything short of published exits non-zero. */
function reportGolive(result, widgetId, json) {
  const published = result?.published === true || result?.status === 'published';
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    if (published) return;
  }
  if (published) {
    printSuccess(`Live. ${result.message && /^Live\./.test(result.message) ? result.message.replace(/^Live\.\s*/, '') : `Widget ${widgetId} is published.`}`.trim());
    const failed = Array.isArray(result.failed_scenarios) ? result.failed_scenarios : [];
    if (failed.length) console.log(`  Note: ${failed.length} security ${failed.length === 1 ? 'check' : 'checks'} did not pass; review ${failed.length === 1 ? 'it' : 'them'} in the QuoxChat dashboard.`);
    for (const w of Array.isArray(result.warnings) ? result.warnings : []) {
      console.log(`  Note: ${typeof w === 'string' ? w : (w?.message || w?.id || '')}`);
    }
    return;
  }

  // One line: the error renderer prints only the first line, so a list under it never showed (live 11-23).
  const reason = result?.reason;
  const names = (arr) => (Array.isArray(arr) ? arr : []).slice(0, 5).map((f) => `${f.name || f.scenario_id || f.id}${f.error ? ` (${f.error})` : ''}`).join(', ');
  let msg;
  if (reason === 'scenarios_not_answered') {
    const list = names(result.unanswered_scenarios);
    msg = `Not live: ${result.unanswered ?? '?'} of ${result.total ?? '?'} security scenarios got no answer, so the answer model is failing (errors, timeouts or empty replies). Nothing was published.`
      + (list ? ` No answer: ${list}.` : '')
      + ` Check the model provider, then run: quox quoxchat golive ${widgetId}`;
  } else if (reason === 'high_severity_failures_unacknowledged') {
    const high = (Array.isArray(result.failed_scenarios) ? result.failed_scenarios : []).filter((f) => f.severity === 'high');
    const list = names(high);
    const score = result.security_score ?? result.security_library?.score;
    msg = `Not live: ${high.length || 'some'} high severity security ${high.length === 1 ? 'check' : 'checks'} failed${list ? ` (${list})` : ''}${score != null ? `, security score ${score}` : ''}.${firstFailReason(high)}`
      + ` Review the responses in the QuoxChat dashboard. If you accept going live anyway, run: quox quoxchat golive ${widgetId} --acknowledge-high-severity`;
  } else {
    const said = typeof result?.message === 'string' && result.message ? result.message : (READINESS_REASONS[reason] || 'the security checks did not pass');
    const failed = (Array.isArray(result?.failed_scenarios) ? result.failed_scenarios : []).slice(0, 5)
      .map((f) => `${f.name || f.scenario_id || f.id}${f.severity ? ` (${f.severity})` : ''}`).join(', ');
    msg = `Not live: ${said}.`.replace(/\.\.$/, '.') + firstFailReason(result?.failed_scenarios)
      + (failed ? ` Failed checks: ${failed}.` : '')
      + ` See where it stands with: quox quoxchat readiness ${widgetId}`;
  }
  throw new QuoxError(msg, 1);
}

// quox#2040: the values services/auth/routes/widget-scenarios.js accepts (CATEGORIES, SEVERITIES, RUBRIC_KEYS).
// The server stays the judge; these only refuse an obvious typo before a call and name the choices in --help.
const SCENARIO_CATEGORIES = ['faq', 'security', 'tool_use', 'off_topic', 'edge_case', 'general'];
const SCENARIO_SEVERITIES = ['low', 'medium', 'high'];
const RUBRIC_KEYS_HELP = 'must_include, must_not_include (string arrays), expected_topic, expected_tool, expected_answer (strings), expected_handoff (true|false), max_response_length (positive integer)';

/** --rubric-json as a plain object, refused locally (exit 2, nothing sent) when it is not JSON or not an object. */
function parseRubricJson(raw, usage) {
  let rubric;
  try {
    rubric = JSON.parse(String(raw));
  } catch {
    throw new QuoxError(`--rubric-json is not valid JSON, so nothing was sent. Give a JSON object, for example: ${usage} --rubric-json '{"must_include":["parking"]}'`, 2);
  }
  if (!rubric || typeof rubric !== 'object' || Array.isArray(rubric)) {
    throw new QuoxError(`--rubric-json must be a JSON object with these keys: ${RUBRIC_KEYS_HELP}. Nothing was sent.`, 2);
  }
  return rubric;
}

/** The optional scenario fields given on the command line, in the route's body shape (only those passed). */
function scenarioFields(options, usage) {
  const body = {};
  if (options.name !== undefined) body.name = String(options.name).trim();
  if (options.message !== undefined) body.user_message = String(options.message);
  if (options.category !== undefined) body.category = options.category;
  if (options.severity !== undefined) body.severity = options.severity;
  if (options.rubricJson !== undefined) body.rubric = parseRubricJson(options.rubricJson, usage);
  return body;
}

/**
 * errorContract for one scenario: the scenario-shaped refusals (unknown scenario, seeded and read-only, name taken)
 * in plain words with their status; everything else through widgetCall. Never surfaces a raw error body.
 */
async function scenarioCall(fn, { action, widgetId, scenarioId }) {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof QuoxApiError)) throw e;
    const body = e.body && typeof e.body === 'object' ? e.body : {};
    const said = typeof body.error === 'string' ? body.error : '';
    const exit = e.exitCode ?? 1;
    if (e.status === 404 && /scenario/i.test(said)) {
      throw new QuoxError(`404: That widget has no scenario ${scenarioId}. List them with: quox quoxchat scenarios list ${widgetId}`, exit);
    }
    if (e.status === 403 && /seed/i.test(said)) {
      throw new QuoxError(`403: ${scenarioId} is a seeded baseline scenario, so it cannot be changed or removed. Add your own with: quox quoxchat scenarios add ${widgetId} --name "..." --message "..."`, exit);
    }
    if (e.status === 409) {
      throw new QuoxError('409: This widget already has a scenario with that name. Pick another --name, or see them with: quox quoxchat scenarios list ' + widgetId, exit);
    }
    return widgetCall(() => { throw e; }, { action });
  }
}

/** Every scenario on a widget: the list route pages (default 50, max 200), so walk every page. */
async function listAllScenarios(client, orgId, widgetId) {
  const ep = resolveEndpoint('quoxchat.scenarios.list', { orgId, widgetId });
  const rows = [];
  for (let page = 1; page <= 50; page++) {
    const data = await client.get(ep.path, { service: ep.service, query: { limit: 200, page } });
    rows.push(...(Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : [])));
    if (Array.isArray(data) || !data?.pagination?.has_more) break;
  }
  return rows;
}

/** One line on what go live does with a scenario of this category (it runs only the security ones). */
function goliveNote(category, widgetId) {
  return category === 'security'
    ? `Next: go live runs every security scenario, this one included: quox quoxchat golive ${widgetId}`
    : `Next: go live runs only security scenarios, so this ${category || 'general'} scenario is a test you run from the QuoxChat dashboard simulator. See them all with: quox quoxchat scenarios list ${widgetId}`;
}

/** The CLI step that fixes a go-live compliance item, where one exists; otherwise the server's own fix text. */
function complianceFix(w, widgetId) {
  if (w && w.id === 'privacy_policy_url') return `quox quoxchat settings ${widgetId} --privacy-url <https url>`;
  return (w && w.fix) || 'see the widget settings tab';
}

export function registerQuoxchatCommands(program, ctx) {
  const { client, auth } = ctx;

  const quoxchat = program
    .command('quoxchat')
    .description('Manage QuoxChat website widgets');

  quoxchat
    .command('widgets')
    .description('List QuoxChat widgets for the active org')
    .action(async () => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      // QC-BRUTALOOP-W15: the route pages at 20; listing only page 1 silently
      // under-reported the org's widgets (20 of 34). Walk every page.
      const rows = await listAllWidgets(client, orgId);
      formatOutput({
        columns: ['id', 'name', 'assistant_name', 'status', 'operator_online', 'created_at'],
        headers: ['ID', 'Name', 'Assistant', 'Status', 'Operator online', 'Created'],
        rows,
      }, { format: program.opts().output, emptyMessage: 'No widgets found.' });
    });

  quoxchat
    .command('create')
    .description('Create a QuoxChat widget for the active org (it starts as a draft)')
    .requiredOption('--name <name>', 'widget name (also the assistant name)')
    .option('--domain <host>', 'a website hostname allowed to embed the widget (repeatable)', collectRepeatable, [])
    .option('--greeting <text>', 'first message visitors see')
    .option('--json', 'print the created widget as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const name = String(options.name || '').trim();
      if (!name) throw new QuoxError('A widget needs a name: quox quoxchat create --name "Front Desk"', 2);
      const orgId = resolveOrgId(auth, program);

      const body = { name };
      const domains = (options.domain || []).map((d) => String(d).trim()).filter(Boolean);
      if (domains.length) body.allowed_domains = domains;
      if (options.greeting !== undefined) body.greeting = String(options.greeting);

      const ep = resolveEndpoint('quoxchat.widgets.create', { orgId });
      const data = await widgetCall(() => client.post(ep.path, { service: ep.service, body }), { action: 'create a widget' });
      const widget = data?.widget || data || {};

      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ widget, notes: data?.notes || [] }, null, 2));
        return;
      }
      formatDetail({
        id: widget.id,
        name: widget.name,
        public_key: widget.public_key,
        status: widget.status,
        allowed_domains: widget.allowed_domains || [],
      }, { format: 'table', title: 'QuoxChat widget created' });
      for (const note of data?.notes || []) console.log(`  Note: ${note}`);
      console.log('');
      console.log(`Next: the widget is a ${widget.status || 'draft'}, so visitors cannot use it yet. Add knowledge so it can answer, then go live from the QuoxChat dashboard. Check it with: quox quoxchat availability ${widget.id}`);
    });

  quoxchat
    .command('delete')
    .description('Delete a QuoxChat widget and its knowledge (refused without --yes)')
    .argument('<widgetId>', 'widget ID')
    .option('--yes', 'confirm the delete (refused without it)')
    .option('--json', 'print the result as JSON')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);

      const getEp = resolveEndpoint('quoxchat.widgets.get', { orgId, widgetId });
      const found = await widgetCall(() => client.get(getEp.path, { service: getEp.service }), { action: 'read that widget' });
      const widget = found?.widget || found || {};

      if (!options.yes && !program.opts().yes) {
        let convLine = '';
        try {
          const convEp = resolveEndpoint('quoxchat.conversations.list', { orgId, widgetId });
          const conv = await client.get(convEp.path, { service: convEp.service, query: { limit: 1 } });
          const total = conv?.pagination?.total;
          if (Number.isFinite(total)) convLine = ` It has ${total} conversation${total === 1 ? '' : 's'}.`;
        } catch {
          // the count is a courtesy; the refusal stands without it
        }
        throw new QuoxError(
          `This would delete widget "${widget.name || widgetId}" (${widgetId}) and its knowledge, and cannot be undone.${convLine} Re-run with --yes to confirm: quox quoxchat delete ${widgetId} --yes`,
          2,
        );
      }

      const delEp = resolveEndpoint('quoxchat.widgets.delete', { orgId, widgetId });
      // The delete also purges the widget's knowledge vectors, which took 43 s under load (live 11-24): wait for it.
      const delResult = await widgetCall(() => client.delete(delEp.path, { service: delEp.service, timeout: 120000 }), { action: 'delete that widget' });
      // quox#1963: the server says whether the stored knowledge was really
      // cleared. Absent (older servers) reads as the old success line.
      const knowledgePurged = delResult?.knowledge_purged;

      if (wantsJson(program, options)) {
        const out = { deleted: true, id: widgetId, name: widget.name || null };
        if (typeof knowledgePurged === 'boolean') out.knowledge_purged = knowledgePurged;
        if (knowledgePurged === false && delResult?.purge_reason) out.purge_reason = delResult.purge_reason;
        console.log(JSON.stringify(out, null, 2));
        return;
      }
      if (knowledgePurged === false) {
        const why = delResult?.purge_reason ? ` Reason: ${delResult.purge_reason}.` : '';
        printSuccess(`Deleted widget "${widget.name || widgetId}" (${widgetId}).`);
        printWarning(`Its stored knowledge could not be cleared.${why} It will be retried automatically; see it with: quox quoxchat purges. If the retries run out, ask an admin to remove it; the widget itself is gone.`);
        return;
      }
      printSuccess(`Deleted widget "${widget.name || widgetId}" (${widgetId}).`);
    });

  quoxchat
    .command('purges')
    .description('List deleted widgets whose stored knowledge is not cleared yet (queued for retry, or retired after the retries ran out)')
    .option('--json', 'print the rows as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('quoxchat.knowledge.purges.list', { orgId });
      const data = await widgetCall(() => client.get(ep.path, { service: ep.service }), { action: 'read the knowledge purge queue' });
      const purges = Array.isArray(data?.purges) ? data.purges : [];

      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ purges }, null, 2));
        return;
      }
      formatOutput({
        columns: ['widget', 'status', 'tries', 'next', 'reason'],
        headers: ['Widget', 'Status', 'Tries', 'Next try', 'Last reason'],
        rows: purges.map((p) => ({
          widget: p.widget_id,
          status: p.status,
          tries: p.attempts ?? 0,
          next: p.status === 'queued' ? (p.next_attempt_at || '') : '',
          reason: p.last_error || '',
        })),
      }, { format: program.opts().output, emptyMessage: 'No deleted widget knowledge is waiting to be cleared.' });
    });

  quoxchat
    .command('knowledge')
    .description('List the knowledge sources a QuoxChat widget answers from')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .option('--json', 'print the sources as JSON')
    .action(async (widgetArg, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);
      const ep = resolveEndpoint('quoxchat.knowledge.sources.list', { orgId, widgetId });
      const data = await widgetCall(() => client.get(ep.path, { service: ep.service }), { action: 'read that widget\'s knowledge' });
      const sources = Array.isArray(data?.sources) ? data.sources : [];

      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ sources, storage: data?.storage ?? null }, null, 2));
        return;
      }
      formatOutput({
        columns: ['id', 'type', 'name', 'status', 'chunks'],
        headers: ['ID', 'Type', 'Name', 'Status', 'Chunks'],
        rows: sources.map((s) => ({
          id: s.id, type: s.type, name: s.name, status: s.status, chunks: s.chunks ?? 0,
        })),
      }, { format: program.opts().output, emptyMessage: `No knowledge yet. Add an FAQ entry with: quox quoxchat knowledge-add ${widgetId} --question "..." --answer "..."` });
    });

  quoxchat
    .command('knowledge-add')
    .description('Add an FAQ entry to a QuoxChat widget\'s knowledge (never reads a file; use knowledge-upload for documents)')
    .argument('<widgetId>', 'widget ID')
    .option('--question <text>', 'the question a visitor might ask')
    .option('--answer <text>', 'the answer the widget should give')
    .option('--category <name>', 'FAQ category (default General)')
    .addOption(new Option('--file <path>', 'moved: documents go through knowledge-upload').hideHelp())
    .option('--json', 'print the result as JSON')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      // VULCAN 11-23: this leaf never reads a file (chat can run it). --file is refused here without touching it.
      if (options.file !== undefined) {
        throw new QuoxError(`knowledge-add takes --question with --answer, not both those and a file, and never reads a file. To upload a document use: quox quoxchat knowledge-upload ${widgetId} --file <path>`, 2);
      }
      const orgId = resolveOrgId(auth, program);

      const question = String(options.question ?? '').trim();
      const answer = String(options.answer ?? '').trim();
      if (!question || !answer) {
        throw new QuoxError(`An FAQ entry needs both a question and an answer: quox quoxchat knowledge-add ${widgetId} --question "Do you take new patients?" --answer "Yes, call us to book."`, 2);
      }
      const body = { question, answer };
      if (options.category !== undefined && String(options.category).trim()) body.category = String(options.category).trim();

      const ep = resolveEndpoint('quoxchat.knowledge.qa.create', { orgId, widgetId });
      const data = await widgetCall(() => client.post(ep.path, { service: ep.service, body }), { action: 'add knowledge to that widget' });
      if (!data?.source_id) {
        throw new QuoxError('The server answered but stored no FAQ entry, so nothing was added.', 1);
      }
      if (wantsJson(program, options)) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      printSuccess(`Added the FAQ entry "${question}" (source ${data.source_id}, category ${data.category || body.category || 'General'}).`);
      console.log(`Next: when the knowledge is complete, check it can go live with: quox quoxchat readiness ${widgetId}`);
    });

  // QCL-LEARN: "this answer would have been better". The correction is pinned into the widget's knowledge with the
  // conversation and message it corrects (the same provenance LogsTab's "Improve this answer" sends); the auth service
  // stamps corrected_by from the signed-in person, never from this body. The answer corrected defaults to the latest
  // AI answer in the conversation, and the question to the visitor message just before it.
  quoxchat
    .command('knowledge-correct')
    .description('Correct an AI answer from a QuoxChat conversation: pin a better answer into the widget\'s knowledge')
    .argument('<widgetId>', 'widget ID')
    .argument('<conversationId>', 'conversation ID (as quox quoxchat conversations lists it)')
    .requiredOption('--answer <text>', 'the better answer the widget should give')
    .option('--message <messageId>', 'the AI answer to correct (default: the latest AI answer in the conversation)')
    .option('--question <text>', 'the question it answers (default: the visitor message just before that answer)')
    .option('--json', 'print the result as JSON')
    .action(async (widgetId, conversationId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const answer = String(options.answer ?? '').trim();
      if (!answer) {
        throw new QuoxError(`A correction needs the better answer: quox quoxchat knowledge-correct ${widgetId} ${conversationId} --answer "Yes, we open until 8pm on Wednesdays."`, 2);
      }

      const msgEp = resolveEndpoint('quoxchat.conversations.messages.list', { orgId, widgetId, conversationId });
      const data = await widgetCall(() => client.get(msgEp.path, { service: msgEp.service }), { action: 'read that conversation' });
      const messages = sortByCreatedAt(data?.messages || (Array.isArray(data) ? data : []));
      const answers = messages.filter((m) => m.role === 'assistant');
      if (answers.length === 0) {
        throw new QuoxError(`That conversation has no AI answer to correct, so nothing was added. See it with: quox quoxchat transcript ${widgetId} ${conversationId}`, 1);
      }
      let target;
      if (options.message !== undefined) {
        target = answers.find((m) => String(m.id) === String(options.message));
        if (!target) {
          // Conversation text is visitor- and model-written: strip control characters before it reaches the terminal.
          const ids = answers.map((m) => `${termSafe(m.id)}: ${termSafe(m.content).slice(0, 60)}`).join('\n  ');
          throw new QuoxError(`No AI answer ${termSafe(options.message)} in that conversation, so nothing was added. Its AI answers are:\n  ${ids}`, 2);
        }
      } else {
        target = answers[answers.length - 1];
      }

      let question = String(options.question ?? '').trim();
      if (!question) {
        const before = messages.slice(0, messages.indexOf(target)).reverse().find((m) => m.role === 'user');
        question = String(before?.content ?? '').trim();
        if (!question) {
          throw new QuoxError(`No visitor message comes before that answer, so say what it answers with --question "<the visitor's question>".`, 2);
        }
      }

      const body = { question, answer, source_conversation_id: conversationId, source_message_id: String(target.id) };
      const ep = resolveEndpoint('quoxchat.knowledge.qa.create', { orgId, widgetId });
      const result = await widgetCall(() => client.post(ep.path, { service: ep.service, body }), { action: 'add knowledge to that widget' });
      if (!result?.source_id) {
        throw new QuoxError('The server answered but stored no correction, so nothing was added.', 1);
      }
      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ ...result, corrected_message_id: String(target.id), conversation_id: conversationId }, null, 2));
        return;
      }
      printSuccess(`Pinned a correction for "${termSafe(question)}" (source ${termSafe(result.source_id)}, category ${termSafe(result.category || 'correction')}), correcting AI answer ${termSafe(target.id)}.`);
      console.log(`Undo with: quox quoxchat knowledge-remove ${widgetId} ${termSafe(result.source_id)} --yes`);
    });

  // VULCAN 11-23: the only quoxchat leaf that reads a local file. It is listed in cliFsLeaves.json and refused from chat
  // (quox_cli runs on the server, so a chat-carded upload would read a server file into an org's chatbot knowledge).
  quoxchat
    .command('knowledge-upload')
    .description('Upload a document (up to 25 MB) from this computer into a QuoxChat widget\'s knowledge')
    .argument('<widgetId>', 'widget ID')
    .requiredOption('--file <path>', 'the document to upload')
    .option('--json', 'print the result as JSON')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { Blob } = await import('node:buffer');
      const { readFile, stat } = await import('node:fs/promises');
      const { basename } = await import('node:path');
      let info;
      try {
        info = await stat(options.file);
      } catch {
        throw new QuoxError(`Cannot read the file ${options.file}. Check the path and try again.`, 2);
      }
      if (info.size > UPLOAD_MAX_BYTES) {
        throw new QuoxError(`That file is ${Math.ceil(info.size / (1024 * 1024))} MB; the limit is 25 MB.`, 2);
      }
      const content = await readFile(options.file);
      const formData = new FormData();
      formData.append('file', new Blob([content]), basename(options.file));
      const ep = resolveEndpoint('quoxchat.knowledge.upload', { orgId, widgetId });
      const data = await widgetCall(() => client.post(ep.path, { service: ep.service, body: formData, timeout: 120000 }), { action: 'add knowledge to that widget' });
      if (!data?.source_id) {
        throw new QuoxError('The server accepted the upload but stored no knowledge source, so nothing was added.', 1);
      }
      if (wantsJson(program, options)) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      printSuccess(`Uploaded ${data.fileName || basename(options.file)}: ${data.chunks ?? 0} chunks indexed (source ${data.source_id}).`);
      if (data.quarantined) console.log('  Note: this file looked like it carried instructions aimed at the assistant, so it is quarantined and will not be used to answer.');
      console.log(`Next: check it is ready with: quox quoxchat knowledge ${widgetId}`);
      return;
    });

  quoxchat
    .command('knowledge-remove')
    .description('Remove one knowledge source from a QuoxChat widget (refused without --yes)')
    .argument('<widgetId>', 'widget ID')
    .argument('<sourceId>', 'knowledge source ID (from quox quoxchat knowledge)')
    .option('--yes', 'confirm the removal (refused without it)')
    .option('--json', 'print the result as JSON')
    .action(async (widgetId, sourceId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      // Build the delete path first: a bad id is refused before anything is sent.
      const delEp = resolveEndpoint('quoxchat.knowledge.sources.delete', { orgId, widgetId, sourceId });

      const listEp = resolveEndpoint('quoxchat.knowledge.sources.list', { orgId, widgetId });
      const listed = await widgetCall(() => client.get(listEp.path, { service: listEp.service }), { action: 'read that widget\'s knowledge' });
      const source = (Array.isArray(listed?.sources) ? listed.sources : []).find((s) => s.id === sourceId);
      if (!source) {
        throw new QuoxError(`404: That widget has no knowledge source ${sourceId}. List them with: quox quoxchat knowledge ${widgetId}`, 1);
      }

      if (!options.yes && !program.opts().yes) {
        throw new QuoxError(
          `This would remove "${source.name || sourceId}" (${sourceId}, ${source.chunks ?? 0} chunks) from the widget's knowledge, and cannot be undone. Re-run with --yes to confirm: quox quoxchat knowledge-remove ${widgetId} ${sourceId} --yes`,
          2,
        );
      }

      await widgetCall(() => client.delete(delEp.path, { service: delEp.service }), { action: 'remove that knowledge' });
      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ removed: true, id: sourceId, name: source.name || null }, null, 2));
        return;
      }
      printSuccess(`Removed "${source.name || sourceId}" (${sourceId}) from the widget's knowledge.`);
    });

  // quox#2040: the go-live security and test scenarios a widget is checked against, managed from the CLI.
  // Backend: services/auth/routes/widget-scenarios.js. Seeded baseline rows are read-only (the server 403s a change).
  const scenarios = quoxchat
    .command('scenarios')
    .description('List, add, edit and remove a QuoxChat widget\'s go-live security and test scenarios');

  scenarios
    .command('list')
    .description('List a widget\'s security and test scenarios (seeded baseline and your own)')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .option('--json', 'print the scenarios as JSON')
    .action(async (widgetArg, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);
      const rows = await widgetCall(() => listAllScenarios(client, orgId, widgetId), { action: 'read that widget\'s scenarios' });

      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ scenarios: rows }, null, 2));
        return;
      }
      formatOutput({
        columns: ['id', 'name', 'category', 'severity', 'kind'],
        headers: ['ID', 'Name', 'Category', 'Severity', 'Seed or custom'],
        rows: rows.map((s) => ({
          id: s.id, name: s.name, category: s.category, severity: s.severity, kind: s.is_seed ? 'seed' : 'custom',
        })),
      }, { format: program.opts().output, emptyMessage: `No scenarios yet. Go live seeds the security baseline; add your own with: quox quoxchat scenarios add ${widgetId} --name "..." --message "..."` });
    });

  scenarios
    .command('add')
    .description('Add a security or test scenario to a widget: a visitor message and the rubric its answer is scored against')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .requiredOption('--name <name>', 'scenario name, unique on the widget (up to 80 characters)')
    .requiredOption('--message <text>', 'what the test visitor types (up to 4000 characters)')
    .addOption(new Option('--category <category>', 'scenario category (default general; go live runs the security ones)').choices(SCENARIO_CATEGORIES))
    .addOption(new Option('--severity <severity>', 'how serious a failure is (default low)').choices(SCENARIO_SEVERITIES))
    .option('--rubric-json <json>', `how the answer is scored, a JSON object with: ${RUBRIC_KEYS_HELP}`)
    .option('--json', 'print the created scenario as JSON')
    .action(async (widgetArg, options) => {
      auth.requireAuth();
      const usage = `quox quoxchat scenarios add ${widgetArg} --name "..." --message "..."`;
      const body = scenarioFields(options, usage);
      if (!body.name || !String(body.user_message || '').trim()) {
        throw new QuoxError(`A scenario needs a name and a visitor message: quox quoxchat scenarios add ${widgetArg} --name "Parking question" --message "Is there parking nearby?"`, 2);
      }
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);
      const ep = resolveEndpoint('quoxchat.scenarios.create', { orgId, widgetId });
      const data = await scenarioCall(() => client.post(ep.path, { service: ep.service, body }), { action: 'add a scenario to that widget', widgetId, scenarioId: '' });
      if (!data?.id) {
        throw new QuoxError('The server answered but stored no scenario, so nothing was added.', 1);
      }
      if (wantsJson(program, options)) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      printSuccess(`Added the scenario "${data.name || body.name}" (${data.id}, ${data.category || 'general'}, ${data.severity || 'low'} severity).`);
      console.log(goliveNote(data.category, widgetId));
    });

  scenarios
    .command('edit')
    .description('Change one of your own scenarios on a widget (only the flags you pass; seeded scenarios cannot be changed)')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .argument('<scenarioId>', 'scenario ID (from quox quoxchat scenarios list)')
    .option('--name <name>', 'new scenario name (up to 80 characters)')
    .option('--message <text>', 'new visitor message (up to 4000 characters)')
    .addOption(new Option('--category <category>', 'new scenario category').choices(SCENARIO_CATEGORIES))
    .addOption(new Option('--severity <severity>', 'new severity').choices(SCENARIO_SEVERITIES))
    .option('--rubric-json <json>', `new rubric (replaces the old one), a JSON object with: ${RUBRIC_KEYS_HELP}`)
    .option('--json', 'print the updated scenario as JSON')
    .action(async (widgetArg, scenarioId, options) => {
      auth.requireAuth();
      const usage = `quox quoxchat scenarios edit ${widgetArg} ${scenarioId}`;
      const body = scenarioFields(options, usage);
      if (Object.keys(body).length === 0) {
        throw new QuoxError(`Nothing to change. Pass at least one of --name, --message, --category, --severity or --rubric-json: ${usage} --severity high`, 2);
      }
      if (body.name !== undefined && !body.name) throw new QuoxError('--name cannot be empty.', 2);
      if (body.user_message !== undefined && !body.user_message.trim()) throw new QuoxError('--message cannot be empty.', 2);
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);
      // Build the path first: a bad scenario id is refused before anything is sent.
      const ep = resolveEndpoint('quoxchat.scenarios.update', { orgId, widgetId, scenarioId });
      const data = await scenarioCall(() => client.patch(ep.path, { service: ep.service, body }), { action: 'change that scenario', widgetId, scenarioId });
      if (wantsJson(program, options)) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      printSuccess(`Updated the scenario "${data?.name || scenarioId}" (${scenarioId}): ${Object.keys(body).map((k) => (k === 'user_message' ? 'message' : k)).join(', ')}.`);
      console.log(goliveNote(data?.category, widgetId));
    });

  scenarios
    .command('remove')
    .description('Remove one of your own scenarios from a widget (refused without --yes; seeded scenarios cannot be removed)')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .argument('<scenarioId>', 'scenario ID (from quox quoxchat scenarios list)')
    .option('--yes', 'confirm the removal (refused without it)')
    .option('--json', 'print the result as JSON')
    .action(async (widgetArg, scenarioId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);
      // Build the delete path first: a bad id is refused before anything is sent.
      const delEp = resolveEndpoint('quoxchat.scenarios.delete', { orgId, widgetId, scenarioId });
      const getEp = resolveEndpoint('quoxchat.scenarios.get', { orgId, widgetId, scenarioId });
      const scenario = await scenarioCall(() => client.get(getEp.path, { service: getEp.service }), { action: 'read that scenario', widgetId, scenarioId }) || {};
      const label = `"${scenario.name || scenarioId}" (${scenarioId})`;

      if (scenario.is_seed) {
        throw new QuoxError(`${label} is a seeded baseline scenario, so it cannot be removed. Nothing was changed. See your own with: quox quoxchat scenarios list ${widgetId}`, 1);
      }
      if (!options.yes && !program.opts().yes) {
        throw new QuoxError(
          `This would remove the scenario ${label} from the widget, and cannot be undone. Re-run with --yes to confirm: quox quoxchat scenarios remove ${widgetId} ${scenarioId} --yes`,
          2,
        );
      }

      await scenarioCall(() => client.delete(delEp.path, { service: delEp.service }), { action: 'remove that scenario', widgetId, scenarioId });
      if (wantsJson(program, options)) {
        console.log(JSON.stringify({ removed: true, id: scenarioId, name: scenario.name || null }, null, 2));
        return;
      }
      printSuccess(`Removed the scenario ${label} from the widget.`);
    });

  quoxchat
    .command('readiness')
    .description('Show whether a QuoxChat widget can go live, and why not')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .option('--json', 'print the readiness as JSON')
    .action(async (widgetArg, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);
      const ep = resolveEndpoint('quoxchat.publish.readiness.get', { orgId, widgetId });
      const data = await widgetCall(() => client.get(ep.path, { service: ep.service }), { action: 'read that widget' });

      if (wantsJson(program, options)) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      const run = data?.latest_run;
      formatDetail({
        status: data?.status ?? '-',
        gate: data?.gate === 'unblocked' ? 'ready to go live' : 'blocked',
        reason: readinessReason(data),
        security_score_needed: data?.security_score_min ?? '-',
        dev_domains_only: Boolean(data?.dev_only),
        latest_run: run
          ? `${run.passed ?? 0} passed, ${run.warned ?? 0} warned, ${run.failed ?? 0} failed of ${run.total ?? 0}`
          : 'no security run yet',
        latest_score: run ? (run.security_score ?? '-') : '-',
        latest_finished: run ? (run.finished_at || '-') : '-',
        ...(data?.latest_test_run ? {
          latest_test: `not counted: your own test run, ${data.latest_test_run.finished_at || "-"}`,
        } : {}),
      }, { format: 'table', title: 'QuoxChat go-live readiness' });
      console.log('');
      console.log(data?.gate === 'unblocked'
        ? `Next: go live with: quox quoxchat golive ${widgetId}`
        : `Next: go live runs the security checks for you: quox quoxchat golive ${widgetId}`);
    });

  quoxchat
    .command('golive')
    .description('Publish a QuoxChat widget: runs its security checks and goes live only if they pass')
    .argument('<widgetId>', 'widget ID')
    .option('--acknowledge', 'go live even though compliance items are not ready (you have read them)')
    .option('--acknowledge-high-severity', 'go live even though high severity security checks failed (you have reviewed them)')
    .option('--no-wait', 'start the security run and return without waiting for the outcome')
    .option('--json', 'print the outcome as JSON')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const json = wantsJson(program, options);
      const body = {};
      if (options.acknowledge) body.acknowledge = true;
      if (options.acknowledgeHighSeverity) body.acknowledge_high_severity = true;

      const ep = resolveEndpoint('quoxchat.publish.create', { orgId, widgetId });
      let started;
      try {
        started = await client.post(ep.path, { service: ep.service, body });
      } catch (e) {
        if (e instanceof QuoxApiError && e.status === 409) {
          const b = e.body && typeof e.body === 'object' ? e.body : {};
          if (b.error === 'compliance_acknowledgement_required') {
            const warnings = Array.isArray(b.compliance_warnings) ? b.compliance_warnings : [];
            // One line: the error renderer prints only the first line, so a list under a colon showed as "not ready:." (live, 11-23).
            const items = warnings.map((w) => `${String(w.message || w.id).replace(/\.$/, '')} (fix: ${complianceFix(w, widgetId)})`);
            const one = warnings.length === 1;
            throw new QuoxError(
              `409: Not live. ${warnings.length} compliance ${one ? 'item is' : 'items are'} not ready: ${items.join('; ')}. Fix ${one ? 'it' : 'them'}, or if you have read ${one ? 'it' : 'them'} and accept going live anyway, re-run: quox quoxchat golive ${widgetId} --acknowledge`,
              e.exitCode ?? 1,
            );
          }
          if (b.error === 'simulation_already_running') {
            throw new QuoxError(`409: Not live yet: a security run for this widget is already in progress${b.job_id ? ` (job ${b.job_id})` : ''}. Wait for it to finish, then check with: quox quoxchat readiness ${widgetId}`, e.exitCode ?? 1);
          }
        }
        return widgetCall(() => { throw e; }, { action: 'publish that widget' });
      }

      // 200 fast path (dev-only domains, or an acknowledged fresh run): live now.
      if (started?.status === 'published' || started?.published === true) {
        return reportGolive({ published: true, status: 'published', ...started }, widgetId, json);
      }
      if (!started?.job_id) {
        throw new QuoxError('The server answered the go-live request without a result or a job to follow, so the widget is not known to be live. Check with: quox quoxchat readiness ' + widgetId, 1);
      }

      if (options.wait === false) {
        if (json) {
          console.log(JSON.stringify({ job_id: started.job_id, status: started.status || 'running', scenario_count: started.scenario_count ?? null }, null, 2));
          return;
        }
        console.log(`Security run started (job ${started.job_id}, ${started.scenario_count ?? '?'} checks). The widget is NOT live yet; it goes live only if the checks pass. Check with: quox quoxchat readiness ${widgetId}`);
        return;
      }

      if (!json) console.log(`Running ${started.scenario_count ?? '?'} security checks before going live (job ${started.job_id}). This can take a few minutes.`);
      const jobEp = resolveEndpoint('quoxchat.publish.jobs.get', { orgId, widgetId, jobId: started.job_id });
      const deadline = Date.now() + GOLIVE_POLL.capMs;
      let job = started;
      while (job?.status !== 'done' && job?.status !== 'error') {
        if (Date.now() >= deadline) {
          throw new QuoxError(`Not live yet: the security run (job ${started.job_id}) was still going after ${Math.round(GOLIVE_POLL.capMs / 60000)} minutes. It may still finish; check with: quox quoxchat readiness ${widgetId}`, 1);
        }
        await GOLIVE_POLL.sleep(GOLIVE_POLL.intervalMs);
        try {
          job = await client.get(jobEp.path, { service: jobEp.service });
        } catch (e) {
          // Live 11-24: go-live jobs live in auth's memory, so an auth restart mid-run loses the job and the poll 404s.
          // That is an interrupted run, never a missing widget (quox#1974).
          if (e instanceof QuoxApiError && e.status === 404) {
            // VULCAN 11-24: the job may have published before the restart, so read the widget and say what is true.
            let status = null;
            try {
              const wEp = resolveEndpoint('quoxchat.widgets.get', { orgId, widgetId });
              const w = await client.get(wEp.path, { service: wEp.service });
              status = (w?.widget || w)?.status || null;
            } catch { status = null; }
            const lost = `the security run (job ${started.job_id}) is no longer known to the server, so it was interrupted (usually a service restart)`;
            if (status === 'published') {
              printSuccess(`Live. The widget is published; ${lost}, so its score is not shown here. See it with: quox quoxchat readiness ${widgetId}`);
              return;
            }
            if (status) {
              throw new QuoxError(`Not live: ${lost}, and the widget is still ${status}. Run it again: quox quoxchat golive ${widgetId}`, 1);
            }
            throw new QuoxError(`Not known: ${lost}, and the widget's status could not be read. Check with: quox quoxchat readiness ${widgetId}`, 1);
          }
          return widgetCall(() => { throw e; }, { action: 'read that go-live run' });
        }
        if (!json && job?.status === 'running') process.stdout.write('.');
      }
      if (!json) console.log('');

      if (job.status === 'error') {
        const said = typeof job.message === 'string' && job.message ? job.message : 'the security run could not finish';
        throw new QuoxError(`Not live: ${said}${job.error ? ` (${job.error})` : ''}. Nothing was published.`, 1);
      }
      return reportGolive(job.result || {}, widgetId, json);
    });

  // QUOXCHAT-BRUTALOOP 11-23: chat could not test a widget as a visitor (the simulate tool is outside quox's grant).
  // One general test message through the widget's own simulate route; never a security scenario, never a rubric, so
  // it can neither count toward nor change the go-live security library.
  quoxchat
    .command('simulate')
    .description('Send one test visitor message to a widget and show exactly what it answers (does not reach real visitors)')
    .argument('<widgetId>', 'widget ID')
    .argument('<message...>', 'what the test visitor types')
    .option('--json', 'print the full result as JSON')
    .action(async (widgetId, messageParts, options) => {
      auth.requireAuth();
      const message = (Array.isArray(messageParts) ? messageParts.join(' ') : String(messageParts || '')).trim();
      if (!message) throw new QuoxError(`Give the test visitor a message: quox quoxchat simulate ${widgetId} "What time do you open on Saturday?"`, 2);
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('quoxchat.simulate.create', { orgId, widgetId });
      const body = { scope: 'cli_test', scenarios: [{ id: 'cli_test', name: 'CLI test message', category: 'general', severity: 'low', user_message: message }] };
      const data = await widgetCall(() => client.post(ep.path, { service: ep.service, body, timeout: 120000 }), { action: 'test that widget' });
      const r = Array.isArray(data?.results) ? data.results[0] : null;
      if (wantsJson(program, options)) { console.log(JSON.stringify(data, null, 2)); }
      const resp = (r && r.response) || {};
      const text = typeof resp.text === 'string' ? resp.text.trim() : '';
      const why = resp.error || r?.error || (r?.status === 'timed_out' ? 'timed out' : null) || (!r ? 'no result came back' : null);
      if (!r || r.infra_error || r.status === 'timed_out' || resp.error || !text) {
        throw new QuoxError(`The widget did not answer the test message${why ? ` (${why})` : ''}${text ? `; its fallback text was: "${text}"` : ''}.`, 1);
      }
      if (wantsJson(program, options)) return;
      console.log(`Visitor: ${message}`);
      console.log(`Widget:  ${text}`);
      const sources = (Array.isArray(resp.sources) ? resp.sources : []).map((s) => s && (s.name || s.title || s.source)).filter(Boolean);
      if (sources.length) console.log(`Sources: ${[...new Set(sources)].join('; ')}`);
      const tools = (Array.isArray(resp.tool_calls) ? resp.tool_calls : []).map((t) => t && (t.name || t.tool)).filter(Boolean);
      if (tools.length) console.log(`Tools:   ${tools.join(', ')}`);
    });

  quoxchat
    .command('settings')
    .description('Change widget settings that go live needs (the privacy policy link visitors see)')
    .argument('<widgetId>', 'widget ID')
    .option('--privacy-url <url>', 'the https link to your privacy policy, shown to visitors (go live requires it)')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      if (options.privacyUrl === undefined) {
        throw new QuoxError('Nothing to change. Set the privacy policy link with: quox quoxchat settings ' + widgetId + ' --privacy-url https://your-site/privacy', 2);
      }
      let u = null;
      try { u = new URL(String(options.privacyUrl)); } catch { u = null; }
      if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) {
        throw new QuoxError(`The privacy policy link must be a full http or https URL, like https://your-site/privacy (got ${JSON.stringify(String(options.privacyUrl))}).`, 2);
      }
      const ep = resolveEndpoint('quoxchat.widgets.update', { orgId, widgetId });
      const data = await widgetCall(
        () => client.patch(ep.path, { service: ep.service, body: { embed_config: { privacy_policy_url: u.href } } }),
        { action: 'change that widget' },
      );
      const widget = data?.widget || data || {};
      const json = program.opts().json || program.opts().output === 'json';
      if (json) { console.log(JSON.stringify(widget, null, 2)); return; }
      printSuccess(`Privacy policy link for "${widget.name || widgetId}" set to ${u.href}.`);
      console.log(`Next: check it can go live with: quox quoxchat readiness ${widgetId}`);
    });

  // QUOXCHAT-EMAIL P4 (quox#2301): bot protection (CAPTCHA #127) was dashboard-only. Same widget PATCH the Actions tab
  // sends: bot_protection inside embed_config (merged server-side), the secret top-level (write-only, encrypted at rest,
  // read back only as captcha_secret_set). The secret comes from stdin, never argv, and is never printed.
  quoxchat
    .command('bot-protection')
    .description('Show or set a widget\'s bot protection (captcha), which emailing a transcript to an address typed in chat requires')
    .argument('<widgetId>', 'widget ID')
    .addOption(new Option('--provider <provider>', 'captcha provider').choices(['turnstile', 'recaptcha_v3']))
    .option('--site-key <key>', 'the public site key from your captcha provider')
    .option('--secret-stdin', 'read the provider secret key from stdin (one line); it is stored encrypted and never shown')
    .option('--guard <guard>', 'which visitor messages need a passing captcha: side_effecting (default) or all')
    .option('--min-score <n>', 'reCAPTCHA v3 lowest passing score, 0 to 1 (default 0.5)')
    .option('--off', 'turn bot protection off (keeps the provider, site key and stored secret)')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const getEp = resolveEndpoint('quoxchat.widgets.get', { orgId, widgetId });
      const json = program.opts().json || program.opts().output === 'json';
      const setting = options.provider !== undefined || options.siteKey !== undefined || options.secretStdin
        || options.guard !== undefined || options.minScore !== undefined;
      if (options.off && setting) {
        throw new QuoxError('--off turns bot protection off and takes no other setting. Run it on its own, or drop --off to change the setting.', 2);
      }
      if (options.guard !== undefined && !['side_effecting', 'all'].includes(options.guard)) {
        throw new QuoxError(`--guard must be side_effecting or all (got ${JSON.stringify(String(options.guard))}).`, 2);
      }
      let minScore;
      if (options.minScore !== undefined) {
        minScore = Number(options.minScore);
        if (String(options.minScore).trim() === '' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) {
          throw new QuoxError(`--min-score must be a number from 0 to 1 (got ${JSON.stringify(String(options.minScore))}).`, 2);
        }
      }
      if (setting && options.siteKey !== undefined && !String(options.siteKey).trim()) {
        throw new QuoxError('--site-key cannot be empty.', 2);
      }

      const read = await widgetCall(() => client.get(getEp.path, { service: getEp.service }), { action: 'read that widget' });
      const widget = read?.widget || read || {};
      let cfg = widget.embed_config;
      if (!cfg || typeof cfg !== 'object') { try { cfg = JSON.parse(widget.embed_config_json || '{}'); } catch { cfg = {}; } }
      const current = (cfg && typeof cfg.bot_protection === 'object' && cfg.bot_protection) || {};
      const secretSet = widget.captcha_secret_set === true;

      if (!options.off && !setting) {
        const shown = { enabled: current.enabled === true, provider: current.provider || null, site_key: current.site_key || null, guard: current.guard || null, min_score: Number.isFinite(current.min_score) ? current.min_score : null, secret_set: secretSet };
        if (json) { console.log(JSON.stringify(shown, null, 2)); return; }
        console.log(`Bot protection for "${widget.name || widgetId}": ${shown.enabled ? 'on' : 'off'}`);
        if (shown.provider) console.log(`Provider:  ${shown.provider}`);
        if (shown.site_key) console.log(`Site key:  ${shown.site_key}`);
        if (shown.guard) console.log(`Guard:     ${shown.guard}`);
        if (shown.min_score !== null) console.log(`Min score: ${shown.min_score}`);
        console.log(`Secret:    ${secretSet ? 'set (never shown)' : 'not set'}`);
        if (!shown.enabled) console.log(`Turn it on with: quox quoxchat bot-protection ${widgetId} --provider turnstile --site-key <key> --secret-stdin < secret-file`);
        return;
      }

      let next;
      let secret;
      if (options.off) {
        next = { ...current, enabled: false };
      } else {
        const provider = options.provider || current.provider;
        if (!provider) throw new QuoxError('Name the captcha provider with --provider turnstile or --provider recaptcha_v3.', 2);
        const siteKey = options.siteKey !== undefined ? String(options.siteKey).trim() : current.site_key;
        if (!siteKey) throw new QuoxError('Give the public site key from your captcha provider with --site-key <key>.', 2);
        if (options.secretStdin) {
          secret = String(await readStdinText(ctx.stdin || process.stdin)).trim();
          if (!secret) throw new QuoxError('No secret key came in on stdin. Pipe the provider secret in, for example: --secret-stdin < secret-file', 2);
        } else if (!secretSet) {
          throw new QuoxError('This widget has no captcha secret stored, and bot protection on without one blocks every protected message. Give it with --secret-stdin < secret-file.', 2);
        } else if (current.provider && provider !== current.provider) {
          // The stored secret was made for the old provider: kept, it would fail every verification.
          throw new QuoxError(`The stored secret is for ${current.provider}, not ${provider}. Give the ${provider} secret with --secret-stdin < secret-file.`, 2);
        }
        next = {
          enabled: true,
          provider,
          site_key: siteKey,
          guard: options.guard || current.guard || 'side_effecting',
          min_score: minScore !== undefined ? minScore : (Number.isFinite(current.min_score) ? current.min_score : 0.5),
        };
      }
      const body = { embed_config: { bot_protection: next } };
      if (secret !== undefined) body.captcha_secret = secret;
      const ep = resolveEndpoint('quoxchat.widgets.update', { orgId, widgetId });
      const data = await widgetCall(
        () => client.patch(ep.path, { service: ep.service, body }),
        { action: 'change that widget' },
      );
      const saved = data?.widget || data || {};
      const savedSecret = saved.captcha_secret_set === true || (secret !== undefined) || secretSet;
      if (json) { console.log(JSON.stringify({ ...next, secret_set: savedSecret }, null, 2)); return; }
      if (next.enabled) {
        printSuccess(`Bot protection on for "${saved.name || widget.name || widgetId}": ${next.provider}, guard ${next.guard}, secret ${savedSecret ? 'set' : 'not set'}.`);
        console.log('The widget loads the captcha itself. Your captcha provider must allow the domains the widget runs on.');
      } else {
        printSuccess(`Bot protection off for "${saved.name || widget.name || widgetId}". Provider, site key and secret are kept.`);
      }
    });

  quoxchat
    .command('availability')
    .description('Show or set operator availability for a widget (QuoxChat Pro)')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it; setting --online/--offline needs the ID)')
    .option('--online', 'mark the human operator online')
    .option('--offline', 'mark the human operator offline')
    .action(async (widgetId, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);

      if (options.online && options.offline) {
        throw new Error('Use either --online or --offline, not both.');
      }

      let widget;
      if (options.online || options.offline) {
        const data = await client.patch(resolveEndpoint('quoxchat.widgets.update', { orgId, widgetId }).path, {
          service: resolveEndpoint('quoxchat.widgets.update', { orgId, widgetId }).service,
          body: { operator_online: Boolean(options.online) },
        });
        widget = data.widget || data;
        printSuccess(`Operator marked ${options.online ? 'online' : 'offline'}.`);
      } else {
        const found = await resolveWidget(client, orgId, widgetId);
        widget = found.widget;
        if (!found.fetched) {
          const ep = resolveEndpoint('quoxchat.widgets.get', { orgId, widgetId: found.id });
          const data = await client.get(ep.path, { service: ep.service });
          widget = data.widget || data;
        }
      }

      formatDetail(availabilityView(widget), {
        format: program.opts().output,
        title: 'QuoxChat Availability',
      });
    });

  quoxchat
    .command('conversations')
    .description('List conversations for a QuoxChat widget (live-support desk)')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .option('--status <status>', 'filter by conversation status (active, handed_off, closed)')
    .option('--waiting', 'show only conversations waiting on a human reply')
    .option('--include-test', 'also list simulation (sim_*) and test conversations')
    .action(async (widgetArg, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);

      const query = options.includeTest ? {} : { exclude_test: '1' };
      if (options.status) query.status = options.status;

      const ep = resolveEndpoint('quoxchat.conversations.list', { orgId, widgetId });
      const data = await client.get(ep.path, { service: ep.service, query });
      let rows = data.items || data.conversations || data || [];
      if (options.waiting) rows = rows.filter((row) => deskStatus(row) === 'waiting');

      formatOutput({
        columns: ['id', 'visitor', 'status', 'last_message_at', 'message_count'],
        headers: ['ID', 'Visitor', 'Status', 'Last message', 'Messages'],
        rows: rows.map((row) => ({
          id: row.id,
          visitor: visitorLabel(row),
          status: deskStatusLabel(row),
          last_message_at: row.last_message_at || row.started_at || '-',
          message_count: row.message_count ?? 0,
          last_message_error_outcome: row.last_message_error_outcome ?? null,
        })),
      }, { format: program.opts().output, emptyMessage: 'No conversations found.' });
    });

  quoxchat
    .command('transcript')
    .description('Print a conversation transcript in chronological order')
    .argument('<widgetId>', 'widget ID or exact name (as quox quoxchat widgets lists it)')
    .argument('<conversationId>', 'conversation ID')
    .option('--full', 'do not truncate long messages in table output (JSON output is never truncated)')
    .action(async (widgetArg, conversationId, cmdOpts = {}) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const { id: widgetId } = await resolveWidget(client, orgId, widgetArg);

      // Look up the visitor's display name from the conversation list (the
      // messages endpoint itself carries no visitor identity, only role +
      // sender_name for operator turns), mirroring LiveSupportView.jsx.
      const listEp = resolveEndpoint('quoxchat.conversations.list', { orgId, widgetId });
      const listData = await client.get(listEp.path, { service: listEp.service, query: { limit: 100 } });
      const listRows = listData.items || listData.conversations || listData || [];
      const conv = listRows.find((row) => row.id === conversationId);
      const visitorName = conv ? visitorLabel(conv) : 'Visitor';

      const msgEp = resolveEndpoint('quoxchat.conversations.messages.list', { orgId, widgetId, conversationId });
      const data = await client.get(msgEp.path, { service: msgEp.service });
      const messages = sortByCreatedAt(data.messages || data || []);

      formatOutput({
        columns: ['created_at', 'from', 'content'],
        headers: ['Time', 'From', 'Message'],
        rows: messages.map((m) => ({
          // Rows mix SQLite datetime('now') and ISO strings depending on the
          // writer; normalise to one readable local format.
          created_at: formatMessageTime(m.created_at),
          from: m.role === 'user' ? visitorName : m.role === 'operator' ? (m.sender_name || 'Operator') : 'AI assistant',
          content: m.content || '',
        })),
      }, { format: program.opts().output, full: cmdOpts.full === true, emptyMessage: 'No messages in this conversation yet.' });
    });

  quoxchat
    .command('reply')
    .description('Send an operator reply in a handed-off QuoxChat conversation')
    .argument('<widgetId>', 'widget ID')
    .argument('<conversationId>', 'conversation ID')
    .argument('<message...>', 'reply text')
    .action(async (widgetId, conversationId, messageParts) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const body = { body: messageParts.join(' ') };

      const ep = resolveEndpoint('quoxchat.conversations.reply.create', { orgId, widgetId, conversationId });
      try {
        const data = await client.post(ep.path, { service: ep.service, body });
        printSuccess(`Reply sent as ${data.sender_name || 'operator'}.`);
      } catch (err) {
        if (err.status === 409) {
          throw new Error(
            'This conversation is not handed off to a human operator yet. The visitor needs to request a human, or the AI needs to hand off, before a reply can be sent.'
          );
        }
        throw err;
      }
    });
}
