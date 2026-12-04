'use strict';

/**
 * LUCID-INTELLIGENCE LI-3: build the brief for one person. Reads the situation WITHOUT moving
 * any cursor (a brief never marks anything seen), adds the LI-2 insights that person can see,
 * and composes. Never calls a model. If the World Model or insights are unavailable, the brief
 * still composes from the situation alone and says so in `degraded`: core awareness never
 * depends on the intelligence layer being up.
 */

const { composeBrief } = require('./briefComposer.js');

const SURFACES = ['voice', 'cli', 'chat', 'dashboard'];

/**
 * LI-4: is the goal-aware Value scorer on for this org? The org's LUCID setting `value_scorer`
 * (herald settings, same switch family as the LI-2 `reasoner`). Off by default; any read failure
 * means off, so the brief falls back to the LI-3 order.
 */
function valueScorerEnabled(orgId, { getSettings } = {}) {
  try {
    const s = (getSettings || ((o) => require('../herald.js').getSettings(o)))(orgId) || {};
    // LI-4 tiers: goal ranking is a Pro switch. Stored on but not on this org's plan (or the plan
    // was never confirmed, or the check failed) means off, whatever the setting says.
    return s.value_scorer === true && require('../planGate.js').isProCached(orgId);
  } catch { return false; }
}

/**
 * LI-4 tiers: before a synchronous brief, confirm this org's plan when it has a Pro switch stored on,
 * so a cold collector does not drop goal ranking for a Pro org. Orgs with both switches off never
 * consult the plan. Never throws (a failed check reads as not entitled, counted in planGate).
 */
async function warmPlanFor(orgId, { getSettings } = {}) {
  try {
    const s = (getSettings || ((o) => require('../herald.js').getSettings(o)))(orgId) || {};
    if (s.value_scorer === true || s.focus_budget === true) await require('../planGate.js').refresh(orgId);
  } catch { /* settings unreadable: the brief reads both switches as off */ }
}

function briefFor(ctx, { surface = 'cli', detail = 2, now = Date.now(), getSettings } = {}) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) {
    const e = new Error('an authenticated org is required'); e.status = 400; e.code = 'org_context_required'; throw e;
  }
  const s = SURFACES.includes(surface) ? surface : 'cli';
  const d = [1, 2, 3].includes(Number(detail)) ? Number(detail) : 2;
  const { situationFor } = require('../routes.js');
  const viewer = ctx.userId ? `user:${ctx.userId}` : 'owner';
  const sit = situationFor(ctx.orgId, { viewer, surface: 'brief', advance: false }).situation;
  let insights = [];
  const degraded = [];
  try {
    const W = require('./worldStore.js');
    if (W.isReady()) insights = require('./insightStore.js').listInsights({ orgId: ctx.orgId, userId: ctx.userId || null });
    else degraded.push('goals unavailable');
  } catch (err) {
    degraded.push('goals unavailable');
    console.warn('[LUCID brief] insights unavailable, composing from the situation alone:', err && err.message);
  }
  // LI-4: the person's goals and own feedback feed the Value scorer, only when the org switched it on.
  let value = null;
  if (!degraded.length && valueScorerEnabled(ctx.orgId, { getSettings })) {
    try {
      const W = require('./worldStore.js');
      const goals = W.list({ orgId: ctx.orgId, userId: ctx.userId || null, actorKind: 'service' }, { limit: 500 })
        .filter((e) => e.kind === 'goal' || e.kind === 'initiative');
      value = { goals, feedback: require('./insightStore.js').myFeedback({ orgId: ctx.orgId, userId: ctx.userId || null }) };
    } catch (err) {
      degraded.push('value ranking unavailable');
      console.warn('[LUCID brief] value scorer inputs unavailable, keeping the default order:', err && err.message);
    }
  }
  const scope = ctx.userId ? { type: 'user', user_id: ctx.userId } : { type: 'org' };
  const brief = composeBrief({ orgId: ctx.orgId, scope, situation: sit, insights, surface: s, detail: d, now, value });
  // LI-4 Focus: what the herald held back for this person's brief (only when the org switched focus_budget on).
  const held = require('../herald.js').focusHeldForBrief(ctx.orgId, ctx.userId || null, { now, getSettings });
  const out = held > 0 ? { ...brief, held_for_brief: { count: held, line: `I held ${held} item${held === 1 ? '' : 's'} for your brief.` } } : brief;
  return degraded.length ? { ...out, degraded } : out;
}

// ---------------------------------------------------------------------------------------------
// AQ-9H LADON Phase 3 (plan v6.2 3.1.3): the OFFICE brief for one person. Each adapter returns
// {items[], coverage: {state: ok|stale|down|not_connected, as_of, error_class}}; the ONE composer
// (composeBrief, profile 'office') words and ranks them. Zero model calls. Every adapter here is a
// READ: nothing below writes, moves a cursor or sends anything.
// ---------------------------------------------------------------------------------------------

const ADAPTER_WAIT_MS = 2 * 60 * 1000; // a slower source is `down` for this brief, which issues `partial`
const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;

const okCov = (now) => ({ state: 'ok', as_of: new Date(now).toISOString() });
const downCov = (error_class) => ({ state: 'down', as_of: null, error_class });
const notConnected = (note) => ({ items: [], coverage: { state: 'not_connected', as_of: null, note } });

function authBase(deps) {
  return deps.authBaseUrl || process.env.AUTH_SERVICE_URL || 'http://auth:3101';
}

async function authGet(path, ctx, deps, timeoutMs) {
  if (!ctx.token) { const e = new Error('no person token on this request'); e.error_class = 'no_person_token'; throw e; }
  const res = await (deps.fetchImpl || fetch)(`${authBase(deps)}${path}`, {
    headers: { Authorization: `Bearer ${ctx.token}` }, signal: AbortSignal.timeout(timeoutMs),
  });
  // An error body is not data: only a 2xx is read.
  if (!res.ok) { const e = new Error(`auth answered ${res.status}`); e.error_class = `http_${res.status}`; throw e; }
  return res.json();
}

/** The person's own promises: due within a week, at risk, or owed to them. Agent promises are not theirs. */
function commitmentsAdapter(ctx, now) {
  const store = require('../../commitments/store.js');
  const rows = store.listCommitments({ orgId: ctx.orgId, principalUserId: ctx.userId }, { limit: 200 });
  const items = rows
    .filter((r) => (r.direction === 'i_owe' || r.direction === 'owed_to_me') && (r.status === 'open' || r.status === 'at_risk'))
    .map((r) => ({ id: r.commitment_id, what: r.what, direction: r.direction, status: r.status,
      due_at: r.due_at ? Date.parse(r.due_at) : null, counterparty: r.counterparty_label || null }))
    .filter((r) => r.status === 'at_risk' || (Number.isFinite(r.due_at) && r.due_at <= now + WEEK_MS));
  return { items, coverage: okCov(now) };
}

/** Shared mapping: the task pages (todo, doing) to the items due today or past their date. */
function mapActionPages(pages, now) {
  const today = new Date(now).toISOString().slice(0, 10);
  const items = [];
  for (const body of pages) {
    for (const a of (body && (body.items || body.actions)) || []) {
      const due = String(a.dueDate || a.due_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due) || due > today) continue;
      items.push({ id: a.id, title: a.title, due_at: Date.parse(`${due}T23:59:59Z`) });
    }
  }
  return items;
}

/** Shared mapping: auth's open approvals body to brief items, with expiry and risk. */
function mapApprovals(body) {
  return ((body && body.approvals) || []).map((a) => {
    const it = a.item || {};
    return { id: a.approvalId || a.id, what: approvalWhatWords(a, it), risk: (it.payload && it.payload.risk) || it.priority || null,
      expires_at: it.due_at ? Date.parse(it.due_at) : null };
  });
}

/** Tasks assigned to the person that are due today or past their date (auth's Action-Q, as the person). */
async function actionsAdapter(ctx, now, deps, timeoutMs) {
  const org = encodeURIComponent(ctx.orgId);
  const pages = await Promise.all(['todo', 'doing'].map((st) => authGet(`/api/orgs/${org}/actions?assigned_to=me&status=${st}&limit=100`, ctx, deps, timeoutMs)));
  return { items: mapActionPages(pages, now), coverage: okCov(now) };
}

/** A CLI-write approval names its command in `path=["a","b"]`; say what that command does, from the CLI's own description. */
function approvalWhatWords(a, it) {
  const p = (it && it.payload) || {};
  const text = [p.what && p.what.summary, a.title, it && it.title].filter((x) => typeof x === 'string').join(' ');
  if (p.toolName === 'quox_cli_write' || /quox_cli_write/.test(text)) {
    const m = text.match(/path=(\[[^\]]*\])/);
    if (m) {
      try {
        const leaf = JSON.parse(m[1]).join(' ');
        const tree = require('../../../config/cliLeafTree.json');
        const d = tree.leaves && tree.leaves[leaf] && tree.leaves[leaf].description;
        if (typeof d === 'string' && d) return d.replace(/[.\s]+$/, '').replace(/^[A-Z]/, (c) => c.toLowerCase());
      } catch { /* unparseable path: fall through to the title */ }
    }
  }
  return a.title || (it && it.title) || '';
}

/** Approval cards the person may decide (auth's open approvals, as the person), with expiry and risk. */
async function approvalsAdapter(ctx, now, deps, timeoutMs) {
  const body = await authGet(`/api/orgs/${encodeURIComponent(ctx.orgId)}/approvals/open`, ctx, deps, timeoutMs);
  return { items: mapApprovals(body), coverage: okCov(now) };
}

/** AQ-9H LADON Phase 5: the raw open-approvals body for the person, read with their own bearer (GET /api/v1/ladon/approvals). */
async function readOpenApprovals(ctx, { deps = {}, timeoutMs = ADAPTER_WAIT_MS } = {}) {
  return authGet(`/api/orgs/${encodeURIComponent(ctx.orgId)}/approvals/open`, ctx, deps, timeoutMs);
}

/**
 * The scheduled brief has no person's bearer: it reads the same two sources through auth's
 * INTERNAL per-person routes with the service key. The key goes into a header only, never into a
 * log line or an error message. Status is checked before parse: a non-2xx is a failure with
 * error_class http_<status>, never an empty source.
 */
async function internalAuthGet(path, deps, timeoutMs) {
  const key = deps.serviceKey !== undefined ? deps.serviceKey : process.env.INTERNAL_SERVICE_KEY;
  if (!key) { const e = new Error('INTERNAL_SERVICE_KEY not configured'); e.error_class = 'no_service_key'; throw e; }
  const res = await (deps.fetchImpl || fetch)(`${authBase(deps)}${path}`, {
    headers: { 'x-service-key': key }, signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) { const e = new Error(`auth answered ${res.status}`); e.error_class = `http_${res.status}`; throw e; }
  return res.json();
}

/**
 * AQ-9H LADON Phase 7 slice 1: the raw open-approvals body for ONE person through auth's internal per-person route
 * (the agent tool ladon_review has no person bearer, exactly like the scheduled brief). ctx.userId is the principal
 * from the agent ctx only; a non-2xx is a failure with error_class http_<status>, never an empty list.
 */
async function readOpenApprovalsInternal(ctx, { deps = {}, timeoutMs = ADAPTER_WAIT_MS } = {}) {
  return internalAuthGet(`/api/internal/orgs/${encodeURIComponent(ctx.orgId)}/users/${encodeURIComponent(ctx.userId)}/approvals/open`, deps, timeoutMs);
}

/** {approvals, actions} adapters for the scheduled brief (deps.adapters for officeBriefFor). */
function internalAdapters(ctx, now, deps = {}) {
  const wait = Number.isFinite(deps.waitMs) ? deps.waitMs : ADAPTER_WAIT_MS;
  const base = `/api/internal/orgs/${encodeURIComponent(ctx.orgId)}/users/${encodeURIComponent(ctx.userId)}`;
  return {
    approvals: async () => ({ items: mapApprovals(await internalAuthGet(`${base}/approvals/open`, deps, wait)), coverage: okCov(now) }),
    actions: async () => {
      const pages = await Promise.all(['todo', 'doing'].map((st) => internalAuthGet(`${base}/actions?status=${st}&assigned_to=me&limit=100`, deps, wait)));
      return { items: mapActionPages(pages, now), coverage: okCov(now) };
    },
  };
}

/**
 * AQ-9H LADON Phase 6 slice 4 (plan 3.1.4, brief source "delegations: open hand-offs past deadline"): the person's
 * own hand-offs that did not come back by their deadline, from the durable store (lib/ladon/delegations.js): late and
 * re-raised rows, plus open rows already past their deadline that no sweep has marked yet. A READ (list only). A
 * store that throws is `down` (the composer says it cannot see your hand-offs), never an empty ok. No task text
 * exists to read: each item is the handle (the cite), the assistant it went to, its state and deadline.
 */
function delegationsAdapter(ctx, now) {
  const ds = require('../../ladon/delegations.js');
  const who = { orgId: ctx.orgId, principalUserId: ctx.userId };
  const late = ds.list({ ...who, late: true });
  const overdueOpen = ds.list({ ...who, state: 'open' }).filter((r) => Number.isFinite(r.deadline_at) && r.deadline_at < now);
  const items = [...late, ...overdueOpen].map((r) => ({ id: r.handle, to: r.to_agent, state: r.state, deadline_at: r.deadline_at, reraised_at: r.reraised_at }));
  return { items, coverage: okCov(now) };
}

function goalsAdapter(ctx, now) {
  const W = require('./worldStore.js');
  if (!W.isReady()) return { items: [], insights: [], coverage: downCov('world_model_not_ready') };
  const insights = require('./insightStore.js').listInsights({ orgId: ctx.orgId, userId: ctx.userId });
  return { items: [], insights, coverage: okCov(now) };
}

function bounded(promiseFn, ms) {
  let t;
  return Promise.race([
    Promise.resolve().then(promiseFn),
    new Promise((_, rej) => { t = setTimeout(() => { const e = new Error('source did not answer in time'); e.error_class = 'timeout'; rej(e); }, ms); }),
  ]).finally(() => clearTimeout(t));
}

/**
 * The office brief for the signed-in person. ctx: {orgId, userId, token?, actorKind}. A person is
 * REQUIRED: there is no 'owner' fallback, an office brief is always one person's.
 */
async function officeBriefFor(ctx, { surface = 'cli', detail = 2, now = Date.now(), deps = {} } = {}) {
  if (!ctx || typeof ctx.orgId !== 'string' || !ctx.orgId) {
    const e = new Error('an authenticated org is required'); e.status = 400; e.code = 'org_context_required'; throw e;
  }
  if (typeof ctx.userId !== 'string' || !ctx.userId) {
    const e = new Error('an office brief is one person\'s: no person on this request'); e.status = 400; e.code = 'person_required'; throw e;
  }
  const s = SURFACES.includes(surface) ? surface : 'cli';
  const d = [1, 2, 3].includes(Number(detail)) ? Number(detail) : 2;
  const wait = Number.isFinite(deps.waitMs) ? deps.waitMs : ADAPTER_WAIT_MS;
  const adapters = {
    approvals: () => approvalsAdapter(ctx, now, deps, wait),
    commitments: () => commitmentsAdapter(ctx, now),
    actions: () => actionsAdapter(ctx, now, deps, wait),
    goals: () => goalsAdapter(ctx, now),
    // Hand-offs are recorded only while lucid-world is open (beginLadonHandoff), so they are a source only then.
    ...(require('./worldStore.js').isReady() ? { delegations: () => delegationsAdapter(ctx, now) } : {}),
    ...(deps.adapters || {}),
  };
  // Test orgs only: one source made to fail on purpose (org setting FIXTURE_FAIL_SOURCE) when the fixture gate is open.
  try {
    const gate = deps.fixtureGate || ((org) => require('../../fixtureProviderGate.js').checkFixtureProviderGate(org, { surface: 'office brief' }));
    const failSource = deps.fixtureFailSource || ((org) => String(require('../../configResolver.js').getSetting(org, 'FIXTURE_FAIL_SOURCE').value || 'none'));
    const fail = failSource(ctx.orgId);
    if (fail && fail !== 'none' && adapters[fail] && gate(ctx.orgId).allowed === true) {
      adapters[fail] = () => { const e = new Error('made to fail for a test org (FIXTURE_FAIL_SOURCE)'); e.error_class = 'fixture_failed'; throw e; };
    }
  } catch { /* the switch never breaks a real brief */ }
  const names = Object.keys(adapters);
  const settled = await Promise.allSettled(names.map((k) => bounded(adapters[k], wait)));
  const sources = {};
  names.forEach((k, i) => {
    const r = settled[i];
    if (r.status === 'fulfilled') sources[k] = r.value;
    else {
      const ec = (r.reason && r.reason.error_class) || 'error';
      if (ec !== 'timeout' && ec !== 'no_person_token') console.warn(`[ladon brief] ${k} source failed:`, r.reason && r.reason.message);
      sources[k] = { items: [], coverage: downCov(ec) };
    }
  });
  // Live sources arrive with Phase 4; until then they are named, never guessed at.
  sources.mail = sources.mail || notConnected('InboxQ arrives in the office brief with Phase 4');
  sources.calendar = sources.calendar || notConnected('Calendar-Q arrives in the office brief with Phase 4');
  sources.contacts = sources.contacts || notConnected('contacts arrive in the office brief with Phase 4');
  const insights = (sources.goals && sources.goals.insights) || [];
  const scope = { type: 'user', user_id: ctx.userId };
  return composeBrief({ orgId: ctx.orgId, scope, situation: {}, insights, surface: s, detail: d, now, profile: 'office', office: { sources } });
}

module.exports = { briefFor, valueScorerEnabled, warmPlanFor, officeBriefFor, internalAdapters, readOpenApprovals, readOpenApprovalsInternal, approvalWhatWords, SURFACES, ADAPTER_WAIT_MS };
