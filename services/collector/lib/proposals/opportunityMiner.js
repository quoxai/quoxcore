'use strict';

/**
 * QINTEL-R2 slice 2: the candidate-only Opportunity miner.
 *
 * Turns observations from the producers (QuoxSignal items, QuoxSEO crawl issues, investigations) into opportunities
 * with status `discovered`, and NOTHING more. It never qualifies, scores, promotes, merges or files a proposal: those
 * are the lifecycle verbs in store.js, run later by an agent (score) or a person (promote). A candidate is only as
 * strong as its evidence, so the miner sets no assessment at all.
 *
 * Rules:
 *   - Every candidate carries a source_ref and at least one evidence ref ({ kind, ref }). An observation with neither
 *     is skipped as weak evidence and not stored.
 *   - Same source_ref in the same org is idempotent: no second row, whatever path filed the first one.
 *   - A near-duplicate by normalised text (a DIFFERENT source_ref) still gets its own row, plus a merge SUGGESTION
 *     event on both histories. Distinct findings are never merged automatically.
 *   - Org scoped on every read and write: ctx.orgId (from the verified token) is the only org; upstream reads carry it.
 *   - A failed read or write is counted distinctly from an empty one.
 *
 * Also mounts the trigger, POST /api/v1/opportunities/mine (what `quox opportunities mine` drives): a person with a
 * live owner or admin role, or the service key. No scheduler runs it.
 */

const crypto = require('crypto');
const S = require('./store.js');

const SOURCES = Object.freeze(['signal', 'seo', 'investigations']);
const MINE_PATH = '/api/v1/opportunities/mine';
const SUMMARY_MAX = 2000;
const MAX_SOURCE_REF = 512;
const MAX_REF = 2048;
const MAX_REFS = 20;
const NEAR_DUP_THRESHOLD = 0.8;
const NEAR_DUP_MIN_TOKENS = 3;
const COMPARE_LIMIT = 500;
const SIGNAL_LIMIT = 500;
const OBJECTIVES_LIMIT = 500;
const SEO_ISSUE_LIMIT = 1000;
const FETCH_TIMEOUT_MS = 10000;
const ISSUE_TYPE_RE = /^[a-z_]{1,64}$/;
const MINED_BY = 'opportunity-miner';

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// ── near-duplicate text ─────────────────────────────────────────────────────
const STOPWORDS = new Set(['a', 'an', 'the', 'on', 'in', 'of', 'for', 'to', 'and', 'or', 'is', 'are', 'be', 'it', 'its', 'with', 'at', 'by', 'from', 'as', 'this', 'that']);

/** Lower case, accents and punctuation stripped, stopwords dropped, whitespace collapsed. */
function normaliseText(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !STOPWORDS.has(w)).join(' ');
}
function tokens(s) { return new Set(normaliseText(s).split(' ').filter(Boolean)); }
/** Jaccard similarity of the normalised token sets, 0..1. */
function similarity(a, b) {
  const ta = a instanceof Set ? a : tokens(a);
  const tb = b instanceof Set ? b : tokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

// ── observation adapters (pure) ─────────────────────────────────────────────
// An observation: { source, source_ref, summary, evidence_refs: [{ kind, ref }], detail? }.

function words(s) { return String(s || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim(); }
const capitalised = (s) => (s ? `${s.charAt(0).toUpperCase()}${s.slice(1)}` : s);

/** One QuoxSEO crawl issue. Its evidence is the crawl that found it; without a crawl id it is weak. null if malformed. */
function observationFromSeoIssue(issue, crawlId) {
  if (!isPlainObject(issue)) return null;
  const type = typeof issue.type === 'string' ? issue.type : '';
  const path = typeof issue.path === 'string' ? issue.path : '';
  if (!ISSUE_TYPE_RE.test(type) || !path.startsWith('/') || path.length > 512) return null;
  const full = `quoxseo:issue:${type}:${path}`;
  // The same ref shape as the QuoxSEO producer (seoProducer.js draftFromIssue), so either path finds the other.
  const sourceRef = full.length <= MAX_SOURCE_REF ? full : `quoxseo:issue:${type}:#${sha256(path).slice(0, 16)}`;
  const severity = typeof issue.severity === 'string' ? issue.severity : null;
  const detail = typeof issue.detail === 'string' ? issue.detail : null;
  const hasCrawl = crawlId !== null && crawlId !== undefined && String(crawlId).trim() !== '';
  return {
    source: 'quoxseo',
    source_ref: sourceRef,
    summary: `QuoxSEO crawl found: ${capitalised(words(type))} on ${path} (${severity || 'unrated'} severity)${detail ? `: ${detail}` : '.'}`.slice(0, SUMMARY_MAX),
    evidence_refs: hasCrawl ? [{ kind: 'quoxseo_crawl', ref: `quoxseo:crawl:${crawlId}` }, { kind: 'page', ref: path }] : [],
    detail: { type, path, severity, detail, crawl_id: hasCrawl ? crawlId : null },
  };
}

/**
 * One QuoxSignal item. A candidate only when triage found it relevant and it is not dismissed (null otherwise). Its
 * evidence is where it came from (url) and the transcript it was judged on (content_hash). An item whose triage flagged
 * an injection attempt carries no evidence refs: its text is not trusted, so it is skipped as weak.
 */
function observationFromSignalItem(item) {
  if (!isPlainObject(item) || !str(item.id)) return null;
  if (item.dismissed === true || item.dismissed_at) return null;
  const t = isPlainObject(item.triage) ? item.triage : null;
  if (!t || t.relevant !== true) return null;
  const refs = [];
  if (!t.injection_attempt) {
    if (str(item.url)) refs.push({ kind: 'url', ref: str(item.url) });
    if (str(item.content_hash)) refs.push({ kind: 'content_hash', ref: str(item.content_hash) });
  }
  const title = str(item.title) || 'untitled post';
  const author = str(item.author);
  const why = str(t.why);
  return {
    source: 'quoxsignal',
    source_ref: `quoxsignal:item:${str(item.id)}`.slice(0, MAX_SOURCE_REF),
    summary: `QuoxSignal: ${title}${author ? ` (${author})` : ''}${why ? `: ${why}` : ''}`.slice(0, SUMMARY_MAX),
    evidence_refs: refs,
    detail: { item_id: str(item.id), platform: item.platform || null, triage_score: Number.isFinite(t.score) ? t.score : null, topics: Array.isArray(t.topics) ? t.topics.slice(0, 20) : [] },
  };
}

/** One investigation (an objective whose metadata.kind is investigation), while it is not cancelled. null otherwise. */
function observationFromInvestigation(objective) {
  if (!isPlainObject(objective) || !str(objective.id)) return null;
  const m = isPlainObject(objective.metadata) ? objective.metadata : {};
  if (m.kind !== 'investigation') return null;
  if (objective.status === 'cancelled') return null;
  const id = str(objective.id);
  const question = str(m.question) || str(objective.title);
  // The NotesQ collection naming of `quox investigate` (cli/lib/commands/investigate.js collectionFor).
  const collection = str(m.collection) || `inv-${id.slice(-8).toLowerCase()}`;
  return {
    source: 'investigation',
    source_ref: `quoxtasks:investigation:${id}`.slice(0, MAX_SOURCE_REF),
    summary: question ? `Investigation: ${question}`.slice(0, SUMMARY_MAX) : '',
    evidence_refs: [{ kind: 'investigation', ref: `quoxtasks:objective:${id}` }, { kind: 'notesq_collection', ref: `notesq:collection:${collection}` }],
    detail: { objective_id: id, objective_status: objective.status || null, stage: m.stage || null },
  };
}

// ── the core ────────────────────────────────────────────────────────────────

function cleanRefs(refs) {
  if (!Array.isArray(refs)) return [];
  return refs
    .filter((r) => isPlainObject(r) && str(r.kind) && str(r.ref))
    .slice(0, MAX_REFS)
    .map((r) => ({ kind: str(r.kind).slice(0, 64), ref: str(r.ref) }));
}
function zeroCounts() { return { scanned: 0, created: 0, duplicate: 0, merge_suggested: 0, skipped_weak_evidence: 0, invalid: 0, failed: 0 }; }

/**
 * Mine a batch of observations into `discovered` opportunities for ctx.orgId.
 * counts: scanned = created + duplicate + skipped_weak_evidence + invalid + failed; merge_suggested counts the
 * created rows that also got a merge suggestion. dryRun writes nothing and reports what would happen.
 * Returns { counts, candidates: [{ source, source_ref, outcome, opportunity_id?, into?, similarity?, error? }] }.
 */
function mineObservations(db, ctx, observations, { dryRun = false, now = Date.now() } = {}) {
  S.requireCtx(ctx);
  const counts = zeroCounts();
  const candidates = [];
  const list = Array.isArray(observations) ? observations : [];
  // Open opportunities of THIS org only, for near-duplicate suggestions; batch-created rows join as they land.
  const pool = S.listOpportunities(db, ctx, { limit: COMPARE_LIMIT })
    .filter((o) => S.OPP_OPEN.includes(o.status))
    .map((o) => ({ id: o.id, source_ref: o.source_ref, toks: tokens(o.summary) }));
  const seenRefs = new Set();
  let virtual = 0;

  for (const o of list) {
    counts.scanned += 1;
    const source = isPlainObject(o) ? str(o.source) || 'unknown' : 'unknown';
    const sourceRef = isPlainObject(o) ? str(o.source_ref) : '';
    const summary = isPlainObject(o) ? str(o.summary).slice(0, SUMMARY_MAX) : '';
    const refs = isPlainObject(o) ? cleanRefs(o.evidence_refs) : [];
    const base = { source, source_ref: sourceRef || null };
    if (!isPlainObject(o) || !summary) { counts.invalid += 1; candidates.push({ ...base, outcome: 'invalid' }); continue; }
    if (!sourceRef || sourceRef.length > MAX_SOURCE_REF || !refs.length) {
      counts.skipped_weak_evidence += 1;
      candidates.push({ ...base, outcome: 'skipped_weak_evidence' });
      continue;
    }
    if (seenRefs.has(sourceRef)) { counts.duplicate += 1; candidates.push({ ...base, outcome: 'duplicate' }); continue; }
    const prior = S.opportunityBySourceRef(db, ctx, sourceRef);
    if (prior) {
      seenRefs.add(sourceRef);
      counts.duplicate += 1;
      candidates.push({ ...base, outcome: 'duplicate', opportunity_id: prior.id });
      continue;
    }
    const toks = tokens(summary);
    let best = null;
    if (toks.size >= NEAR_DUP_MIN_TOKENS) {
      for (const p of pool) {
        if (p.source_ref === sourceRef) continue;
        const sim = similarity(toks, p.toks);
        if (sim >= NEAR_DUP_THRESHOLD && (!best || sim > best.sim)) best = { id: p.id, sim };
      }
    }
    const sim = best ? Math.round(best.sim * 100) / 100 : null;
    if (dryRun) {
      seenRefs.add(sourceRef);
      virtual += 1;
      const id = `dry_${virtual}`;
      pool.push({ id, source_ref: sourceRef, toks });
      counts.created += 1;
      if (best) counts.merge_suggested += 1;
      candidates.push({ ...base, outcome: best ? 'merge_suggested' : 'created', ...(best ? { into: best.id, similarity: sim } : {}) });
      continue;
    }
    let created;
    try {
      const evidence = { source, evidence_refs: refs, ...(isPlainObject(o.detail) ? { observed: o.detail } : {}), mined_by: MINED_BY };
      created = S.createOpportunity(db, ctx, { summary, source_ref: sourceRef, evidence, producer_key: `mined:${sha256(`${sourceRef}`).slice(0, 40)}` }, { now });
    } catch (err) {
      counts.failed += 1;
      candidates.push({ ...base, outcome: 'failed', error: (err && err.code) || 'write_failed' });
      continue;
    }
    seenRefs.add(sourceRef);
    if (!created.created) { counts.duplicate += 1; candidates.push({ ...base, outcome: 'duplicate', opportunity_id: created.opportunity.id }); continue; }
    const id = created.opportunity.id;
    counts.created += 1;
    pool.push({ id, source_ref: sourceRef, toks });
    if (best) {
      try {
        S.suggestOpportunityMerge(db, ctx, id, best.id, { similarity: sim, basis: 'normalised_text' }, { now });
        counts.merge_suggested += 1;
        candidates.push({ ...base, outcome: 'merge_suggested', opportunity_id: id, into: best.id, similarity: sim });
      } catch (err) {
        // The row is written; only the suggestion failed. Say so rather than hide it.
        candidates.push({ ...base, outcome: 'created', opportunity_id: id, suggestion_error: (err && err.code) || 'suggest_failed' });
      }
      continue;
    }
    candidates.push({ ...base, outcome: 'created', opportunity_id: id });
  }
  return { counts, candidates };
}

// ── reading the producers (org scoped, GET only) ────────────────────────────

function defaultUrls() {
  return {
    seoUrl: String(process.env.QUOXSEO_URL || 'http://quoxseo:3110'),
    signalUrl: String(process.env.QUOXSIGNAL_URL || 'http://host.docker.internal:3108'),
    tasksUrl: `http://${process.env.TASKS_HOST || 'tasks'}:${process.env.TASKS_PORT || '3104'}`,
  };
}
const trimUrl = (u) => String(u || '').replace(/\/+$/, '');

async function getJson(fetchImpl, url, headers, what) {
  let resp;
  try {
    resp = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`${what} could not be reached (${(err && (err.code || err.name)) || 'error'})`);
  }
  if (!resp || !resp.ok) throw new Error(`${what} answered ${resp ? resp.status : 'nothing'}`);
  const body = await resp.json().catch(() => null);
  if (body === null) throw new Error(`${what} returned an unreadable body`);
  return body;
}

const READERS = {
  // QuoxSEO: the latest crawl's issues for the org (the same GET the SEO producer reads).
  async seo(orgId, d) {
    const body = await getJson(d.fetchImpl, `${trimUrl(d.seoUrl)}/api/v1/issues?limit=${SEO_ISSUE_LIMIT}`, { 'X-Quoxseo-Org': orgId }, 'QuoxSEO');
    if (!isPlainObject(body) || !Array.isArray(body.issues)) throw new Error('QuoxSEO returned an unreadable issue list');
    return body.issues.map((i) => observationFromSeoIssue(i, body.crawl_id)).map((o) => o || { source: 'quoxseo', source_ref: null, summary: '', evidence_refs: [] });
  },
  // QuoxSignal: the org's items (org_id forced to the caller's org, as the proxy does); relevant ones only.
  async signal(orgId, d) {
    const { scopeSignalTargetToOrg } = require('../signalOrgScope.js');
    const body = await getJson(d.fetchImpl, `${trimUrl(d.signalUrl)}${scopeSignalTargetToOrg(`/api/v1/items?limit=${SIGNAL_LIMIT}`, orgId)}`, {}, 'QuoxSignal');
    if (!isPlainObject(body) || !Array.isArray(body.items)) throw new Error('QuoxSignal returned an unreadable item list');
    return body.items.map(observationFromSignalItem).filter(Boolean);
  },
  // Investigations: the org's objectives whose metadata.kind is investigation, not cancelled.
  async investigations(orgId, d, ctx) {
    const headers = { 'X-Org-Id': orgId, 'X-User-Id': (ctx && ctx.userId) || '', 'X-Service-Key': d.serviceKey || '' };
    const body = await getJson(d.fetchImpl, `${trimUrl(d.tasksUrl)}/api/objectives?limit=${OBJECTIVES_LIMIT}`, headers, 'the objectives list');
    const list = Array.isArray(body) ? body : (isPlainObject(body) && Array.isArray(body.objectives) ? body.objectives : null);
    if (!list) throw new Error('the objectives list was unreadable');
    return list.map(observationFromInvestigation).filter(Boolean);
  },
};

/**
 * Read the asked-for sources (one, or all three) as ctx.orgId and mine what they hold. A source that cannot be read
 * is { ok: false, error } and counts in counts.sources_failed: never an empty source.
 */
async function mineSources(db, ctx, { source, dryRun = false } = {}, deps = {}) {
  S.requireCtx(ctx);
  if (source !== undefined && source !== null && !SOURCES.includes(source)) {
    throw new S.ProposalError('invalid_input', 400, `source must be one of ${SOURCES.join(', ')}`);
  }
  const d = { ...defaultUrls(), fetchImpl: (u, o) => fetch(u, o), serviceKey: process.env.INTERNAL_SERVICE_KEY || '', ...deps };
  const wanted = source ? [source] : SOURCES.slice();
  const sources = {};
  const observations = [];
  let failed = 0;
  for (const name of wanted) {
    try {
      const obs = await READERS[name](ctx.orgId, d, ctx);
      sources[name] = { ok: true, scanned: obs.length };
      observations.push(...obs);
    } catch (err) {
      failed += 1;
      sources[name] = { ok: false, error: String((err && err.message) || err).slice(0, 300) };
    }
  }
  const r = mineObservations(db, ctx, observations, { dryRun });
  return { dry_run: !!dryRun, counts: { ...r.counts, sources_failed: failed }, sources, candidates: r.candidates };
}

// ── the trigger route ───────────────────────────────────────────────────────

/**
 * POST /api/v1/opportunities/mine { source?: signal|seo|investigations, dry_run?: boolean }.
 * A person with an owner or admin token role AND live role, or the service key (org from resolveCallerOrgId). An
 * agent is refused: the miner writes on the org's behalf, so a person or the platform starts it. 200 with counts
 * when at least one source was read; 502 sources_unavailable when every asked-for source failed.
 */
function mount(app, deps = {}) {
  const R = require('./routes.js');
  const D = require('./decision.js');
  const auth = deps.requireServiceOrUserAuth();
  const resolveOrg = deps.resolveCallerOrgId || require('../callerOrgScope.js').resolveCallerOrgId;
  const roleOf = deps.callerOrgRole || require('../roleToolCap.js').callerOrgRole;
  const liveMembership = deps.liveMembership || R.defaultLiveMembership;
  const sourceDeps = deps.sourceDeps || {};

  app.post(MINE_PATH, auth, async (req, res) => {
    const body = req.body || {};
    const bad = S.forbiddenProducerFields(body);
    if (bad.length) return res.status(422).json({ error: 'producer_field_forbidden', message: 'these fields are set by the platform', fields: bad });
    const source = body.source === undefined || body.source === null ? undefined : body.source;
    if (source !== undefined && !SOURCES.includes(source)) return res.status(400).json({ error: 'invalid_input', message: `source must be one of ${SOURCES.join(', ')}` });
    if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') return res.status(400).json({ error: 'invalid_input', message: 'dry_run must be true or false' });
    if (!S.isReady()) return res.status(503).json({ error: 'storage_unavailable' });
    const ctx = R.ctxFrom(req, resolveOrg);
    if (!ctx.actorKind) return res.status(401).json({ error: 'actor_required' });
    if (!ctx.orgId) return res.status(400).json({ error: 'org_context_required' });
    if (ctx.actorKind === 'agent') return res.status(403).json({ error: 'person_or_service_required', message: 'an agent cannot start the miner; a person with an owner or admin role, or the platform, does' });
    if (ctx.actorKind === 'human') {
      if (!ctx.userId) return res.status(401).json({ error: 'actor_required' });
      if (!D.DECIDER_ROLES.has(String(roleOf(req) || '').trim().toLowerCase())) return res.status(403).json({ error: 'mine_forbidden', message: 'only an org owner or admin can run the opportunity miner' });
      const live = await R.liveMemberGate(liveMembership, ctx, res, (r) => D.DECIDER_ROLES.has(r));
      if (!live) return undefined;
    }
    try {
      const out = await mineSources(S.handle(), ctx, { source, dryRun: body.dry_run === true }, sourceDeps);
      const asked = Object.keys(out.sources).length;
      if (asked > 0 && out.counts.sources_failed === asked) {
        return res.status(502).json({ error: 'sources_unavailable', message: 'no source could be read, so nothing was mined', ...out });
      }
      return res.status(200).json(out);
    } catch (err) {
      if (err instanceof S.ProposalError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.extra });
      console.error('[Proposals] opportunity mine failed:', err && err.message);
      return res.status(500).json({ error: 'mine_failed' });
    }
  });
}

module.exports = {
  SOURCES, MINE_PATH, NEAR_DUP_THRESHOLD, mount,
  normaliseText, similarity,
  observationFromSeoIssue, observationFromSignalItem, observationFromInvestigation,
  mineObservations, mineSources,
};
