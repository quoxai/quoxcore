'use strict';

/**
 * AQ-9H LADON Phase 7 slice 1 (Rhythm): wire the receipt counts (lib/ladon/receiptCounts.js) and the person's
 * open approval cards into composeReview (lib/ladon/review.js) for ONE person. A READ: nothing is written here.
 *
 * deps:
 *   db()                  the aee.db handle (null when storage is down: 503 storage_unavailable, never zeros)
 *   readOpenApprovals(ctx) auth's open approvals body for the person; a throw is reported as missing, never [].
 *   tzFor({orgId,userId}) the person's zone, or null (Europe/London then)
 *   whatWords(a, it)      the card's words (defaults to the card title)
 */

const { countReceipts } = require('./receiptCounts.js');
const R = require('./review.js');

/** The person's zone from their brief settings, only when they have saved some; null otherwise. */
function defaultTzFor({ orgId, userId }) {
  try {
    if (!require('../lucid/intelligence/worldStore.js').isReady()) return null;
    const s = require('./briefStore.js').getSettings({ orgId, userId });
    return s && s.exists ? s.tz : null;
  } catch { return null; }
}

// Commitment statuses that are still live (the same set prep reads).
const LIVE_PROMISE_STATUSES = ['open', 'proposed', 'at_risk'];
const LIVE_HANDOFF_STATES = ['open', 'late', 'reraised'];
/**
 * Whether the person has any live promise and any live hand-off: {promises, handoffs} booleans, or null when a store
 * cannot be read (unknown is never "none"). stores = { listCommitments(scope, filters), listDelegations(q) }. A READ.
 */
function trackedOf(ctx, stores = {}) {
  try {
    const listC = stores.listCommitments || ((scope, f) => require('../commitments/store.js').listCommitments(scope, f));
    const listD = stores.listDelegations || ((q) => require('./delegations.js').list(q));
    const promises = (listC({ orgId: ctx.orgId, principalUserId: ctx.userId }, { status: LIVE_PROMISE_STATUSES, limit: 1 }) || []).length > 0;
    const handoffs = LIVE_HANDOFF_STATES.some((state) => (listD({ orgId: ctx.orgId, principalUserId: ctx.userId, state, limit: 1 }) || []).length > 0);
    return { promises, handoffs };
  } catch { return null; }
}

/**
 * @param {{orgId, userId, token?, actorKind?}} ctx the person (from the token or the agent ctx only)
 * @param {{kind: 'close'|'week', date?, week?, now?}} q
 */
async function reviewFor(ctx, q = {}, deps = {}) {
  if (!ctx || !ctx.orgId) throw new R.ReviewError('an organisation is required', 'org_context_required', 401);
  if (!ctx.userId) throw new R.ReviewError('a review is one person\'s: no person on this request', 'person_required', 400);
  const now = Number.isFinite(q.now) ? q.now : Date.now();
  const tzFor = typeof deps.tzFor === 'function' ? deps.tzFor : defaultTzFor;
  const tz = tzFor({ orgId: ctx.orgId, userId: ctx.userId });
  let period;
  if (q.kind === 'close') period = R.closePeriod({ now, tz, date: q.date });
  else if (q.kind === 'week') period = R.weekPeriod({ now, tz, week: q.week });
  else throw new R.ReviewError('kind must be close or week', 'invalid_kind');

  const db = typeof deps.db === 'function' ? deps.db() : null;
  if (!db) throw new R.ReviewError('the receipt store is not available right now', 'storage_unavailable', 503);
  const counts = R.receiptPlan(period).map((p) => countReceipts(db, {
    orgId: ctx.orgId, principalUserId: ctx.userId, intent: p.intent, fromIso: p.from, toIso: p.to,
  }));

  let approvals = null;
  let approvalsMissing = null;
  const readOpen = typeof deps.readOpenApprovals === 'function'
    ? deps.readOpenApprovals
    : (c) => require('../lucid/intelligence/briefService.js').readOpenApprovals(c);
  try {
    const body = await readOpen(ctx);
    approvals = (body && Array.isArray(body.approvals)) ? body.approvals : [];
  } catch (err) {
    approvalsMissing = { source: 'approvals', error_class: (err && err.error_class) || 'error' };
  }
  const whatWords = typeof deps.whatWords === 'function' ? deps.whatWords : undefined;
  const tracked = typeof deps.trackedFor === 'function' ? deps.trackedFor(ctx) : trackedOf(ctx);
  return R.composeReview({ kind: q.kind, orgId: ctx.orgId, period, counts, approvals, approvalsMissing, now, whatWords, tracked });
}

/** Ids and counts only (WARD is append-only): never the text, a title or a name. */
function witnessEnvelope({ orgId, userId, review, actorKind }) {
  return {
    type: 'event', from: 'service.ladon', to: 'audit.system', intent: 'quox.ladon.review.composed',
    corr: `ladon:review:${review.kind}:${orgId}:${userId}:${review.period.label}`, org_id: orgId,
    payload: {
      principal_user_id: userId, kind: review.kind, period: review.period.label, caller_kind: actorKind || null,
      counts: Object.fromEntries(review.numbers.map((n) => [n.key, n.value])),
      memo_ids: review.memos.map((m) => m.id), words: review.words,
    },
  };
}

// ── agent tool: ladon_review (a read) ─────────────────────────────────────────
let _toolDeps = null;
let _toolAudit = null;
let _getAeeDb = null;
function _setToolDepsForTest(d) { _toolDeps = d && typeof d === 'object' ? d : null; }
function setLadonReviewAuditFn(fn) { _toolAudit = typeof fn === 'function' ? fn : null; }
/** server.js wires the aee.db handle (read only) once at boot. */
function setLadonReviewDeps({ getAeeDb } = {}) { _getAeeDb = typeof getAeeDb === 'function' ? getAeeDb : null; }

const LADON_REVIEW_TOOLS = {
  ladon_review: {
    name: 'ladon_review',
    description: 'The person\'s daily close (kind close, optional date YYYY-MM-DD, default today in their time zone) or weekly review (kind week, optional ISO week YYYY-Www, default this week). Every number is counted from receipts and carries the receipt intents and window it came from: promises done, confirmed, slipped (at risk or escalated), dropped, proposed for them to confirm, hand-offs that came back, hand-offs late or abandoned. Plus at most 3 decision memos from their open approval cards, each field exactly as the card states it (reversible is \'not stated\' unless the card says). Say the numbers as given; never add one. Read-only, no model call.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['close', 'week'], description: 'close for one day, week for one ISO week.' },
        date: { type: 'string', description: 'For close: the day, YYYY-MM-DD. Default today.' },
        week: { type: 'string', description: 'For week: the ISO week, YYYY-Www, like 2026-W47. Default this week.' },
      },
      required: ['kind'],
    },
    execute: async (input = {}, ctx = {}) => {
      try {
        const ownership = require('../connectionOwnership.js');
        if (ownership.namesPrincipal(input)) return { success: false, error: ownership.PRINCIPAL_ERROR, message: ownership.PRINCIPAL_MESSAGE };
        if (!ctx || !ctx.orgId) return { success: false, error: 'org_context_required' };
        const principal = ownership.principalFromCtx(ctx);
        if (!principal) return { success: false, error: 'person_required', message: 'a review is one person\'s: no person on this call' };
        const d = _toolDeps || {};
        const now = typeof d.now === 'function' ? d.now() : Date.now();
        const str = (v) => (typeof v === 'string' ? v : undefined);
        const review = await reviewFor(
          { orgId: ctx.orgId, userId: principal, actorKind: 'agent' },
          { kind: input.kind, date: str(input.date), week: str(input.week), now },
          {
            db: d.db || _getAeeDb || (() => null),
            readOpenApprovals: d.readOpenApprovals || ((c) => require('../lucid/intelligence/briefService.js').readOpenApprovalsInternal(c)),
            tzFor: d.tzFor,
            whatWords: d.whatWords || ((a, it) => require('../lucid/intelligence/briefService.js').approvalWhatWords(a, it)),
          },
        );
        if (_toolAudit) {
          try { _toolAudit({ ...witnessEnvelope({ orgId: ctx.orgId, userId: principal, review, actorKind: 'agent' }), from: `agent.${String(ctx.agentId || 'ladon').toLowerCase()}` }); } catch { /* evidence failure never fails the read */ }
        }
        // AQ-9H LADON P7 2026-11-19 (journey-ladon-weekly-review ev_mwmugo36_d2c733): asked for the receipts behind
        // the numbers, Ladon renamed each receipt kind ("commitment done"), so it could not be looked up. Name them exactly.
        const intents = [...new Set((review.numbers || []).flatMap((n) => (n.receipts || []).map((r) => r.intent)).filter(Boolean))];
        const answer_rule = `When you show or are asked for the receipts behind these numbers, name each receipt kind exactly as its intent is written here (${intents.join(', ')}), next to its count and window; you may add plain words after it, but never replace the intent with a paraphrase.${review.period ? ` Name the window the receipts were counted over exactly as the review states it: ${review.period.label} (${review.period.from} to ${review.period.to}${review.period.tz ? `, ${review.period.tz}` : ''}), before any friendlier dates.` : ''}`;
        return { success: true, review, answer_rule };
      } catch (e) {
        if (e instanceof R.ReviewError) return { success: false, error: e.code, message: e.message };
        return { success: false, error: 'ladon_review_failed' };
      }
    },
  },
};

module.exports = {
  reviewFor, witnessEnvelope, defaultTzFor, trackedOf,
  LADON_REVIEW_TOOLS, setLadonReviewAuditFn, setLadonReviewDeps, _setToolDepsForTest,
};
