'use strict';

/**
 * QINTEL-R4 QuoxReports HTTP surface (what `quox reports` drives).
 *
 *   POST /api/v1/reports        { kind: investigation-briefing, subject: <investigation id> }
 *                               { kind: opportunity-portfolio }            (the subject is the caller's org)
 *                               { kind: proposals-summary, subject?: { since?, until?, producer? } }
 *                               { kind: signal-digest, subject?: { source?, since?, until? } }
 *                               { kind: plan-progress, subject: { stream } | { roadmap } }
 *                               (each kind's subject rules live in its module under lib/reports/kinds)
 *                               201 { report }. A regenerate is a NEW report linked to the previous one.
 *   GET  /api/v1/reports        ?kind= &subject=   summaries, newest first
 *   GET  /api/v1/reports/:id    { report, cite_resolution }: the stored report exactly as written, plus each cited
 *                               source resolved at the cited revision against its store as it stands now
 *
 * The org comes from resolveCallerOrgId (the verified token), the actor kind from the credential class. Generating
 * only reads its sources, so persons (live, active members) and agents may both generate. A body carries kind and
 * subject only: org, generator, sections or any other field is 422. Another org's report or subject is 404.
 * Reports are immutable (lib/reports/store.js triggers): there is no update or delete route.
 */

const R = require('./store.js');
const A = require('./adapters.js');
const K = require('./kinds/index.js');
const { ctxFrom, personLiveGate, defaultLiveMembership } = require('../proposals/routes.js');
const { resolveCallerOrgId: realResolveCallerOrgId } = require('../callerOrgScope.js');

const BASE = '/api/v1/reports';
const BODY_KEYS = new Set(['kind', 'subject']);
const MAX_RESOLVE = 200;
const SOURCE_UNAVAILABLE = { error: 'subject_store_unavailable', message: 'could not read the opportunities store; nothing was written, try again' };

function fail(res, err) {
  if (err && typeof err.status === 'number' && typeof err.code === 'string' && err.status >= 400 && err.status < 600) {
    return res.status(err.status).json({ error: err.code, message: err.message, ...(err.extra || {}) });
  }
  console.error('[Reports] error:', err && err.message);
  return res.status(500).json({ error: 'reports_failed' });
}

function proposalsDb(P) {
  if (!P || typeof P.isReady !== 'function' || !P.isReady()) throw new R.ReportError(SOURCE_UNAVAILABLE.error, 503, SOURCE_UNAVAILABLE.message);
  try { return P.handle(); } catch { throw new R.ReportError(SOURCE_UNAVAILABLE.error, 503, SOURCE_UNAVAILABLE.message); }
}

/**
 * Each distinct cite resolved at its cited revision. Never fails the read: an unreadable source is found: null.
 *   opportunity        found (the cited history event exists), status_at_rev, current_rev, current_status, changed_since
 *   proposal           found (that revision exists), current_revision, current_state
 *   decision_receipt   found (the receipt exists on a proposal the same report cites)
 *   note               found (NotesQ has that revision for the caller)
 *   objective, brain_decision, org   resolvable: false (no revision counter to resolve against)
 */
async function resolveCites(report, ctx, { P, resolveNoteRevision, ...kindDeps }) {
  const cites = (report.source_revisions || []).slice(0, MAX_RESOLVE);
  // A kind's own resolvers (lib/reports/kinds) get its upstream readers and one cache per resolution pass.
  const cache = new Map();
  const out = [];
  let db = null;
  try { db = proposalsDb(P); } catch { db = null; }
  const citedProposals = cites.filter((c) => c.kind === 'proposal').map((c) => c.id);
  for (const c of cites) {
    const base = { kind: c.kind, id: c.id, rev: c.rev };
    try {
      if (c.kind === 'opportunity') {
        if (!db) { out.push({ ...base, found: null, error: 'unreadable' }); continue; }
        let got;
        try { got = P.getOpportunity(db, ctx, c.id); } catch (err) {
          if (err && err.status === 404) { out.push({ ...base, found: false }); continue; }
          throw err;
        }
        const events = got.events || [];
        const last = events.length ? events[events.length - 1] : null;
        const at = c.rev === null ? null : events.find((e) => e.id === c.rev) || null;
        out.push({
          ...base,
          found: c.rev === null ? events.length === 0 : !!at,
          status_at_rev: at ? (at.to_status || at.from_status || null) : null,
          current_rev: last ? last.id : null,
          current_status: got.opportunity.status,
          changed_since: (last ? last.id : null) !== c.rev,
        });
      } else if (c.kind === 'proposal') {
        if (!db) { out.push({ ...base, found: null, error: 'unreadable' }); continue; }
        let p;
        try { p = P.getProposal(db, ctx, c.id); } catch (err) {
          if (err && err.status === 404) { out.push({ ...base, found: false }); continue; }
          throw err;
        }
        out.push({ ...base, found: !!P.revisionRow(db, ctx.orgId, c.id, c.rev), current_revision: p.current_revision, current_state: p.effective_state });
      } else if (c.kind === 'decision_receipt') {
        if (!db) { out.push({ ...base, found: null, error: 'unreadable' }); continue; }
        let found = false;
        for (const pid of citedProposals) {
          try { if (P.listReceipts(db, ctx, pid).some((r) => r.receipt_id === c.id && r.revision === c.rev)) { found = true; break; } } catch (err) { if (!err || err.status !== 404) throw err; }
        }
        out.push({ ...base, found });
      } else if (c.kind === 'note') {
        const r = await resolveNoteRevision(ctx, c.id, c.rev);
        out.push({ ...base, found: r && typeof r.found === 'boolean' ? r.found : null, ...(r && r.error ? { error: r.error } : {}) });
      } else {
        const custom = K.resolverFor(c.kind);
        if (custom) out.push({ ...base, ...(await custom(c, ctx, { P, db, report, cache, ...kindDeps })) });
        else out.push({ ...base, resolvable: false });
      }
    } catch {
      out.push({ ...base, found: null, error: 'unreadable' });
    }
  }
  return out;
}

function mount(app, deps = {}) {
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || realResolveCallerOrgId;
  const liveMembership = deps.liveMembership || defaultLiveMembership;
  const P = deps.proposalsStore || require('../proposals/store.js');
  const loadInvestigation = deps.loadInvestigation || ((ctx, id) => A.loadInvestigation(ctx, id));
  const resolveNoteRevision = deps.resolveNoteRevision || ((ctx, id, rev) => A.resolveNoteRevision(ctx, id, rev));
  // QINTEL R5: the upstream readers the signal-digest and plan-progress kinds use (injected in tests, never a live
  // network there). Each reads with the org from ctx only.
  const kindDeps = {
    signalFetch: deps.signalFetch || ((u, o) => fetch(u, o)),
    signalUrl: deps.signalUrl || String(process.env.QUOXSIGNAL_URL || 'http://host.docker.internal:3108'),
    quoxplanGet: deps.quoxplanGet || ((p, ctx) => require('../quoxplanTools.js').quoxplanGet(p, ctx)),
  };

  const prelude = (req, res) => {
    if (!R.isReady()) { res.status(503).json({ error: 'storage_unavailable' }); return null; }
    const ctx = ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) { res.status(401).json({ error: 'actor_required' }); return null; }
    if (!ctx.orgId) { res.status(400).json({ error: 'org_context_required' }); return null; }
    return ctx;
  };
  const q = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

  app.post(BASE, auth, async (req, res) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const bad = Object.keys(body).filter((k) => !BODY_KEYS.has(k));
    if (bad.length) return res.status(422).json({ error: 'field_forbidden', message: 'a generate request carries kind and subject only; the org, the generator and the content are set by the platform', fields: bad });
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    const kind = q(body.kind);
    const mod = kind ? K.get(kind) : null;
    if (!mod) return res.status(400).json({ error: 'invalid_input', message: `kind must be one of ${R.KINDS.join(', ')}` });
    try {
      // The kind registry (lib/reports/kinds) owns each kind's subject rules, its reads and its rendering.
      const subject = mod.parseSubject(body.subject);
      const sources = await mod.load(ctx, subject, { P, proposalsDb: () => proposalsDb(P), loadInvestigation, ...kindDeps });
      const rendered = mod.build(sources);
      return res.status(201).json({ report: R.insertReport(R.handle(), ctx, rendered) });
    } catch (err) { return fail(res, err); }
  });

  app.get(BASE, auth, async (req, res) => {
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      return res.json({ reports: R.listReports(R.handle(), ctx, { kind: q(req.query.kind), subject: q(req.query.subject) }) });
    } catch (err) { return fail(res, err); }
  });

  app.get(`${BASE}/:id`, auth, async (req, res) => {
    const ctx = prelude(req, res);
    if (!ctx) return undefined;
    if (!(await personLiveGate(liveMembership, ctx, res))) return undefined;
    try {
      const report = R.getReport(R.handle(), ctx, req.params.id);
      const cite_resolution = await resolveCites(report, ctx, { P, resolveNoteRevision, ...kindDeps });
      return res.json({ report, cite_resolution });
    } catch (err) { return fail(res, err); }
  });
}

module.exports = { BASE, mount, resolveCites };
