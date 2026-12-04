/**
 * QuoxPlan commands: roadmaps, streams, phases, plans, timeline
 * (STREAM_QUOXPLAN_PLAN.md, quoxcli parity gate P3b).
 *
 * Mirrors the standalone `quoxplan` CLI's verbs (quoxplan/cli)
 * one-for-one, but through the collector's governed proxy
 * (services/collector/server.js: /api/v1/quoxplan/* -> QuoxPlan server,
 * port 3107) instead of hitting the QuoxPlan server directly — same auth,
 * same profile, same --json/--insecure conventions as every other `quox`
 * command group. Mutations send actor: "quox-cli" (the standalone CLI sends
 * "cli") so the event log can tell the two clients apart.
 *
 * The render helpers (streamLine, renderStreamDetail, renderTimeline, etc.)
 * are adapted from the standalone CLI's lib/render/*.js — same visual
 * language (octahedron status glyphs per owner feedback 2026-07-25 point 5),
 * rebuilt on chalk instead of hand-rolled ANSI since chalk is already this
 * CLI's house convention.
 *
 * quox plan <subcommand> [options]
 */

import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, unlinkSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { printSuccess } from '../core/output.js';
import { events, printEvent, celebrate, line as glyphLine } from '../core/quoxglyph.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { QuoxApiError } from '../core/errors.js';
import {
  statusGlyph, STATUS_LEGEND, pad, truncate, idWidth, relativeAge, humanDate, termWidth,
  renderBrief, renderFocusCapped, diffBriefs, renderTicker, capNotes, capPlan, capNoteBody,
} from '../render/planBrief.js';

const VALID_LENSES = ['focus', 'tier', 'all'];
const VALID_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'COMPLETE', 'BLOCKED', 'DECISION_NEEDED'];

const ID_WIDTH = 18;
const NAME_WIDTH = 36;
const WEEK_WIDTH = 4; // characters of bar per week, timeline view

// ── glyphs ───────────────────────────────────────────────────────────────

// STATUS_GLYPH / statusGlyph live in ../render/planBrief.js (shared with the
// brief, focus and watch renderers). COMPLETE is ✔ there, distinct from BLOCKED ◆.

const PHASE_GLYPH = {
  TODO: { glyph: '□', color: chalk.dim },
  IN_PROGRESS: { glyph: '▨', color: chalk.yellow },
  DONE: { glyph: '■', color: chalk.green },
};

function phaseGlyph(status) {
  return PHASE_GLYPH[status] || { glyph: '□', color: chalk.dim };
}

// ── small text helpers ───────────────────────────────────────────────────
// Pad/truncate the PLAIN string before applying chalk color — chalk wraps
// the string in fixed-length escape sequences, so padding an already-colored
// string with padEnd/padStart would count the escape bytes as visible width
// and break column alignment.

// pad() and truncate() are imported from ../render/planBrief.js.

function wrapText(text, width) {
  const words = String(text || '').split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width) {
      lines.push(line.trim());
      line = w;
    } else {
      line = line ? line + ' ' + w : w;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

/** Light ANSI pass-through markdown: headings bold cyan, code dim. Not a real parser. */
function renderMarkdownLite(md) {
  if (!md) return '';
  const lines = String(md).split('\n');
  const out = [];
  let inFence = false;
  for (let line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(chalk.dim(line));
      continue;
    }
    if (inFence) {
      out.push(chalk.dim(line));
      continue;
    }
    if (/^(#{1,6})\s+(.*)$/.test(line)) {
      out.push(chalk.cyan.bold(line));
      continue;
    }
    line = line.replace(/`([^`]+)`/g, (_, code) => chalk.dim('`' + code + '`'));
    out.push(line);
  }
  return out.join('\n');
}

// ── render: roadmaps / stream lists ─────────────────────────────────────

function renderRoadmapsList(roadmaps) {
  const lines = [];
  for (const r of roadmaps) {
    lines.push('');
    lines.push(chalk.cyan.bold(`  ${r.id}`) + '  ' + r.name + (r.archived_at ? '  ' + chalk.yellow('archived') : ''));
    if (r.description) lines.push(chalk.dim(`    ${r.description}`));
    const counts = r.status_counts || {};
    const parts = Object.entries(counts).map(([status, n]) => {
      const g = statusGlyph(status);
      return g.color(`${g.glyph} ${n} ${status}`);
    });
    lines.push(`    ${r.stream_count} streams  ${parts.join('  ')}`);
  }
  return lines;
}

function renderSearchResults(data) {
  const results = data.results || [];
  if (results.length === 0) return [chalk.dim(`  No streams match "${data.q}".`)];
  const lines = [''];
  const idW = idWidth(results);
  for (const r of results) {
    const g = statusGlyph(r.status);
    const where = [...new Set((r.matches || []).map((m) => m.where))].join(', ');
    const first = (r.matches || []).find((m) => m.snippet) || {};
    lines.push(
      `  ${g.color(g.glyph)} ${chalk.cyan(pad(truncate(r.id, idW), idW))} ${pad(truncate(r.name, NAME_WIDTH), NAME_WIDTH)} `
      + `${pad(r.status, 15)} ${pad(where, 18)} ${chalk.dim(truncate(first.snippet || '', 60))}`
    );
  }
  lines.push('', chalk.dim(`  ${results.length} stream${results.length === 1 ? '' : 's'} matched "${data.q}"`));
  return lines;
}

function streamLine(s, { indent = 0, showReasons = false, idW = ID_WIDTH } = {}) {
  const prefix = indent > 0 ? '  '.repeat(indent) + '└ ' : '  ';
  const g = statusGlyph(s.status);
  // Substream rows are shifted right by their prefix, so shrink their id pad
  // by the same amount to keep the name column aligned with top-level rows.
  const idPlain = pad(s.id, Math.max(0, idW - (prefix.length - 2)));
  const idStr = indent > 0 ? chalk.dim(idPlain) : chalk.cyan(idPlain);
  const nameStr = pad(truncate(s.name, NAME_WIDTH - 1), NAME_WIDTH);
  const tierStr = chalk.dim(`T${s.tier}`);
  const reasons =
    showReasons && s.focus_reasons && s.focus_reasons.length
      ? ' ' + chalk.magenta(`[${s.focus_reasons.join(',')}]`)
      : '';
  return `${prefix}${g.color.bold(g.glyph)} ${idStr} ${nameStr} ${tierStr}${reasons}`;
}

function streamAndSubstreams(s, opts) {
  const lines = [streamLine(s, opts)];
  for (const sub of s.substreams || []) {
    lines.push(streamLine(sub, { ...opts, indent: (opts.indent || 0) + 1 }));
  }
  return lines;
}

/** Id column width for a stream list: widest id plus its substream indent, never below the old 18. */
function listIdWidth(tops) {
  let w = ID_WIDTH;
  for (const s of tops) {
    w = Math.max(w, String(s.id).length);
    for (const sub of s.substreams || []) w = Math.max(w, String(sub.id).length + 2);
  }
  return w;
}

/** lens: 'tier' | 'focus' | 'all' — matches the API's `streams` payload shape for that lens. */
function renderStreamList(payload, { lens = 'tier' } = {}) {
  const lines = [];
  const streams = (payload && payload.streams) || [];
  const idW = listIdWidth(lens === 'tier' ? streams.flatMap((g) => g.streams || []) : streams);

  if (lens === 'tier') {
    if (streams.length === 0) {
      lines.push(chalk.dim('  (no streams)'));
      return lines;
    }
    for (const group of streams) {
      lines.push('');
      lines.push(chalk.cyan.bold(`  TIER ${group.tier}`));
      for (const s of group.streams) {
        lines.push(...streamAndSubstreams(s, { indent: 0, idW }));
      }
    }
    return lines;
  }

  // 'focus' and 'all' are both flat arrays (already nested with substreams).
  if (streams.length === 0) {
    lines.push(chalk.dim(lens === 'focus' ? '  Nothing needs attention right now.' : '  (no streams)'));
    return lines;
  }
  for (const s of streams) {
    lines.push(...streamAndSubstreams(s, { indent: 0, showReasons: lens === 'focus', idW }));
  }
  return lines;
}

/** Honest count of what was printed, plus a one-line glyph legend (the list itself prints glyphs only). */
function renderListFooter(payload, lens) {
  const streams = (payload && payload.streams) || [];
  if (streams.length === 0) return [];
  const tiers = lens === 'tier' ? streams : null;
  const top = tiers ? tiers.flatMap((g) => g.streams || []) : streams;
  const subs = top.reduce((n, s) => n + (s.substreams || []).length, 0);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const count = `${plural(top.length, 'stream')}${subs ? ` + ${plural(subs, 'substream')}` : ''}${tiers ? ` in ${plural(tiers.length, 'tier')}` : ''}`;
  return [
    '',
    chalk.dim(`  ${count}`),
    chalk.dim(`  ${STATUS_LEGEND}  └ substream`),
  ];
}

// ── render: stream detail ───────────────────────────────────────────────

function renderStreamDetail(detail, { full = false, now = Date.now() } = {}) {
  const { stream, phases = [], plan, notes = [], depends_on: dependsOn = [], dependents = [] } = detail;
  const lines = [];
  const g = statusGlyph(stream.status);

  lines.push('');
  lines.push(chalk.cyan.bold(`  ${stream.id}`) + '  ' + chalk.bold(stream.name));
  lines.push(
    `  ${g.color.bold(g.glyph)} ${g.color(stream.status)}` +
      `  ${chalk.dim(`tier ${stream.tier}`)}  ${chalk.dim(`#${stream.priority}`)}` +
      (stream.effort ? `  ${chalk.dim(stream.effort)}` : '')
  );
  if (stream.tags && stream.tags.length) {
    lines.push('  ' + stream.tags.map((t) => chalk.dim(`[${t}]`)).join(' '));
  }
  lines.push('');
  for (const line of wrapText(stream.summary, 78)) lines.push(`  ${line}`);

  if (phases.length) {
    lines.push('');
    lines.push(chalk.cyan.bold('  Phases'));
    for (const p of phases) {
      const pg = phaseGlyph(p.status);
      lines.push(`    ${pg.color(pg.glyph)} ${pad(`${p.seq}.`, 4)}${p.title}`);
    }
  }

  if (dependsOn.length || dependents.length) {
    lines.push('');
    lines.push(chalk.cyan.bold('  Dependencies'));
    if (dependsOn.length) {
      lines.push(
        '    depends on: ' +
          dependsOn
            .map((d) => `${chalk.cyan(d.id)} ${statusGlyph(d.status).color(`(${d.status})`)}`)
            .join(', ')
      );
    }
    if (dependents.length) {
      lines.push(
        '    blocks: ' +
          dependents
            .map((d) => `${chalk.cyan(d.id)} ${statusGlyph(d.status).color(`(${d.status})`)}`)
            .join(', ')
      );
    }
  }

  if (plan && plan.body) {
    const { body, hidden } = capPlan(plan.body, { full });
    lines.push('');
    lines.push(chalk.cyan.bold(`  Plan (v${plan.version})`));
    lines.push('');
    lines.push(renderMarkdownLite(body));
    if (hidden) lines.push(chalk.dim(`  +${hidden} more lines, --full to print the whole plan`));
  }

  if (notes.length) {
    const { notes: shown, hidden } = capNotes(notes, { full });
    lines.push('');
    lines.push(chalk.cyan.bold('  Notes') + chalk.dim(full ? `  ${notes.length}, newest first` : `  newest ${shown.length} of ${notes.length}`));
    for (const n of shown) {
      const stamp = `${String(n.created_at || '').slice(0, 10)} ${relativeAge(n.created_at, now).padStart(3)}`;
      lines.push(`    ${chalk.dim(stamp)}  ${n.author ? chalk.dim(`(${n.author}) `) : ''}${capNoteBody(n.body, { full })}`);
    }
    if (hidden) lines.push(chalk.dim(`    +${hidden} older notes, --full to print every note`));
  }

  lines.push('');
  return lines;
}

// ── render: timeline (ASCII Gantt) ──────────────────────────────────────

function barColor(status) {
  if (status === 'COMPLETE') return chalk.dim;
  if (status === 'BLOCKED') return chalk.red;
  if (status === 'IN_PROGRESS') return chalk.yellow;
  if (status === 'DECISION_NEEDED') return chalk.magenta;
  return chalk.white;
}

function barChar(status) {
  return status === 'BLOCKED' ? '▒' : '█';
}

function weekHeader(totalWeeks) {
  const cells = [];
  for (let w = 1; w <= totalWeeks; w++) cells.push(pad(`W${w}`, WEEK_WIDTH));
  return ' '.repeat(ID_WIDTH + 1 + NAME_WIDTH + 1) + cells.join('');
}

function renderTimelineRow(stream, totalWeeks) {
  const totalCols = totalWeeks * WEEK_WIDTH;
  const startCol = Math.max(0, Math.round((stream.start_offset_days / 7) * WEEK_WIDTH));
  const rawEndCol = Math.round((stream.end_offset_days / 7) * WEEK_WIDTH);
  const endCol = Math.min(totalCols, Math.max(startCol + 1, rawEndCol));
  const width = Math.max(1, endCol - startCol);

  const ch = barChar(stream.status);
  const color = barColor(stream.status);
  const bar = stream.on_critical_path ? color.bold(ch.repeat(width)) : color(ch.repeat(width));

  const idStr = chalk.cyan(pad(stream.id, ID_WIDTH));
  const nameStr = pad(truncate(stream.name, NAME_WIDTH - 1), NAME_WIDTH);

  let suffix = '';
  if (stream.error) {
    suffix = ' ' + chalk.red.bold('cyclic dependency');
  } else if (stream.status === 'BLOCKED' && stream.blocked_by && stream.blocked_by.length) {
    suffix = ' ' + chalk.red(`blocked by ${stream.blocked_by.join(', ')}`);
  }

  return `${idStr} ${nameStr} ${' '.repeat(startCol)}${bar}${suffix}`;
}

/**
 * timeline: array of stream schedule entries (getTimeline() domain fn shape).
 * opts.weeks: force the number of week columns (default: derived from the
 * longest schedule, minimum 1). opts.title: optional heading (roadmap id).
 */
function renderTimeline(timeline, opts = {}) {
  const lines = [];
  if (opts.title) {
    lines.push(chalk.cyan.bold(`  ${opts.title}`));
    lines.push('');
  }
  if (!timeline || timeline.length === 0) {
    lines.push(chalk.dim('  (no streams to schedule)'));
    return lines;
  }

  const maxEnd = timeline.reduce((m, s) => Math.max(m, s.end_offset_days || 0), 0);
  const totalWeeks = opts.weeks || Math.max(1, Math.ceil(maxEnd / 7));

  lines.push(chalk.dim(weekHeader(totalWeeks)));

  const sorted = [...timeline].sort((a, b) => {
    const laneDiff = (a.lane ?? 0) - (b.lane ?? 0);
    if (laneDiff !== 0) return laneDiff;
    const startDiff = (a.start_offset_days ?? 0) - (b.start_offset_days ?? 0);
    if (startDiff !== 0) return startDiff;
    return a.id.localeCompare(b.id);
  });

  for (const s of sorted) lines.push(renderTimelineRow(s, totalWeeks));

  lines.push('');
  lines.push(
    chalk.dim('  Legend: ') +
      chalk.cyan.bold('███') +
      chalk.dim(' critical path  ') +
      chalk.yellow('███') +
      chalk.dim(' in progress  ') +
      chalk.dim('███') +
      chalk.dim(' complete  ') +
      chalk.red('▒▒▒') +
      chalk.dim(' blocked')
  );

  return lines;
}

// ── render: follow-ups (server: action items) ───────────────────────────
// Named "follow-ups" in the CLI (owner 2026-11-08) so they do not collide with
// the Action Tracker's `quox actions`; the server routes stay /action-items.
// The legacy hidden `plan actions` / `plan action ...` aliases keep the old
// "action item" wording. Rows from quoxplan/server/src/api/actionItems.js (rowToActionItem, plus
// stream_name/stream_status on the roadmap-wide list). kind 'manual' was
// added by a person; 'blocked'/'decision' were raised automatically when the
// stream entered BLOCKED / DECISION_NEEDED, and close when it leaves.

const VALID_ACTION_STATUSES = ['OPEN', 'DONE', 'CANCELLED'];

const ACTION_STATUS_COLOR = {
  OPEN: chalk.yellow,
  DONE: chalk.green,
  CANCELLED: chalk.dim,
};

function actionKindLabel(kind) {
  return kind === 'manual' || !kind ? 'manual' : `auto ${kind}`;
}

// Wording for the two verb families: `followups` (current) and the hidden
// legacy `actions` alias. Only labels differ; routes and payloads are shared.
const FOLLOWUP_NOUN = { one: 'follow-up', many: 'follow-ups', a: 'a follow-up' };
const LEGACY_ACTION_NOUN = { one: 'action item', many: 'action items', a: 'an action item', idLabel: 'action', glyph: 'action' };

function renderActionItems(items, { now = Date.now(), status = null, noun = LEGACY_ACTION_NOUN } = {}) {
  const list = items || [];
  if (list.length === 0) {
    return [chalk.dim(`  No ${status ? `${status} ` : ''}${noun.many}.`)];
  }
  const idW = idWidth(list.map((a) => `#${a.id}`), { min: 3 });
  const streamW = idWidth(list.map((a) => a.stream_id), { min: 8 });
  const kindW = Math.max(...list.map((a) => actionKindLabel(a.kind).length));
  const lines = [''];
  for (const a of list) {
    const color = ACTION_STATUS_COLOR[a.status] || chalk.white;
    const kind = actionKindLabel(a.kind);
    const kindStr = a.kind === 'manual' ? chalk.dim(pad(kind, kindW)) : chalk.magenta(pad(kind, kindW));
    const age = relativeAge(a.created_at, now).padStart(3);
    const due = a.due_at ? '  ' + chalk.yellow(`due ${String(a.due_at).slice(0, 10)}`) : '';
    lines.push(
      `  ${chalk.cyan(pad(`#${a.id}`, idW))} ${color(pad(a.status, 9))} ${kindStr} `
      + `${chalk.cyan(pad(truncate(a.stream_id, streamW), streamW))} ${chalk.dim(age)}  ${truncate(a.title, 60)}${due}`
    );
  }
  const counts = VALID_ACTION_STATUSES
    .map((s) => [s, list.filter((a) => a.status === s).length])
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`);
  lines.push('', chalk.dim(`  ${list.length} ${list.length === 1 ? noun.one : noun.many}  (${counts.join(', ')})`));
  return lines;
}

// ── render: stats / completed ────────────────────────────────────────────
// Fed by GET /roadmaps/:id/export (the same STRATEGIC_ROADMAP.json-shaped
// doc the retired roadmap-cli used to read from disk). Adapted from the
// standalone quoxplan CLI's lib/render/stats.js and completed.js, rebuilt
// on chalk per this file's house convention.

function progressBar(done, total) {
  if (total <= 0) return '';
  const width = 20;
  const filled = Math.round((done / total) * width);
  const pct = Math.round((done / total) * 100);
  const color = pct >= 80 ? chalk.green : pct >= 40 ? chalk.yellow : chalk.dim;
  return color('█'.repeat(filled)) + chalk.dim('░'.repeat(width - filled)) + chalk.dim(` ${pct}%`);
}

function renderStats(doc) {
  const streams = doc.streams || [];
  const completed = doc.completed || [];

  const inProgress = streams.filter((s) => s.status === 'IN_PROGRESS').length;
  const notStarted = streams.filter((s) => s.status === 'NOT_STARTED').length;
  const blocked = streams.filter((s) => s.status === 'BLOCKED').length;
  const decisions = streams.filter((s) => s.status === 'DECISION_NEEDED').length;

  const totalPhases = streams.reduce((a, s) => a + (s.phases_total || 0), 0);
  const donePhases = streams.reduce((a, s) => a + (s.phases_done || 0), 0);
  const totalTests = completed.reduce((a, s) => a + (s.tests || 0), 0);

  const lines = [];
  lines.push('');
  lines.push(chalk.cyan.bold('  ROADMAP STATISTICS') + (doc.updated ? '  ' + chalk.dim(`updated ${humanDate(doc.updated)}`) : ''));
  lines.push('  ' + '-'.repeat(50));
  lines.push(`  ${chalk.green('✓ Completed')}        ${completed.length} streams`);
  lines.push(`  ${chalk.yellow('● In progress')}      ${inProgress} streams`);
  lines.push(`  ${chalk.dim('○ Not started')}      ${notStarted} streams`);
  if (blocked) lines.push(`  ${chalk.red('✗ Blocked')}          ${blocked} streams`);
  if (decisions) lines.push(`  ${chalk.magenta('? Needs decision')}   ${decisions} streams`);
  lines.push('');
  // Label the scope: the export's `streams` are OPEN streams only (completed
  // ones are in `completed`), so this differs from the brief's all-streams
  // phase line. Unlabelled, the two read as a contradiction.
  lines.push(
    `  Phase progress (open streams)  ${progressBar(donePhases, totalPhases || 1)} ${chalk.dim(`(${donePhases}/${totalPhases})`)}`
  );
  // An all-streams line only when the completed rows carry phase counts;
  // otherwise it would silently equal the open-streams number.
  if (completed.length && completed.every((s) => Number.isFinite(s.phases_total))) {
    const allTotal = totalPhases + completed.reduce((a, s) => a + (s.phases_total || 0), 0);
    const allDone = donePhases + completed.reduce((a, s) => a + (s.phases_done || 0), 0);
    lines.push(
      `  Phase progress (all streams)   ${progressBar(allDone, allTotal || 1)} ${chalk.dim(`(${allDone}/${allTotal})`)}`
    );
  }
  lines.push(`  Tests shipped    ${totalTests} ${chalk.dim('(completed streams)')}`);
  lines.push('');
  return lines;
}

function renderCompletedList(completed) {
  const lines = [];
  const list = completed || [];
  lines.push('');
  lines.push(chalk.cyan.bold(`  COMPLETED STREAMS (${list.length})`));
  lines.push('  ' + '-'.repeat(60));
  if (list.length === 0) {
    lines.push(chalk.dim('  (none yet)'));
    lines.push('');
    return lines;
  }
  const sorted = [...list].sort((a, b) => String(b.completed).localeCompare(String(a.completed)));
  for (const s of sorted) {
    const tests = s.tests ? chalk.dim(` (${s.tests} tests)`) : '';
    const completedDate = s.completed || chalk.dim('unknown date');
    lines.push(`  ${chalk.green('[DONE]')} ${pad(s.id, 12)} ${pad(s.name, 35)} ${completedDate}${tests}`);
  }
  lines.push('');
  return lines;
}

// ── helpers ──────────────────────────────────────────────────────────────

/**
 * Name the active org from what the CLI profile already stores (no network),
 * so an empty or 404 answer reads as "wrong org?" and not as data loss
 * (quox#751). Honours a --org override.
 */
function describeActiveOrg(auth, program) {
  let stored = null;
  try { stored = typeof auth.getTokens === 'function' ? auth.getTokens() : null; } catch { stored = null; }
  let override = null;
  try { override = program?.opts?.().org || null; } catch { override = null; }
  const id = override || stored?.org_id || null;
  const name = override ? null : (stored?.org_name || null);
  const slug = override ? null : (stored?.org_slug || null);
  const ident = slug || id;
  if (name && ident && name !== ident) return `${name} (${ident})`;
  return name || ident || 'unknown';
}

/** Default roadmap = first from GET /roadmaps (server orders by name). */
async function resolveRoadmapId(client, explicit, orgLabel) {
  if (explicit) return explicit;
  const ep = resolveEndpoint('quoxplan.roadmaps.list');
  const data = await client.get(ep.path, { service: ep.service });
  const roadmaps = data.roadmaps || [];
  if (roadmaps.length === 0) {
    throw new Error(
      `No roadmaps in org ${orgLabel || 'unknown'}. Roadmaps may exist in another org you belong to; `
      + 'switch with `quox org switch <org>`.'
    );
  }
  return roadmaps[0].id;
}

const BRIEF_TOP = { def: 7, min: 1, max: 25 };
const BRIEF_DAYS = { def: 7, min: 1, max: 60 };
const WATCH_INTERVAL = { def: 30, min: 5 };

function intInRange(raw, { def, min, max }, flag) {
  if (raw === undefined || raw === null) return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    throw new Error(`invalid ${flag} "${raw}" (expected a whole number ${max !== undefined ? `from ${min} to ${max}` : `of at least ${min}`})`);
  }
  return n;
}

/**
 * GET the roadmap brief. A 404 means either the roadmap is missing (server
 * says "roadmap not found") or the QuoxPlan server predates the brief
 * endpoint (generic "not found"); both get a plain sentence, not a stack.
 */
async function fetchBrief(client, roadmapId, { top, days }, orgLabel) {
  const ep = resolveEndpoint('quoxplan.roadmap.brief.get', { roadmapId });
  try {
    return await client.get(ep.path, { service: ep.service, query: { top, days } });
  } catch (err) {
    if (err instanceof QuoxApiError && err.status === 404) {
      const said = String(err.body?.error || err.code || err.message || '');
      if (/roadmap not found/i.test(said)) {
        throw new QuoxApiError(404, err.code, `Roadmap ${roadmapId} not found in org ${orgLabel}. It may exist in another org you belong to; switch with \`quox org switch <org>\`.`, err.detail, err.body);
      }
      throw new QuoxApiError(404, 'brief_unavailable', 'this QuoxPlan server does not have the brief endpoint yet, update QuoxPlan. Meanwhile `quox plan focus` and `quox plan stats` still work.', err.detail, err.body);
    }
    throw err;
  }
}

/**
 * --scope / --dev-server filters, sent only when given so an unfiltered call
 * is byte-identical to before. scope = a division/department name (matched
 * against a stream's assignee_scope); dev_server = a governed dev-server host
 * id (streams tagged for that host, parents kept when a substream matches).
 */
function filterQuery(options, { devServer = true } = {}) {
  const q = {};
  if (options.scope) q.scope = options.scope;
  if (devServer && options.devServer) q.dev_server = options.devServer;
  return q;
}

function filterLabel(options) {
  const parts = [];
  if (options.scope) parts.push(`scope: ${options.scope}`);
  if (options.devServer) parts.push(`dev server: ${options.devServer}`);
  return parts.length ? `, ${parts.join(', ')}` : '';
}

const SCOPE_HELP = 'only streams in this division or department scope (the name, as in the dashboard scope filter)';
const DEV_SERVER_HELP = 'only streams tagged for this governed dev server (host id)';

function parseActionId(raw, noun = LEGACY_ACTION_NOUN) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${noun.idLabel || noun.one} id must be a positive whole number, got "${raw}"`);
  return n;
}

function parseActionStatus(raw, flag) {
  const status = String(raw || '').toUpperCase();
  if (!VALID_ACTION_STATUSES.includes(status)) {
    throw new Error(`invalid ${flag ? `${flag} ` : 'status '}"${raw}" (expected ${VALID_ACTION_STATUSES.join(', ')})`);
  }
  return status;
}

/**
 * PATCH one follow-up's (server: action item's) status. Module-level (not a
 * closure in the registrar) so cli/scripts/export-leaf-methods.mjs sees the
 * PATCH and the chat policy classes `followup done` / `followup status` (and
 * the hidden legacy `action done` / `action status`) as writes.
 */
async function setActionStatus(client, program, actionIdArg, status, noun = LEGACY_ACTION_NOUN) {
  const actionId = parseActionId(actionIdArg, noun);
  const ep = resolveEndpoint('quoxplan.actionItem.update', { actionId });
  const data = await client.patch(ep.path, { service: ep.service, body: { status, actor: 'quox-cli' } });
  if (isJsonOutput(program)) return printJson(data);
  printEvent(glyphLine('quoxplan', `${noun.glyph || noun.one} status`, { result: `#${data.id} ${data.stream_id} -> ${data.status}`, status: 'ok' }));
}

function printJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

function isJsonOutput(program) {
  return program.opts().output === 'json';
}

// `quox plan update` field coercion — mirrors the standalone quoxplan CLI's
// update.js: numeric fields parse as Number, array fields accept either a
// JSON array literal or a comma-separated list.
const UPDATE_NUM_FIELDS = ['tier', 'effort_days'];
const UPDATE_ARRAY_FIELDS = ['tags', 'depends_on'];

function coerceUpdateValue(field, value) {
  if (UPDATE_NUM_FIELDS.includes(field)) return Number(value);
  if (UPDATE_ARRAY_FIELDS.includes(field)) {
    try {
      return JSON.parse(value);
    } catch {
      return value.split(',').map((v) => v.trim());
    }
  }
  return value;
}

// ── registration ─────────────────────────────────────────────────────────

async function readProcessStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c))).toString('utf8');
}

export function registerPlanCommands(program, ctx) {
  const { client, auth } = ctx;
  const readStdin = ctx.readStdin || readProcessStdin;

  const plan = program
    .command('plan')
    .description('QuoxPlan: roadmaps, streams, phases, plans, timeline (governed proxy to the QuoxPlan server)');

  // ── roadmaps ─────────────────────────────────────────────────────────

  plan
    .command('roadmaps')
    .description('List roadmaps with status counts (archived roadmaps hidden unless --archived)')
    .option('--archived', 'include archived roadmaps (marked "archived")')
    .action(async (options = {}) => {
      auth.requireAuth();
      const ep = resolveEndpoint('quoxplan.roadmaps.list');
      const data = options.archived
        ? await client.get(ep.path, { service: ep.service, query: { include_archived: '1' } })
        : await client.get(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      console.log(renderRoadmapsList(data.roadmaps || []).join('\n'));
    });

  // ── roadmap (create) ─────────────────────────────────────────────────
  // Roadmap-create primitive (ONBOARD step 0). The plural `plan roadmaps`
  // above lists; this singular `plan roadmap create` makes one. Reused by the
  // `quox onboard` wizard to give a fresh tenant its own roadmap, but a
  // standalone verb in its own right so nothing has to shell out to onboard.
  const roadmap = plan
    .command('roadmap')
    .description('Roadmap-level operations (create, archive, unarchive a roadmap)');

  roadmap
    .command('create')
    .description('Create a roadmap (POST to the governed QuoxPlan proxy)')
    // NOT requiredOption: --org shadows the root program's global --org <slug>
    // (bin/quox.js). Commander's mandatory-option check runs BEFORE the
    // mergeShadowedGlobals preAction hook, so a requiredOption here fires
    // "required option '--org' not specified" even when the user supplied it.
    // Same defect as quox#457 on fleet rehome-agent; the action validates it
    // below instead. See lib/core/global-flags.js.
    .option('--org <orgId>', 'org that owns the roadmap')
    .requiredOption('--id <roadmapId>', 'roadmap id (stable, e.g. the tenant slug)')
    .requiredOption('--title <title>', 'human-readable roadmap title')
    .option('--description <text>', 'roadmap description')
    .action(async (options) => {
      auth.requireAuth();
      // --org can arrive on the subcommand (merged by the preAction hook) or,
      // when shadowed, on the root. Read both before deciding it is missing.
      const orgId = String(options.org || program.opts().org || '').trim();
      if (!orgId) {
        throw new Error(
          'Missing --org <orgId>. Usage: quox plan roadmap create --org <orgId> --id <roadmapId> --title <title>'
        );
      }
      const body = {
        org_id: orgId,
        id: options.id,
        name: options.title,
        actor: 'quox-cli',
      };
      if (options.description) body.description = options.description;
      const ep = resolveEndpoint('quoxplan.roadmaps.create');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      const created = data.roadmap || data;
      printSuccess(`Created roadmap ${created.id || options.id} for org ${orgId}`);
    });

  // QUOXPLAN-TERMINAL (gripe quoxai/quox#1586): archive hides a finished
  // roadmap from `plan roadmaps` and `plan search` and freezes its streams
  // (writes answer 409); its history stays readable by id. Not delete.
  for (const [verb, endpointKey, done, help] of [
    ['archive', 'quoxplan.roadmap.archive', 'Archived', 'Archive a roadmap: hide it from lists and search, refuse writes to its streams (history stays readable by id)'],
    ['unarchive', 'quoxplan.roadmap.unarchive', 'Unarchived', 'Unarchive a roadmap: back in lists and search, writes allowed again'],
  ]) {
    roadmap
      .command(`${verb} <roadmapId>`)
      .description(help)
      .action(async (roadmapId) => {
        auth.requireAuth();
        const ep = resolveEndpoint(endpointKey, { roadmapId });
        const data = await client.post(ep.path, { service: ep.service, body: { actor: 'quox-cli' } });
        if (isJsonOutput(program)) return printJson(data);
        printSuccess(`${done} roadmap ${data.id || roadmapId}`);
      });
  }

  // ── search ───────────────────────────────────────────────────────────

  plan
    .command('search <text...>')
    .description('Search streams by text (id, name, notes, plan, phase titles)')
    .option('--roadmap <id>', 'limit to one roadmap')
    .option('--status <status>', `limit to one status (${VALID_STATUSES.join(', ')})`)
    .action(async (textParts, options) => {
      auth.requireAuth();
      if (options.status && !VALID_STATUSES.includes(options.status)) {
        throw new Error(`invalid --status "${options.status}" (expected ${VALID_STATUSES.join(', ')})`);
      }
      const query = { q: textParts.join(' ') };
      if (options.roadmap) query.roadmap = options.roadmap;
      if (options.status) query.status = options.status;
      const ep = resolveEndpoint('quoxplan.search');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (isJsonOutput(program)) return printJson(data);
      console.log(renderSearchResults(data).join('\n'));
    });

  // ── list ─────────────────────────────────────────────────────────────

  plan
    .command('list [roadmap]')
    .description('Tier-grouped stream list (default roadmap: first by name)')
    .option('--lens <lens>', 'focus | tier | all', 'tier')
    .option('--scope <scope>', SCOPE_HELP)
    .option('--dev-server <hostId>', DEV_SERVER_HELP)
    .action(async (roadmapArg, options) => {
      auth.requireAuth();
      if (!VALID_LENSES.includes(options.lens)) {
        throw new Error(`invalid --lens "${options.lens}" (expected focus, tier, or all)`);
      }
      const roadmapId = await resolveRoadmapId(client, roadmapArg, describeActiveOrg(auth, program));
      const ep = resolveEndpoint('quoxplan.roadmap.streams.list', { roadmapId });
      const data = await client.get(ep.path, { service: ep.service, query: { lens: options.lens, ...filterQuery(options) } });
      if (isJsonOutput(program)) return printJson(data);
      console.log(`\n  ${roadmapId}  (lens: ${options.lens}${filterLabel(options)})`);
      console.log(renderStreamList(data, { lens: options.lens }).join('\n'));
      console.log(renderListFooter(data, options.lens).join('\n'));
    });

  // ── focus ────────────────────────────────────────────────────────────

  plan
    .command('focus [roadmap]')
    .description('What matters now: everything blocked or waiting on a decision, the top 12 in flight, and a stale count (--all for the full focus list)')
    .option('--all', 'print the full focus list (every P0, blocked, decision, in-flight and stale stream)')
    .option('--scope <scope>', SCOPE_HELP)
    .option('--dev-server <hostId>', DEV_SERVER_HELP)
    .action(async (roadmapArg, options) => {
      auth.requireAuth();
      const roadmapId = await resolveRoadmapId(client, roadmapArg, describeActiveOrg(auth, program));
      const ep = resolveEndpoint('quoxplan.roadmap.streams.list', { roadmapId });
      const data = await client.get(ep.path, { service: ep.service, query: { lens: 'focus', ...filterQuery(options) } });
      if (isJsonOutput(program)) return printJson(data);
      if (options.all) {
        console.log(`\n  ${roadmapId}  (focus, all${filterLabel(options)})`);
        console.log(renderStreamList(data, { lens: 'focus' }).join('\n'));
        console.log(renderListFooter(data, 'focus').join('\n'));
        return;
      }
      console.log('');
      if (filterLabel(options)) console.log(chalk.dim(`  filtered by ${filterLabel(options).slice(2)}`));
      console.log(renderFocusCapped(data, { roadmapId, width: termWidth() }).join('\n'));
    });

  // ── brief ────────────────────────────────────────────────────────────
  // One screen: what to work on, what needs you, what moved, what is stale.
  // Fed by the server's brief computation so CLI and chat give one answer.

  const runBrief = async (roadmapArg, options = {}) => {
    auth.requireAuth();
    const top = intInRange(options.top, BRIEF_TOP, '--top');
    const days = intInRange(options.days, BRIEF_DAYS, '--days');
    const orgLabel = describeActiveOrg(auth, program);
    const roadmapId = await resolveRoadmapId(client, roadmapArg, orgLabel);
    const data = await fetchBrief(client, roadmapId, { top, days }, orgLabel);
    if (isJsonOutput(program)) return printJson(data);
    console.log('');
    console.log(renderBrief(data, { width: termWidth(), top, days }).join('\n'));
  };

  plan
    .command('brief [roadmap]')
    .description('One-screen roadmap brief: top priorities, what needs you, what to unblock, what moved, what is stale')
    .option('--top <n>', `how many top priorities to show (${BRIEF_TOP.min} to ${BRIEF_TOP.max}, default ${BRIEF_TOP.def})`)
    .option('--days <d>', `window for "moved" in days (${BRIEF_DAYS.min} to ${BRIEF_DAYS.max}, default ${BRIEF_DAYS.def})`)
    .action(runBrief);

  // Bare `quox plan` prints the brief for the default roadmap.
  plan
    .allowExcessArguments(true)
    .action(async (_opts, cmd) => {
      const extra = (cmd && cmd.args) || [];
      if (extra.length) {
        throw new Error(`unknown command 'plan ${extra[0]}'. See \`quox plan --help\`.`);
      }
      await runBrief(undefined, {});
    });

  // ── watch ────────────────────────────────────────────────────────────

  plan
    .command('watch [roadmap]')
    .description('Live board: redraws the brief every interval and ticks off changes since you started watching (Ctrl-C exits)')
    .option('--interval <sec>', `seconds between refreshes (at least ${WATCH_INTERVAL.min}, default ${WATCH_INTERVAL.def})`)
    .option('--top <n>', `how many top priorities to show (default ${BRIEF_TOP.def})`)
    .option('--days <d>', `window for "moved" in days (default ${BRIEF_DAYS.def})`)
    .action(async (roadmapArg, options) => {
      auth.requireAuth();
      const interval = intInRange(options.interval, WATCH_INTERVAL, '--interval');
      const top = intInRange(options.top, BRIEF_TOP, '--top');
      const days = intInRange(options.days, BRIEF_DAYS, '--days');
      const orgLabel = describeActiveOrg(auth, program);
      const roadmapId = await resolveRoadmapId(client, roadmapArg, orgLabel);
      const first = await fetchBrief(client, roadmapId, { top, days }, orgLabel);

      if (isJsonOutput(program) || !process.stdout.isTTY) {
        if (isJsonOutput(program)) printJson(first);
        else {
          console.log('');
          console.log(renderBrief(first, { width: termWidth(), top, days }).join('\n'));
          console.log(chalk.dim('\n  stdout is not a terminal, so this printed one brief instead of a live board.'));
        }
        return;
      }

      const since = new Date().toISOString();
      const seen = [];
      let prev = first;
      let lastError = null;
      let stopped = false;
      let wake = null;
      const draw = () => {
        const width = termWidth();
        const out = [
          ...renderBrief(prev, { width, top, days }),
          ...renderTicker(seen, { since, width }),
        ];
        if (lastError) out.push(chalk.yellow(`  last refresh failed: ${lastError}. Retrying every ${interval}s.`));
        process.stdout.write('\x1b[2J\x1b[H' + out.join('\n') + '\n');
      };
      const stop = () => {
        stopped = true;
        if (wake) wake();
      };
      process.once('SIGINT', stop);
      try {
        draw();
        while (!stopped) {
          await new Promise((resolve) => {
            const t = setTimeout(resolve, interval * 1000);
            wake = () => { clearTimeout(t); resolve(); };
          });
          if (stopped) break;
          try {
            const next = await fetchBrief(client, roadmapId, { top, days }, orgLabel);
            const at = new Date().toISOString();
            for (const change of diffBriefs(prev, next)) seen.push({ change, at });
            prev = next;
            lastError = null;
          } catch (err) {
            lastError = err.message;
          }
          draw();
        }
      } finally {
        process.removeListener('SIGINT', stop);
      }
      console.log(chalk.dim(`\n  stopped watching ${roadmapId}. ${seen.length} change${seen.length === 1 ? '' : 's'} seen.`));
    });

  // ── show ─────────────────────────────────────────────────────────────

  plan
    .command('show <streamId>')
    .description('Stream detail: header, phases checklist, deps, plan (first 40 lines) and the newest 5 notes (--full for everything)')
    .option('--full', 'print the whole plan and every note')
    .action(async (streamId, options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('quoxplan.stream.get', { id: streamId });
      let detail;
      try {
        detail = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        if (err instanceof QuoxApiError && err.status === 404) {
          throw new QuoxApiError(404, err.code, `Stream ${streamId} not found in org ${describeActiveOrg(auth, program)}. It may exist in another org you belong to; switch with \`quox org switch <org>\`.`, err.detail, err.body);
        }
        throw err;
      }
      if (isJsonOutput(program)) return printJson(detail);
      console.log(renderStreamDetail(detail, { full: !!options.full }).join('\n'));
    });

  // ── timeline ─────────────────────────────────────────────────────────

  plan
    .command('timeline [roadmap]')
    .description('ASCII Gantt: dependency-sequenced schedule, critical path bold, blocked edges marked')
    .option('--weeks <n>', 'force the number of week columns shown', (v) => parseInt(v, 10))
    // No --dev-server here: the timeline route reads only ?scope (roadmaps.js).
    .option('--scope <scope>', SCOPE_HELP)
    .action(async (roadmapArg, options) => {
      auth.requireAuth();
      const roadmapId = await resolveRoadmapId(client, roadmapArg, describeActiveOrg(auth, program));
      const ep = resolveEndpoint('quoxplan.roadmap.timeline.get', { roadmapId });
      const query = filterQuery(options, { devServer: false });
      const data = await client.get(ep.path, Object.keys(query).length ? { service: ep.service, query } : { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      const title = options.scope ? `${roadmapId}  (scope: ${options.scope})` : roadmapId;
      console.log(renderTimeline(data.timeline, { weeks: options.weeks, title }).join('\n'));
    });

  // ── followups / followup (legacy hidden: actions / action) ──────────
  // The dashboard's follow-ups panel, from the terminal. `followups` lists
  // (roadmap-wide, or one stream with --stream); `followup add|done|status`
  // writes. `followup` is a pure group with no action of its own, so every
  // leaf classes cleanly as read or write in the chat CLI policy.
  // Owner 2026-11-08: renamed from `actions` / `action` because those
  // collided with the Action Tracker's `quox actions`. The old names stay
  // registered as hidden aliases (same handlers, old wording) so existing
  // scripts keep working; `quox plan --help` lists only the follow-up verbs.

  const followupFamilies = [
    { list: 'followups', group: 'followup', idArg: 'followupId', noun: FOLLOWUP_NOUN, hidden: false },
    { list: 'actions', group: 'action', idArg: 'actionId', noun: LEGACY_ACTION_NOUN, hidden: true },
  ];

  for (const fam of followupFamilies) {
    const { noun } = fam;
    // Hidden on the legacy group AND its subcommands, so the leaf tree flags every legacy leaf hidden.
    const cmdOpts = fam.hidden ? { hidden: true } : {};

    plan
      .command(`${fam.list} [roadmap]`, cmdOpts)
      .description(`List ${noun.many}: roadmap-wide (default roadmap: first by name), or one stream with --stream`)
      .option('--stream <streamId>', `list one stream's ${noun.many} instead of the whole roadmap`)
      .option('--status <status>', `only items in this status (${VALID_ACTION_STATUSES.join(', ')})`)
      .action(async (roadmapArg, options) => {
        auth.requireAuth();
        const status = options.status ? parseActionStatus(options.status, '--status') : null;
        if (roadmapArg && options.stream) {
          throw new Error('give either a roadmap or --stream <streamId>, not both');
        }
        const orgLabel = describeActiveOrg(auth, program);
        let data;
        let items;
        if (options.stream) {
          const ep = resolveEndpoint('quoxplan.stream.actionItems.list', { id: options.stream });
          try {
            data = await client.get(ep.path, { service: ep.service });
          } catch (err) {
            if (err instanceof QuoxApiError && err.status === 404) {
              throw new QuoxApiError(404, err.code, `Stream ${options.stream} not found in org ${orgLabel}. It may exist in another org you belong to; switch with \`quox org switch <org>\`.`, err.detail, err.body);
            }
            throw err;
          }
          // The per-stream route has no status filter, so filter here.
          items = (data.action_items || []).filter((a) => !status || a.status === status);
          if (status) data = { ...data, status, action_items: items };
        } else {
          const roadmapId = await resolveRoadmapId(client, roadmapArg, orgLabel);
          const ep = resolveEndpoint('quoxplan.roadmap.actionItems.list', { roadmapId });
          try {
            data = await client.get(ep.path, status ? { service: ep.service, query: { status } } : { service: ep.service });
          } catch (err) {
            if (err instanceof QuoxApiError && err.status === 404) {
              throw new QuoxApiError(404, err.code, `Roadmap ${roadmapId} not found in org ${orgLabel}, or this QuoxPlan server has no ${noun.many} yet. Switch org with \`quox org switch <org>\`.`, err.detail, err.body);
            }
            throw err;
          }
          items = data.action_items || [];
        }
        if (isJsonOutput(program)) return printJson(data);
        const where = options.stream || data.roadmap_id || roadmapArg;
        console.log(`\n  ${where}  (${noun.many}${status ? `, ${status}` : ''})`);
        console.log(renderActionItems(items, { status, noun }).join('\n'));
      });

    const group = plan
      .command(fam.group, cmdOpts)
      .description(`${noun.one[0].toUpperCase()}${noun.one.slice(1)} writes: add a manual item, mark one done, or set its status`);

    group
      .command('add <streamId> <title...>', cmdOpts)
      .description(`Add a manual ${noun.one} to a stream`)
      .option('--due <date>', 'due date (ISO 8601, e.g. 2026-12-15)')
      .action(async (streamId, titleParts, options) => {
        auth.requireAuth();
        const title = titleParts.join(' ').trim();
        if (!title) throw new Error(`${noun.one} title is required`);
        const body = { title, actor: 'quox-cli' };
        if (options.due !== undefined) {
          if (!/^\d{4}-\d{2}-\d{2}/.test(options.due) || !Number.isFinite(Date.parse(options.due))) {
            throw new Error(`invalid --due "${options.due}" (expected an ISO 8601 date, e.g. 2026-12-15)`);
          }
          body.due_at = options.due;
        }
        const ep = resolveEndpoint('quoxplan.stream.actionItems.create', { id: streamId });
        const data = await client.post(ep.path, { service: ep.service, body });
        if (isJsonOutput(program)) return printJson(data);
        printEvent(glyphLine('quoxplan', `${noun.glyph || noun.one} added`, { result: `${streamId} #${data.id} ${title}`, status: 'ok' }));
      });

    group
      .command(`done <${fam.idArg}>`, cmdOpts)
      .description(`Mark ${noun.a} DONE`)
      .action(async (actionIdArg) => {
        auth.requireAuth();
        await setActionStatus(client, program, actionIdArg, 'DONE', noun);
      });

    group
      .command(`status <${fam.idArg}> <status>`, cmdOpts)
      .description(`Set ${noun.a}'s status (${VALID_ACTION_STATUSES.join(', ')})`)
      .action(async (actionIdArg, statusArg) => {
        auth.requireAuth();
        const status = parseActionStatus(statusArg);
        await setActionStatus(client, program, actionIdArg, status, noun);
      });
  }

  // ── status ───────────────────────────────────────────────────────────

  plan
    .command('status <id> <status>')
    .description('PATCH a stream status (COMPLETE requires --confirm-owner; never auto-confirmed)')
    .option('--confirm-owner', 'confirm an owner-gated transition to COMPLETE')
    .action(async (id, statusArg, options) => {
      auth.requireAuth();
      const status = statusArg.toUpperCase();
      if (!VALID_STATUSES.includes(status)) {
        throw new Error(`invalid status "${statusArg}" (expected one of ${VALID_STATUSES.join(', ')})`);
      }
      const body = { status, actor: 'quox-cli' };
      // No auto-confirm: confirm_owner is only ever sent when the caller
      // explicitly passed --confirm-owner. The server rejects COMPLETE
      // without it (403) and that error is surfaced verbatim, not retried.
      if (options.confirmOwner) body.confirm_owner = true;
      const ep = resolveEndpoint('quoxplan.stream.update', { id });
      const data = await client.patch(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      if (data.stream.status === 'COMPLETE') {
        printEvent(glyphLine('quoxplan', 'stream', { result: celebrate(`◆ ${id} COMPLETE ◆ every phase done`) }));
      } else {
        printEvent(glyphLine('quoxplan', 'status', { result: `${id} -> ${data.stream.status}` }));
      }
    });

  // ── note ─────────────────────────────────────────────────────────────

  plan
    .command('note <id> <text...>')
    .description("Append a note to a stream's timeline (append-only, never replaced)")
    .action(async (id, textParts) => {
      auth.requireAuth();
      const body = textParts.join(' ');
      if (!body.trim()) throw new Error('note text is required');
      const ep = resolveEndpoint('quoxplan.stream.notes.create', { id });
      const data = await client.post(ep.path, { service: ep.service, body: { body, actor: 'quox-cli' } });
      if (isJsonOutput(program)) return printJson(data);
      printEvent(glyphLine('quoxplan', 'note appended', { result: `${id} #${data.id}`, status: 'ok' }));
    });

  // ── phase ────────────────────────────────────────────────────────────

  plan
    .command('phase <streamId> <verb> [rest...]')
    .description('Phase ops: "tick <seq>", "untick <seq>", "add <title>", "rename <seq> <title>", "remove <seq>"')
    .action(async (streamId, verb, rest) => {
      auth.requireAuth();

      if (verb === 'tick' || verb === 'untick' || verb === 'rename' || verb === 'remove') {
        const seq = parseInt(rest[0], 10);
        if (!Number.isInteger(seq)) {
          throw new Error(`phase ${verb} requires a numeric <seq>, got "${rest[0]}"`);
        }
        const newTitle = rest.slice(1).join(' ').trim();
        if (verb === 'rename' && !newTitle) throw new Error('phase rename requires a <title>');
        // Resolve seq -> phaseId via stream detail (phases are addressed by
        // numeric id server-side, not by seq).
        const detailEp = resolveEndpoint('quoxplan.stream.get', { id: streamId });
        const detail = await client.get(detailEp.path, { service: detailEp.service });
        const phase = (detail.phases || []).find((p) => p.seq === seq);
        if (!phase) throw new Error(`no phase with seq ${seq} on ${streamId}`);

        if (verb === 'rename') {
          const ep = resolveEndpoint('quoxplan.phase.update', { phaseId: phase.id });
          const data = await client.patch(ep.path, { service: ep.service, body: { title: newTitle, actor: 'quox-cli' } });
          if (isJsonOutput(program)) return printJson(data);
          printSuccess(`${streamId}: phase ${seq} "${phase.title}" renamed to "${newTitle}"`);
          return;
        }

        if (verb === 'remove') {
          const ep = resolveEndpoint('quoxplan.phase.delete', { phaseId: phase.id });
          const data = await client.delete(ep.path, { service: ep.service, body: { actor: 'quox-cli' } });
          if (isJsonOutput(program)) return printJson(data);
          printSuccess(`${streamId}: phase ${seq} "${phase.title}" removed (remaining phases renumbered)`);
          return;
        }

        const status = verb === 'tick' ? 'DONE' : 'TODO';
        const ep = resolveEndpoint('quoxplan.phase.update', { phaseId: phase.id });
        const data = await client.patch(ep.path, { service: ep.service, body: { status, actor: 'quox-cli' } });
        if (isJsonOutput(program)) return printJson(data);
        printSuccess(`${streamId}: phase ${seq} "${phase.title}" -> ${status}`);
        return;
      }

      if (verb === 'add') {
        const title = rest.join(' ');
        if (!title) throw new Error('phase add requires a <title>');
        const ep = resolveEndpoint('quoxplan.stream.phases.create', { id: streamId });
        const data = await client.post(ep.path, { service: ep.service, body: { title, actor: 'quox-cli' } });
        if (isJsonOutput(program)) return printJson(data);
        const phases = data.phases || [];
        const added = phases[phases.length - 1];
        printSuccess(`${streamId}: phase "${title}" added (seq ${added ? added.seq : '?'})`);
        return;
      }

      throw new Error(`unknown phase verb "${verb}" (expected tick, untick, add, rename, or remove)`);
    });

  // ── plan (doc) ───────────────────────────────────────────────────────

  plan
    .command('plan <id>')
    .description('Print raw plan markdown; --file writes a new version from a file or stdin; --edit opens $EDITOR (PUT on save if changed); --history lists versions')
    .option('--file <path>', "write the plan body from a file ('-' reads stdin); a new version only if it changed")
    .option('--edit', 'open $EDITOR on the plan body, PUT on save if changed')
    .option('--history', 'list plan versions instead of printing the body')
    .action(async (id, options) => {
      auth.requireAuth();

      if (options.file !== undefined && (options.edit || options.history)) {
        throw new Error('--file cannot be combined with --edit or --history');
      }

      if (options.history) {
        const ep = resolveEndpoint('quoxplan.stream.plan.versions.list', { id });
        const data = await client.get(ep.path, { service: ep.service });
        if (isJsonOutput(program)) return printJson(data);
        const versions = data.versions || [];
        if (versions.length === 0) {
          console.log(chalk.dim('  (no plan versions yet)'));
          return;
        }
        for (const v of versions) {
          console.log(`  v${v.version}  ${v.updated_at}  ${v.updated_by || 'unknown'}  (${v.length} bytes)`);
        }
        return;
      }

      const detailEp = resolveEndpoint('quoxplan.stream.get', { id });
      const detail = await client.get(detailEp.path, { service: detailEp.service });
      const currentBody = (detail.plan && detail.plan.body) || '';

      if (options.file !== undefined) {
        let newBody;
        if (options.file === '-') {
          newBody = await readStdin();
        } else {
          try {
            newBody = readFileSync(options.file, 'utf8');
          } catch (err) {
            throw new Error(`cannot read plan file ${options.file}: ${err.code || err.message}`);
          }
        }
        if (!String(newBody).trim()) throw new Error('plan body is empty; refusing to write an empty plan');
        if (newBody === currentBody) {
          console.log(chalk.dim('  No changes.'));
          return;
        }
        const putEp = resolveEndpoint('quoxplan.stream.plan.put', { id });
        const data = await client.put(putEp.path, { service: putEp.service, body: { body: newBody, actor: 'quox-cli' } });
        if (isJsonOutput(program)) return printJson(data);
        printSuccess(`${id}: plan updated to v${data.version}`);
        return;
      }

      if (options.edit) {
        const dir = mkdtempSync(join(tmpdir(), 'quox-plan-'));
        const file = join(dir, `${id}.md`);
        writeFileSync(file, currentBody, 'utf8');
        const editor = process.env.EDITOR || process.env.VISUAL || 'vi';
        const result = spawnSync(editor, [file], { stdio: 'inherit' });
        if (result.error) throw result.error;
        const newBody = readFileSync(file, 'utf8');
        try {
          unlinkSync(file);
        } catch {
          /* best-effort cleanup */
        }
        if (newBody === currentBody) {
          console.log(chalk.dim('  No changes.'));
          return;
        }
        const putEp = resolveEndpoint('quoxplan.stream.plan.put', { id });
        const data = await client.put(putEp.path, { service: putEp.service, body: { body: newBody, actor: 'quox-cli' } });
        if (isJsonOutput(program)) return printJson(data);
        printSuccess(`${id}: plan updated to v${data.version}`);
        return;
      }

      if (isJsonOutput(program)) return printJson(detail.plan);
      if (!currentBody) {
        console.log(chalk.dim('  (no plan yet)'));
        return;
      }
      console.log(renderMarkdownLite(currentBody));
    });

  // ── move ─────────────────────────────────────────────────────────────

  plan
    .command('move <roadmap> <id> <position>')
    .description('Reprioritise a top-level stream to a 1-based position')
    .action(async (roadmapId, id, positionArg) => {
      auth.requireAuth();
      const position = parseInt(positionArg, 10);
      if (!Number.isInteger(position) || position < 1) {
        throw new Error('position must be a positive integer');
      }

      const listEp = resolveEndpoint('quoxplan.roadmap.streams.list', { roadmapId });
      const listData = await client.get(listEp.path, { service: listEp.service, query: { lens: 'all' } });
      const order = (listData.streams || []).map((s) => s.id);
      const idx = order.indexOf(id);
      if (idx === -1) {
        throw new Error(`"${id}" is not a top-level stream on roadmap "${roadmapId}"`);
      }

      order.splice(idx, 1);
      const insertAt = Math.min(position - 1, order.length);
      order.splice(insertAt, 0, id);

      const ep = resolveEndpoint('quoxplan.roadmap.reprioritise', { roadmapId });
      const data = await client.post(ep.path, { service: ep.service, body: { order, actor: 'quox-cli' } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`${id}: moved to position #${insertAt + 1} on ${roadmapId}`);
    });

  // ── add ──────────────────────────────────────────────────────────────

  plan
    .command('add <json>')
    .description('Create a new stream from a JSON object (id, name required)')
    .option('--roadmap <roadmap>', 'roadmap id (default: roadmap_id in the JSON, else the first roadmap)')
    .action(async (json, options) => {
      auth.requireAuth();
      let body;
      try {
        body = JSON.parse(json);
      } catch (err) {
        throw new Error(`invalid JSON: ${err.message}`);
      }
      body.actor = body.actor || 'quox-cli';
      // The roadmap comes from the URL, never the body. A roadmap_id in the JSON used to be silently ignored and the
      // stream landed in the FIRST roadmap (2026-11-09: a fixture seed filled the wrong roadmap). Honour it, and refuse
      // a disagreement with --roadmap rather than guess.
      const jsonRoadmap = typeof body.roadmap_id === 'string' && body.roadmap_id ? body.roadmap_id : null;
      delete body.roadmap_id;
      if (jsonRoadmap && options.roadmap && jsonRoadmap !== options.roadmap) {
        throw new Error(`the JSON says roadmap_id "${jsonRoadmap}" but --roadmap "${options.roadmap}": pass one, or make them agree`);
      }
      const roadmapId = await resolveRoadmapId(client, options.roadmap || jsonRoadmap, describeActiveOrg(auth, program));
      const ep = resolveEndpoint('quoxplan.roadmap.streams.create', { roadmapId });
      const data = await client.post(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Added stream ${data.stream.id} to ${roadmapId} at priority #${data.stream.priority}`);
    });

  // ── update ───────────────────────────────────────────────────────────

  plan
    .command('update <id> <field> <value>')
    .description('Update a stream field (notes append; priority use `move` instead)')
    .action(async (id, field, value) => {
      auth.requireAuth();
      if (field === 'priority') {
        throw new Error('priority is not directly settable; use `quox plan move <roadmap> <id> <position>` instead');
      }

      if (field === 'notes') {
        console.error(
          chalk.yellow(
            '  Warning: notes are append-only in QuoxPlan (a timeline, not a single field) — appending, not replacing.'
          )
        );
        const ep = resolveEndpoint('quoxplan.stream.notes.create', { id });
        const data = await client.post(ep.path, { service: ep.service, body: { body: value, actor: 'quox-cli' } });
        if (isJsonOutput(program)) return printJson(data);
        printEvent(glyphLine('quoxplan', 'note appended', { result: `${id} #${data.id}`, status: 'ok' }));
        return;
      }

      const body = { [field]: coerceUpdateValue(field, value), actor: 'quox-cli' };
      const ep = resolveEndpoint('quoxplan.stream.update', { id });
      const data = await client.patch(ep.path, { service: ep.service, body });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`${id}.${field} = ${JSON.stringify(data.stream[field])}`);
    });

  // ── rename ───────────────────────────────────────────────────────────

  plan
    .command('rename <oldId> <newId>')
    .description('Rename a stream id, cascading to depends_on/parent_id references')
    .action(async (oldId, newId) => {
      auth.requireAuth();
      const ep = resolveEndpoint('quoxplan.stream.rename', { id: oldId });
      const data = await client.post(ep.path, { service: ep.service, body: { new_id: newId, actor: 'quox-cli' } });
      if (isJsonOutput(program)) return printJson(data);
      printSuccess(`Renamed ${oldId} -> ${data.stream.id}`);
    });

  // ── stats ────────────────────────────────────────────────────────────

  plan
    .command('stats [roadmap]')
    .description('Roadmap statistics (streams, phase progress, tests shipped)')
    .action(async (roadmapArg) => {
      auth.requireAuth();
      const roadmapId = await resolveRoadmapId(client, roadmapArg, describeActiveOrg(auth, program));
      const ep = resolveEndpoint('quoxplan.roadmap.export.get', { roadmapId });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data);
      console.log(renderStats(data).join('\n'));
    });

  // ── completed ────────────────────────────────────────────────────────

  plan
    .command('completed [roadmap]')
    .description('List completed streams')
    .action(async (roadmapArg) => {
      auth.requireAuth();
      const roadmapId = await resolveRoadmapId(client, roadmapArg, describeActiveOrg(auth, program));
      const ep = resolveEndpoint('quoxplan.roadmap.export.get', { roadmapId });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJsonOutput(program)) return printJson(data.completed);
      console.log(renderCompletedList(data.completed).join('\n'));
    });
}
