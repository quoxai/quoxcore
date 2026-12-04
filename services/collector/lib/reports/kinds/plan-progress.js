'use strict';

/**
 * Report kind plan-progress (QuoxPlan / ROADY): progress of ONE QuoxPlan stream, or of every stream on one roadmap, in
 * the caller's org. The subject is { stream: <id> } or { roadmap: <id> }, exactly one.
 *
 *   stream    Progress (status, phases x/y done), Phases (one line each), Latest notes (the newest few, in full up to a
 *             cap). Phase counts are COUNTED from the phases QuoxPlan returns, never estimated.
 *   roadmap   Progress (streams by status, phases x/y done across them), Streams (one line per stream with its own x/y)
 *
 * Cites { kind: stream, id, rev: the id of the newest QuoxPlan event on that stream } (every stream write, phase tick,
 * plan edit and note adds an event, so the event id moves whenever the stream does) and each note shown as
 * { kind: plan_note, id: the note id, rev: null } (QuoxPlan notes are append-only: the id alone pins the text, there is
 * no revision counter). A stream with no event cannot be cited at a revision: rev null and an unknown says so.
 *
 * Reads only, through lib/quoxplanTools.js quoxplanGet (deps.quoxplanGet), which forwards ctx.orgId as X-Quoxplan-Org
 * so the QuoxPlan server's orgGuard shows the org its own roadmaps and 404s a foreign id. The org is never taken from
 * the subject.
 *
 * Visibility (VULCAN condition 2): QuoxPlan streams and notes have no private visibility (the orgGuard is per org, and
 * every member of the org reads every stream and note in it), so the loader marks each source 'org'. build() still
 * applies the strictest rule: any source not marked 'org' makes the whole report private.
 */

const { ReportError, inert } = require('../common.js');
const { allowlisted } = require('./subject.js');

const KIND = 'plan-progress';
const SUBJECT_KEYS = Object.freeze(['stream', 'roadmap']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MAX_STREAMS = 100;
const NOTES_SHOWN = 5;

const bad = (message) => new ReportError('invalid_input', 400, message);
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const enc = encodeURIComponent;

function parseSubject(raw) {
  const s = allowlisted(raw, SUBJECT_KEYS, KIND);
  const given = SUBJECT_KEYS.filter((k) => s[k] !== undefined);
  if (given.length !== 1) throw bad('a plan-progress subject is { stream: <id> } or { roadmap: <id> }, exactly one');
  const id = s[given[0]];
  if (typeof id !== 'string' || !ID_RE.test(id.trim())) throw bad(`${given[0]} must be a QuoxPlan ${given[0]} id`);
  return given[0] === 'stream' ? { stream: id.trim(), roadmap: null } : { stream: null, roadmap: id.trim() };
}

/** One quoxplanGet as ctx: a 404 is that id not existing in the caller's org, anything else is the store unreadable. */
async function get(deps, path, ctx, what) {
  if (!deps || typeof deps.quoxplanGet !== 'function') throw new ReportError('subject_store_unavailable', 503, 'could not read QuoxPlan; nothing was written, try again');
  try {
    return await deps.quoxplanGet(path, ctx);
  } catch (err) {
    if (err && err.status === 404) throw new ReportError('subject_not_found', 404, `no such ${what} in your org`);
    throw new ReportError('subject_store_unavailable', 503, 'could not read QuoxPlan; nothing was written, try again');
  }
}

const latestEventId = (events) => {
  const ids = (Array.isArray(events) ? events : []).map((e) => (isObj(e) ? Number(e.id) : NaN)).filter(Number.isFinite);
  return ids.length ? Math.max(...ids) : null;
};

/** A stream detail ({ stream, phases, notes, events, plan }) shaped to what the report shows. */
function shapeStream(detail) {
  const st = detail.stream;
  const phases = (Array.isArray(detail.phases) ? detail.phases : []).filter(isObj).map((p, i) => ({ seq: Number.isFinite(p.seq) ? p.seq : i + 1, title: p.title || '', status: p.status || 'TODO' }));
  const notes = (Array.isArray(detail.notes) ? detail.notes : []).filter((n) => isObj(n) && n.id !== undefined && n.id !== null)
    .map((n) => ({ id: String(n.id), body: n.body || '', author: n.author || null, created_at: n.created_at || null, visibility: 'org' }));
  return {
    id: String(st.id),
    name: st.name || '',
    status: st.status || null,
    roadmap_id: st.roadmap_id || null,
    phases,
    notes,
    rev: latestEventId(detail.events),
    plan_version: detail.plan && Number.isFinite(detail.plan.version) ? detail.plan.version : null,
    // No private visibility exists for QuoxPlan streams or notes (see the header): every one is org-visible.
    visibility: 'org',
  };
}

async function readStream(deps, ctx, id) {
  const detail = await get(deps, `/api/v1/streams/${enc(id)}`, ctx, 'stream');
  if (!isObj(detail) || !isObj(detail.stream)) throw new ReportError('subject_not_found', 404, 'no such stream in your org');
  return shapeStream(detail);
}

function flatten(nodes, out = []) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!isObj(n)) continue;
    out.push(n);
    if (Array.isArray(n.substreams)) flatten(n.substreams, out);
  }
  return out;
}

async function load(ctx, subject, deps) {
  if (subject.stream !== null) {
    return { orgId: ctx.orgId, subject, streams: [await readStream(deps, ctx, subject.stream)], unread: [], total: 1, truncated: false };
  }
  const data = await get(deps, `/api/v1/roadmaps/${enc(subject.roadmap)}/streams?lens=all`, ctx, 'roadmap');
  if (!isObj(data) || !Array.isArray(data.streams)) throw new ReportError('subject_store_unavailable', 503, 'QuoxPlan returned an unreadable stream list; nothing was written');
  const seen = new Set();
  const ids = [];
  for (const n of flatten(data.streams)) {
    const id = typeof n.id === 'string' ? n.id : null;
    if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
  }
  const streams = [];
  const unread = [];
  for (const id of ids.slice(0, MAX_STREAMS)) {
    try { streams.push(await readStream(deps, ctx, id)); } catch { unread.push(id); }
  }
  return { orgId: ctx.orgId, subject, streams, unread, total: ids.length, truncated: ids.length > MAX_STREAMS };
}

const doneOf = (s) => s.phases.filter((p) => p.status === 'DONE').length;
const progressText = (s) => (s.phases.length ? `phases ${doneOf(s)}/${s.phases.length} done` : 'no phases recorded');
const streamCite = (s) => ({ kind: 'stream', id: s.id, rev: s.rev });

function build(src) {
  const subject = src.subject || { stream: null, roadmap: null };
  const streams = src.streams || [];
  const unknowns = [];
  for (const s of streams) {
    if (s.rev === null) unknowns.push({ about: { kind: 'stream', id: s.id }, text: `cannot cite stream ${s.id} at a revision: QuoxPlan returned no event for it` });
  }
  for (const id of src.unread || []) unknowns.push({ about: { kind: 'stream', id }, text: `cannot read stream ${id}: it is listed on the roadmap but its detail could not be read, so it is not counted` });
  if (src.truncated) unknowns.push({ text: `cannot determine whole-roadmap progress: the roadmap has ${src.total} streams and only the first ${MAX_STREAMS} were read` });

  let sections;
  if (subject.stream !== null) {
    const s = streams[0];
    const cite = streamCite(s);
    const notes = s.notes.slice(0, NOTES_SHOWN);
    sections = [
      { title: 'Progress', items: [{ text: `${inert(s.id, 200)}${s.name ? ` "${inert(s.name, 200)}"` : ''} · status ${inert(s.status || 'not recorded', 40)} · ${progressText(s)}${s.plan_version !== null ? ` · plan version ${s.plan_version}` : ''}`, cites: [cite] }] },
      { title: `Phases (${s.phases.length})`, items: s.phases.map((p) => ({ text: `${p.seq}. ${inert(p.title, 200)}: ${inert(p.status, 20)}`, cites: [cite] })) },
      { title: `Latest notes (${notes.length} of ${s.notes.length})`, items: notes.map((n) => ({ text: `${n.created_at ? `[${inert(n.created_at, 40)}] ` : ''}${n.author ? `${inert(n.author, 80)}: ` : ''}${inert(n.body, 400)}`, cites: [{ kind: 'plan_note', id: n.id, rev: null }, cite] })) },
    ];
  } else {
    const byStatus = new Map();
    for (const s of streams) {
      const k = s.status || 'not recorded';
      if (!byStatus.has(k)) byStatus.set(k, []);
      byStatus.get(k).push(streamCite(s));
    }
    const done = streams.reduce((a, s) => a + doneOf(s), 0);
    const total = streams.reduce((a, s) => a + s.phases.length, 0);
    const progress = [{ text: `${streams.length} stream(s) · phases ${done}/${total} done across them`, cites: streams.map(streamCite) }];
    for (const [k, cs] of [...byStatus.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) progress.push({ text: `${cs.length} ${inert(k, 40)}`, cites: cs });
    sections = [
      { title: 'Progress', items: progress },
      { title: `Streams (${streams.length})`, items: streams.map((s) => ({ text: `${inert(s.id, 200)}${s.name ? ` "${inert(s.name, 200)}"` : ''} · status ${inert(s.status || 'not recorded', 40)} · ${progressText(s)}`, cites: [streamCite(s)] })) },
    ];
  }

  // Strictest visibility of every cited source (streams and the notes shown): anything not org makes it private.
  const shownNotes = subject.stream !== null && streams[0] ? streams[0].notes.slice(0, NOTES_SHOWN) : [];
  const visibility = [...streams, ...shownNotes].every((x) => x.visibility === 'org') ? 'org' : 'private';

  return {
    kind: KIND,
    visibility,
    note_scopes: [],
    subject_key: subject.stream !== null ? `stream=${subject.stream}` : `roadmap=${subject.roadmap}`,
    subject: [{ kind: 'org', id: src.orgId }, subject.stream !== null ? { kind: 'stream', id: subject.stream } : { kind: 'roadmap', id: subject.roadmap }],
    sections,
    unknowns,
  };
}

/** A stream detail read once per resolution pass (deps.cache), as ctx. null when not found in the caller's org. */
async function cachedStream(c, ctx, deps, id) {
  const key = `plan-progress:stream:${id}`;
  if (!deps.cache) deps.cache = new Map();
  if (!deps.cache.has(key)) {
    deps.cache.set(key, (async () => {
      try { return await readStream(deps, ctx, id); } catch (err) {
        if (err && err.status === 404) return null;
        throw err;
      }
    })());
  }
  return deps.cache.get(key);
}

/** stream: found when it still exists in the caller's org; current_rev its newest event id, changed_since if moved. */
async function resolveStream(c, ctx, deps) {
  const s = await cachedStream(c, ctx, deps || {}, String(c.id));
  if (!s) return { found: false };
  return { found: true, current_rev: s.rev, changed_since: s.rev !== c.rev, current_status: s.status, phases_done: doneOf(s), phases_total: s.phases.length };
}

/** plan_note: found when a stream the same report cites still holds that note for the caller's org. */
async function resolvePlanNote(c, ctx, deps) {
  const d = deps || {};
  const streams = ((d.report && d.report.source_revisions) || []).filter((x) => x.kind === 'stream').map((x) => String(x.id));
  for (const id of [...new Set(streams)]) {
    const s = await cachedStream(c, ctx, d, id);
    if (s && s.notes.some((n) => n.id === String(c.id))) return { found: true, stream: s.id };
  }
  return { found: false };
}

module.exports = { kind: KIND, subjectKeys: SUBJECT_KEYS, parseSubject, load, build, resolveCite: { stream: resolveStream, plan_note: resolvePlanNote } };
