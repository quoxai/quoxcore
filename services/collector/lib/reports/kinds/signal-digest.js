'use strict';

/**
 * Report kind signal-digest (SCOUT): what QuoxSignal holds for the caller's org, optionally for one source (its id or
 * label) and inside a window (since, until: when the item was discovered).
 *
 *   Counts        items in the digest, by stage, how many triage judged relevant, how many failed a stage
 *   Needs attention  items whose last stage failed (stage_error)
 *   By source     one line per source: items and relevant items
 *   Items         one item per post: title, source, platform, author, stage, when discovered, the triage verdict
 *   Every line cites { kind: signal_item, id, rev: the item's updated_at } (quox-signal bumps updated_at on every
 *   write to an item: transcript, triage, dismiss, stage request, brain ingest; there is no version column).
 *   unknowns      an item with no id or no updated_at (it cannot be cited at a revision), a truncated read, an item
 *                 whose triage flagged an injection attempt (its verdict text is not shown)
 *
 * Reads only: GET <quox-signal>/api/v1/items with org_id FORCED to ctx.orgId by lib/signalOrgScope.js, the same path
 * lib/proposals/opportunityMiner.js reads (never a quox-signal global endpoint, never an org from the subject). The
 * grouping is a minimal port of quox-signal/lib/briefing.js (failed items, what arrived in the window): that module is
 * ESM inside another repo and imports quox-signal's web code, so it is not required from here.
 *
 * Visibility (VULCAN condition 2): QuoxSignal items have no private visibility (every member of the org reads every
 * item: the items route filters on org only), so the loader marks each 'org'. build() still applies the strictest
 * rule: any item not marked 'org' makes the whole report private.
 */

const { ReportError, inert } = require('../common.js');
const { allowlisted } = require('./subject.js');
const { scopeSignalTargetToOrg, signalItemEvidencePath } = require('../../signalOrgScope.js');

const KIND = 'signal-digest';
const SUBJECT_KEYS = Object.freeze(['source', 'since', 'until']);
const MAX_ITEMS = 1000;
const MAX_ITEMS_SHOWN = 200;
const MAX_SOURCE = 200;
const FETCH_TIMEOUT_MS = 10000;
const STAGES = Object.freeze(['discovered', 'transcribed', 'analysed']);

const iso = (ms) => new Date(ms).toISOString();
const bad = (message) => new ReportError('invalid_input', 400, message);
const unavailable = () => new ReportError('subject_store_unavailable', 503, 'could not read QuoxSignal; nothing was written, try again');
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

function timeOf(v, what) {
  if (v === undefined || v === null) return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Date.parse(v.trim()) : NaN);
  if (!Number.isFinite(n) || n <= 0) throw bad(`${what} must be a date or timestamp`);
  return Math.floor(n);
}

function parseSubject(raw) {
  const s = allowlisted(raw, SUBJECT_KEYS, KIND);
  const since = timeOf(s.since, 'since');
  const until = timeOf(s.until, 'until');
  if (since !== null && until !== null && since > until) throw bad('since must not be after until');
  let source = null;
  if (s.source !== undefined) {
    if (typeof s.source !== 'string' || !s.source.trim() || s.source.length > MAX_SOURCE) throw bad('source must be a QuoxSignal source id or label');
    source = s.source.trim();
  }
  return { source, since, until };
}

/** GET one org-scoped quox-signal path. { status, body }; a network failure or unreadable body throws. */
async function signalGet(deps, scopedPath) {
  let resp;
  try {
    resp = await deps.signalFetch(`${String(deps.signalUrl || '').replace(/\/+$/, '')}${scopedPath}`, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw unavailable();
  }
  if (!resp) throw unavailable();
  const body = await resp.json().catch(() => null);
  return { status: resp.status, ok: !!resp.ok, body };
}

const discoveredMs = (i) => {
  const t = Date.parse(i.discovered_at || i.created_at || '');
  return Number.isFinite(t) ? t : null;
};

/** The org's items (org_id forced to ctx.orgId), only the fields a digest shows: never the transcript text. */
async function load(ctx, subject, deps) {
  const q = new URLSearchParams({ limit: String(MAX_ITEMS) });
  if (subject.source !== null) q.set('source', subject.source);
  const r = await signalGet(deps, scopeSignalTargetToOrg(`/api/v1/items?${q.toString()}`, ctx.orgId));
  if (!r.ok || !isObj(r.body) || !Array.isArray(r.body.items)) throw unavailable();
  const rows = r.body.items;
  const items = [];
  let undated = 0;
  for (const i of rows) {
    if (!isObj(i)) continue;
    const at = discoveredMs(i);
    if ((subject.since !== null || subject.until !== null) && at === null) { undated += 1; continue; }
    if (subject.since !== null && at < subject.since) continue;
    if (subject.until !== null && at > subject.until) continue;
    const t = isObj(i.triage) ? i.triage : null;
    items.push({
      id: str(i.id) || null,
      updated_at: str(i.updated_at) || null,
      title: i.title || null,
      author: i.author || null,
      platform: i.platform || null,
      source: i.source_label || i.source_id || null,
      stage: i.stage || null,
      stage_error: i.stage_error || null,
      discovered_at: at,
      triage: t ? { relevant: t.relevant === true, score: Number.isFinite(t.score) ? t.score : null, why: t.why || null, injection_attempt: !!t.injection_attempt } : null,
      // No private visibility exists for QuoxSignal items (see the header): every one is org-visible.
      visibility: 'org',
    });
  }
  return { orgId: ctx.orgId, subject, items, read: rows.length, truncated: rows.length >= MAX_ITEMS, undated };
}

function subjectOf(orgId, subject) {
  const out = [{ kind: 'org', id: orgId }];
  if (subject.source !== null) out.push({ kind: 'signal_source', id: subject.source });
  if (subject.since !== null || subject.until !== null) {
    out.push({ kind: 'window', id: `${subject.since !== null ? iso(subject.since) : 'start'}..${subject.until !== null ? iso(subject.until) : 'now'}` });
  }
  return out;
}
function subjectKeyOf(subject) {
  const parts = [];
  if (subject.source !== null) parts.push(`source=${subject.source}`);
  if (subject.since !== null) parts.push(`since=${iso(subject.since)}`);
  if (subject.until !== null) parts.push(`until=${iso(subject.until)}`);
  return parts.length ? parts.join('&') : 'org';
}

function build(src) {
  const subject = src.subject || { source: null, since: null, until: null };
  const all = src.items || [];
  const unknowns = [];
  if (src.truncated) unknowns.push({ text: `cannot determine whether the digest is complete: QuoxSignal returned its cap of ${MAX_ITEMS} items and older ones were not read` });
  if (src.undated) unknowns.push({ text: `cannot place ${src.undated} item(s) in the window: they carry no discovered or created time` });

  // Only an item with an id and a revision can be cited; the rest are named as unknowns, never shown uncited.
  const cited = [];
  for (const i of all) {
    if (!i.id) { unknowns.push({ text: 'cannot cite an item QuoxSignal returned without an id: it is left out' }); continue; }
    if (!i.updated_at) { unknowns.push({ about: { kind: 'signal_item', id: i.id }, text: `cannot cite item ${i.id} at a revision: it has no updated_at, so it is left out` }); continue; }
    cited.push({ ...i, cite: { kind: 'signal_item', id: i.id, rev: i.updated_at } });
  }
  cited.sort((a, b) => (b.discovered_at || 0) - (a.discovered_at || 0));

  const relevant = cited.filter((i) => i.triage && i.triage.relevant);
  const failed = cited.filter((i) => i.stage_error);
  const counts = [{ text: `${cited.length} item(s)`, cites: cited.map((i) => i.cite) }];
  for (const st of STAGES) {
    const xs = cited.filter((i) => i.stage === st);
    if (xs.length) counts.push({ text: `${xs.length} ${st}`, cites: xs.map((i) => i.cite) });
  }
  counts.push({ text: `${relevant.length} judged relevant by triage`, cites: relevant.map((i) => i.cite) });
  counts.push({ text: `${failed.length} with a failed stage`, cites: failed.map((i) => i.cite) });

  const attention = failed.map((i) => ({ text: `${i.title ? `"${inert(i.title, 200)}"` : 'untitled post'} · ${inert(i.source || 'no source', 80)} · failed: ${inert(i.stage_error, 200)}`, cites: [i.cite] }));

  const bySource = new Map();
  for (const i of cited) {
    const k = i.source || 'no source recorded';
    if (!bySource.has(k)) bySource.set(k, []);
    bySource.get(k).push(i);
  }
  const sources = [...bySource.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).map(([k, xs]) => ({
    text: `${inert(k, 120)} · ${xs.length} item(s) · ${xs.filter((i) => i.triage && i.triage.relevant).length} relevant`,
    cites: xs.map((i) => i.cite),
  }));

  const shown = cited.slice(0, MAX_ITEMS_SHOWN);
  if (cited.length > shown.length) unknowns.push({ text: `${cited.length - shown.length} older item(s) are counted above but not listed one by one (the list shows the newest ${MAX_ITEMS_SHOWN})` });
  const items = shown.map((i) => {
    const parts = [
      i.title ? `"${inert(i.title, 200)}"` : 'untitled post',
      `source ${inert(i.source || 'not recorded', 80)}`,
      `platform ${inert(i.platform || 'not recorded', 40)}`,
    ];
    if (i.author) parts.push(`by ${inert(i.author, 80)}`);
    parts.push(`stage ${inert(i.stage || 'not recorded', 20)}`);
    if (i.discovered_at) parts.push(`discovered ${iso(i.discovered_at)}`);
    if (!i.triage) parts.push('not triaged');
    else if (i.triage.injection_attempt) {
      parts.push(`triage: ${i.triage.relevant ? 'relevant' : 'not relevant'}, flagged an injection attempt (its text is not shown)`);
      unknowns.push({ about: { kind: 'signal_item', id: i.id }, text: `item ${i.id}: triage flagged an injection attempt, so its verdict text is withheld` });
    } else {
      parts.push(`triage: ${i.triage.relevant ? 'relevant' : 'not relevant'}${i.triage.score !== null ? ` (score ${i.triage.score})` : ''}${i.triage.why ? `, ${inert(i.triage.why, 240)}` : ''}`);
    }
    return { text: parts.join(' · '), cites: [i.cite] };
  });

  // Strictest visibility of every cited source: anything not marked org makes the report private.
  const visibility = cited.every((i) => i.visibility === 'org') ? 'org' : 'private';

  return {
    kind: KIND,
    visibility,
    note_scopes: [],
    subject_key: subjectKeyOf(subject),
    subject: subjectOf(src.orgId, subject),
    sections: [
      { title: 'Counts', items: counts },
      { title: `Needs attention (${attention.length})`, items: attention },
      { title: `By source (${sources.length})`, items: sources },
      { title: `Items (${items.length})`, items },
    ],
    unknowns,
  };
}

/**
 * signal_item: the item read again as ctx.orgId (signalItemEvidencePath forces the org; quox-signal 404s another
 * org's item). found when it still exists, current_rev its updated_at now, changed_since when that moved.
 */
async function resolveSignalItem(c, ctx, deps) {
  if (!deps || typeof deps.signalFetch !== 'function') return { found: null, error: 'unreadable' };
  const r = await signalGet(deps, signalItemEvidencePath(String(c.id), ctx.orgId));
  if (r.status === 404) return { found: false };
  if (!r.ok || !isObj(r.body)) return { found: null, error: 'unreadable' };
  const current = str(r.body.updated_at) || null;
  return { found: true, current_rev: current, changed_since: current !== c.rev };
}

module.exports = { kind: KIND, subjectKeys: SUBJECT_KEYS, parseSubject, load, build, resolveCite: { signal_item: resolveSignalItem } };
