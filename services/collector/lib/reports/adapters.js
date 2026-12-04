'use strict';

/**
 * QINTEL-R4 QuoxReports adapters: each one reads its source through the owning store's exported functions and
 * renders { kind, subject_key, subject, sections, unknowns } for lib/reports/store.js insertReport. They never
 * write to the source and never copy a record: an item is rendered text plus the cites it was built from.
 *
 *   opportunity-portfolio    every non-archived opportunity in the caller's org, grouped by status, each with its
 *                            bands, source and latest history event; counts. "approved" appears only beside a real
 *                            decision receipt (an approve receipt on an approved proposal that names the opportunity
 *                            as a source). A promoted opportunity is a person's selection, not an approval.
 *   investigation-briefing   from a `quox investigate` record (an objective with metadata.kind investigation plus its
 *                            NotesQ collection): the question, findings with their cited sources, open questions,
 *                            and what would change the verdict. Private (user-scope) notes make the report private
 *                            to its generator: the scope of every note read is recorded as NotesQ returned it.
 *
 * Anything that cannot be determined from the source is an explicit unknowns entry, never an invented reason.
 */

const { ReportError, inert } = require('./common.js');

const PORTFOLIO_LIMIT = 500;
const MAX_URLS = 5;
const MAX_STAGE_NOTES = 40;
const BAND_ORDER = ['confidence', 'potential_value', 'strategic_fit', 'effort', 'cost', 'risk', 'urgency', 'reversibility', 'horizon'];

const iso = (ms) => (Number.isFinite(Number(ms)) && ms ? new Date(Number(ms)).toISOString() : 'an unknown time');

// ── opportunity portfolio ───────────────────────────────────────────────────

/** opportunity id -> [{ receipt_id, proposal_id, revision }] from approve receipts on approved proposals. */
function approvalsByOpportunity(P, db, ctx) {
  const out = new Map();
  for (const p of P.listProposals(db, ctx, { state: 'approved', limit: PORTFOLIO_LIMIT })) {
    const full = P.getProposal(db, ctx, p.id);
    const opps = (full.sources || []).filter((s) => s.source_type === 'opportunity').map((s) => s.source_ref);
    if (!opps.length) continue;
    const approves = P.listReceipts(db, ctx, p.id).filter((r) => r.verb === 'approve');
    for (const r of approves) {
      for (const oid of opps) {
        if (!out.has(oid)) out.set(oid, []);
        out.get(oid).push({ receipt_id: r.receipt_id, proposal_id: p.id, revision: r.revision });
      }
    }
  }
  return out;
}

function bandsText(assessment) {
  const dims = assessment && assessment.dimensions && typeof assessment.dimensions === 'object' ? assessment.dimensions : {};
  const keys = BAND_ORDER.filter((k) => typeof dims[k] === 'string');
  return keys.length ? keys.map((k) => `${k} ${inert(dims[k], 20)}`).join(', ') : 'not scored';
}

function latestText(e) {
  if (!e) return 'latest history: no recorded history';
  const move = e.from_status !== e.to_status && e.to_status ? ` (${e.from_status || 'new'} to ${e.to_status})` : '';
  const reason = e.payload && typeof e.payload.reason === 'string' && e.payload.reason.trim() ? `, reason given: "${inert(e.payload.reason, 160)}"` : '';
  return `latest history: ${e.verb}${move} by ${e.actor_kind} at ${iso(e.created_at)}${reason} (event ${e.id})`;
}

function buildOpportunityPortfolio(P, ctx) {
  const db = P.handle();
  const all = P.listOpportunities(db, ctx, { limit: PORTFOLIO_LIMIT });
  const opps = all.filter((o) => o.status !== 'archived');
  const approvals = approvalsByOpportunity(P, db, ctx);
  const unknowns = [];
  if (all.length >= PORTFOLIO_LIMIT) unknowns.push({ text: `cannot determine whether the portfolio is complete: the org has at least ${PORTFOLIO_LIMIT} opportunities and only the newest ${PORTFOLIO_LIMIT} were read` });

  const statuses = (P.OPP_STATUSES || []).filter((s) => s !== 'archived');
  const byStatus = new Map(statuses.map((s) => [s, []]));
  for (const o of opps) {
    const { events } = P.getOpportunity(db, ctx, o.id);
    const last = events.length ? events[events.length - 1] : null;
    const cite = { kind: 'opportunity', id: o.id, rev: last ? last.id : null };
    if (!last) unknowns.push({ about: { kind: 'opportunity', id: o.id }, text: `cannot determine why opportunity ${o.id} is ${o.status}: it has no recorded history` });
    const recs = approvals.get(o.id) || [];
    const cites = [cite];
    let approval = 'no approval receipt';
    if (recs.length) {
      approval = recs.map((r) => `approved by receipt ${r.receipt_id} on proposal ${r.proposal_id} revision ${r.revision}`).join('; ');
      for (const r of recs) {
        cites.push({ kind: 'proposal', id: r.proposal_id, rev: r.revision });
        cites.push({ kind: 'decision_receipt', id: r.receipt_id, rev: r.revision });
      }
    }
    const text = [
      `"${inert(o.summary, 200)}"`,
      `status ${o.status}`,
      `bands: ${bandsText(o.assessment)}`,
      `source: ${o.source_ref ? inert(o.source_ref, 120) : 'none recorded'}`,
      latestText(last),
      approval,
    ].join(' · ');
    if (!byStatus.has(o.status)) byStatus.set(o.status, []);
    byStatus.get(o.status).push({ text, cites, _cite: cite });
  }

  const counts = [];
  const groups = [];
  for (const [status, items] of byStatus) {
    if (!items.length) continue;
    counts.push({ text: `${items.length} ${status}`, cites: items.map((i) => i._cite) });
    groups.push({ title: `${status} (${items.length})`, items: items.map(({ text, cites }) => ({ text, cites })) });
  }
  counts.push({ text: `${opps.length} total, archived not included`, cites: [] });
  return { kind: 'opportunity-portfolio', visibility: 'org', note_scopes: [], subject_key: 'org', subject: [{ kind: 'org', id: ctx.orgId }], sections: [{ title: 'Counts', items: counts }, ...groups], unknowns };
}

// ── investigation briefing ──────────────────────────────────────────────────

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const LIST_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/;

/** List items under every heading matching re (until the next heading of the same or a higher level). */
function listUnder(md, re) {
  const lines = String(md || '').split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const h = HEADING_RE.exec(lines[i]);
    if (!h || !re.test(h[2])) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const nh = HEADING_RE.exec(lines[j]);
      if (nh && nh[1].length <= h[1].length) break;
      const it = LIST_RE.exec(lines[j]);
      if (it && it[1].trim()) out.push(it[1].trim());
    }
  }
  return out;
}
function questionLines(md) {
  return String(md || '').split(/\r?\n/).map((l) => LIST_RE.exec(l)).filter(Boolean).map((m) => m[1].trim()).filter((t) => /\?\s*$/.test(t));
}
function urlsOf(md) {
  const found = String(md || '').match(/https?:\/\/[^\s)<>\]"'`]+/g) || [];
  return [...new Set(found.map((u) => u.replace(/[.,;:]+$/, '')))].slice(0, MAX_URLS);
}
const noteCite = (n) => ({ kind: 'note', id: String(n.id), rev: Number.isInteger(n.rev) ? n.rev : null });

/**
 * src: { objective: { id, title, status, metadata }, stateNote: { id, rev, title, markdown, properties } | null,
 *        stages: [{ id, rev, title, markdown, properties }], decisions?: [id] }. Pure: no reads, no writes.
 */
function buildInvestigationBriefing(src) {
  const objective = src.objective || {};
  const meta = objective.metadata || {};
  const stateNote = src.stateNote || null;
  const sp = (stateNote && stateNote.properties) || {};
  const stages = (src.stages || []).slice().sort((a, b) => (Number((a.properties || {}).inv_seq) || 0) - (Number((b.properties || {}).inv_seq) || 0));
  const objCite = { kind: 'objective', id: String(objective.id), rev: null };
  const stateCites = stateNote ? [noteCite(stateNote)] : [objCite];
  const unknowns = [];

  const question = { title: 'Question', items: [{ text: inert(meta.question || objective.title || '', 500), cites: [objCite, ...(stateNote ? [noteCite(stateNote)] : [])] }] };

  const stage = sp.inv_stage || meta.stage || 'open';
  const round = Number(sp.inv_round || meta.round || 1);
  const cap = Number(sp.inv_rounds_cap || meta.rounds_cap || 3);
  const outcome = sp.inv_outcome || null;
  const statusItems = [{ text: `stage ${inert(stage, 40)}, round ${round} of ${cap}, ${stages.length} stage note(s)`, cites: stateCites }];
  if (!stateNote) unknowns.push({ about: objCite, text: 'cannot determine the stage, round or outcome as recorded: the investigation has no state note' });
  if (outcome) {
    const reason = sp.inv_reason ? `: "${inert(sp.inv_reason, 300)}"` : '';
    statusItems.push({ text: `verdict: ${inert(outcome, 40)}${sp.inv_stream ? ` (stream ${inert(sp.inv_stream, 60)})` : ''}${reason}`, cites: stateCites });
  } else {
    unknowns.push({ about: objCite, text: 'no verdict yet: the investigation is open, so its conclusion cannot be stated' });
  }

  const findings = stages.filter((n) => ['research', 'evaluate'].includes((n.properties || {}).inv_stage)).map((n) => {
    const urls = urlsOf(n.markdown);
    return { text: `${inert(n.title, 200)}${urls.length ? ` · sources: ${urls.map((u) => inert(u, 200)).join(', ')}` : ' · sources: none cited in the note'}`, cites: [noteCite(n)] };
  });
  if (!findings.length) unknowns.push({ about: objCite, text: 'cannot determine the findings: no research or evaluate note has been added' });

  const seenQ = new Set();
  const open = [];
  const change = [];
  for (const n of [...stages, ...(stateNote ? [stateNote] : [])]) {
    for (const t of [...listUnder(n.markdown, /open questions?/i), ...questionLines(n.markdown)]) {
      const text = inert(t, 300);
      if (!text || seenQ.has(text)) continue;
      seenQ.add(text);
      open.push({ text, cites: [noteCite(n)] });
    }
    for (const t of listUnder(n.markdown, /what would change/i)) change.push({ text: inert(t, 300), cites: [noteCite(n)] });
  }
  if (!open.length) unknowns.push({ about: objCite, text: 'no open questions are recorded in the notes; that does not establish there are none' });
  if (!change.length) unknowns.push({ about: objCite, text: "cannot determine what would change the verdict: no note has a 'What would change the verdict' section" });

  const decisionIds = Array.isArray(src.decisions) && src.decisions.length ? src.decisions : (Array.isArray(sp.inv_decisions) ? sp.inv_decisions : []);
  const decisions = decisionIds.slice(0, 50).map((d) => ({ text: `decision recorded: ${inert(d, 120)}`, cites: [{ kind: 'brain_decision', id: inert(d, 120), rev: null }] }));

  // Visibility (VULCAN on e87075804): every note read is recorded with the scope NotesQ returned for it. Any note that
  // is not org-scope (or whose scope was not reported) makes the whole report private to its generator.
  const noteScopes = [...(stateNote ? [stateNote] : []), ...stages].map((n) => ({ id: String(n.id), rev: Number.isInteger(n.rev) ? n.rev : null, scope: typeof n.scope === 'string' && n.scope ? n.scope : null }));
  const visibility = noteScopes.every((n) => n.scope === 'org') ? 'org' : 'private';

  return {
    kind: 'investigation-briefing',
    visibility,
    note_scopes: noteScopes,
    subject_key: String(objective.id),
    subject: [{ kind: 'investigation', id: String(objective.id) }],
    sections: [
      question,
      { title: 'Status', items: statusItems },
      { title: 'Findings', items: findings },
      { title: 'Open questions', items: open },
      { title: 'What would change the verdict', items: change },
      { title: 'Decisions', items: decisions },
    ],
    unknowns,
  };
}

// ── investigation loader (server side, reads only) ──────────────────────────

let _notesCall = null;
/** server.js passes the governed notesqCall (licence, org and private-note visibility decided by NotesQ). */
function setReportsNotesCall(fn) { _notesCall = typeof fn === 'function' ? fn : null; }

function notesCtx(ctx) {
  return { orgId: ctx.orgId, userId: ctx.userId || null, isAdmin: false, actor: ctx.actorKind === 'human' ? 'human' : 'agent', agentId: ctx.actorId || 'reports' };
}
const unavailable = (what) => new ReportError('subject_store_unavailable', 503, `could not read ${what}; nothing was written, try again`);

async function notesGet(call, ctx, spec, what) {
  let res;
  try { res = await call({ ctx: notesCtx(ctx), ...spec }); } catch { throw unavailable(what); }
  const s = res && res.status;
  if (s === 200) return res.json || {};
  if (s === 402) throw new ReportError('notesq_not_licensed', 402, 'NotesQ is not licensed for this org, so an investigation cannot be read');
  throw unavailable(what);
}

/**
 * Read one investigation in the caller's org: the objective from the tasks service (org from ctx, never the body),
 * then its NotesQ collection through the governed notes call, each note at its current revision.
 * 404 when the objective is not in the org or is not an investigation; 503 when a store cannot be read.
 */
async function loadInvestigation(ctx, id, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const call = deps.notesCall || _notesCall;
  if (typeof call !== 'function') throw unavailable('the investigation notes');
  const tasksUrl = deps.tasksUrl || `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`;
  let res;
  try {
    res = await fetchImpl(`${tasksUrl}/api/objectives/${encodeURIComponent(id)}`, {
      headers: { 'X-Org-Id': ctx.orgId, 'X-User-Id': ctx.userId || '', 'X-Service-Key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(10000),
    });
  } catch { throw unavailable('the investigation objective'); }
  if (res.status === 404 || res.status === 403) throw new ReportError('subject_not_found', 404, 'no such investigation in your org');
  if (!res.ok) throw unavailable('the investigation objective');
  let objective;
  try { objective = await res.json(); } catch { throw unavailable('the investigation objective'); }
  if (objective && objective.objective && !objective.id) objective = objective.objective;
  const meta = (objective && objective.metadata) || {};
  if (!objective || String(objective.id) !== String(id) || (objective.org_id && objective.org_id !== ctx.orgId)) throw new ReportError('subject_not_found', 404, 'no such investigation in your org');
  if (meta.kind !== 'investigation') throw new ReportError('subject_not_found', 404, `objective ${id} is not an investigation`);

  const collection = typeof meta.collection === 'string' && meta.collection ? meta.collection : `inv-${String(objective.id).slice(-8).toLowerCase()}`;
  const listed = await notesGet(call, ctx, { method: 'GET', path: '/notesq/notes', query: { collection, limit: 200, archived: 'include' }, scope: 'all' }, 'the investigation notes');
  const mine = (listed.notes || []).filter((n) => n && n.properties && n.properties.inv_objective === objective.id);
  const stateSummary = mine.find((n) => n.properties.inv_role === 'state') || null;
  const stageSummaries = mine.filter((n) => n.properties.inv_role === 'stage')
    .sort((a, b) => (Number(a.properties.inv_seq) || 0) - (Number(b.properties.inv_seq) || 0))
    .slice(0, MAX_STAGE_NOTES);

  const readNote = async (n) => {
    const p = `/notesq/notes/${encodeURIComponent(n.id)}`;
    const got = (await notesGet(call, ctx, { method: 'GET', path: p, noteId: n.id }, `note ${n.id}`)).note || {};
    const revs = (await notesGet(call, ctx, { method: 'GET', path: `${p}/revisions`, noteId: n.id }, `note ${n.id} revisions`)).revisions || [];
    const last = revs.length ? revs[revs.length - 1].rev : null;
    return { id: n.id, rev: Number.isInteger(last) ? last : null, scope: typeof got.scope === 'string' && got.scope ? got.scope : null, title: got.title || n.title || '', markdown: got.markdown || '', properties: got.properties || n.properties || {} };
  };
  const stateNote = stateSummary ? await readNote(stateSummary) : null;
  const stages = [];
  for (const n of stageSummaries) stages.push(await readNote(n));
  return { objective: { id: objective.id, title: objective.title, status: objective.status, created_at: objective.created_at || null, metadata: meta }, stateNote, stages };
}

/** Does this note revision exist for the caller? { found: true|false } or { found: null, error } when unreadable. */
async function resolveNoteRevision(ctx, id, rev, deps = {}) {
  const call = deps.notesCall || _notesCall;
  if (typeof call !== 'function' || !Number.isInteger(rev)) return { found: null, error: 'unresolvable' };
  try {
    const res = await call({ ctx: notesCtx(ctx), method: 'GET', path: `/notesq/notes/${encodeURIComponent(id)}/revisions/${rev}`, noteId: id });
    if (res && res.status === 200) return { found: true };
    if (res && (res.status === 404 || res.status === 403)) return { found: false };
    return { found: null, error: 'unreadable' };
  } catch { return { found: null, error: 'unreadable' }; }
}

module.exports = {
  buildOpportunityPortfolio, buildInvestigationBriefing, loadInvestigation, resolveNoteRevision, setReportsNotesCall,
  _internal: { listUnder, questionLines, urlsOf, approvalsByOpportunity },
};
