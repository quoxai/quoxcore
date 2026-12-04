'use strict';

/**
 * AQ-9H LADON Phase 7 slice 2 (Rhythm): the daily close at a settable hour and the weekly review on a chosen
 * day (Friday by default), delivered to the person's inbox and witnessed. Off by default: nobody gets one until
 * they opt in (rhythmStore.js settings). The content is the slice 1 composer's (reviewService.reviewFor), never
 * composed twice.
 *
 * The shape is the office brief scheduler's (briefScheduler.js), kept on purpose:
 *
 *   FAILURE ACCOUNTING DISTINCT FROM EMPTY. A review where nothing moved is ISSUED and delivered (a true
 *   answer). A build that threw is counted in `failed`, its error class kept on the row, never written issued.
 *   Unreadable approvals make a `partial` review (the composer says so in the text), not a failure.
 *
 *   CAPPED BACKOFF, per ROW: 60s, 120s, 240s ... capped at an hour, with jitter (briefScheduler.backoffMs).
 *
 *   DURABLE RETIREMENT. After 5 attempts in a period the row is `failed`, ONE plain inbox note tells the person,
 *   and that period is over. A pending row from a past period is retired as failed. The next period starts fresh.
 *
 * NO STARTUP-TRIGGERED WORK. start() only arms an unref'd setInterval; the first tick is one interval later.
 * A tick only builds the CURRENT period, after its local hour, so a restart cannot manufacture reviews.
 *
 * ONE PER PERIOD. The key is {org, person, kind, period_key, schedule_version}; period_key is the person's local
 * date (close) or ISO week YYYY-Www (review). Once any version issued for a period, no other version issues it.
 *
 * THE LEASE. Conditional-UPDATE claims (changes === 1 wins); every completing write is fenced on lease_owner.
 *
 * READ-ONLY JOB CONTEXT. reviewFor runs with actorKind 'service' and the principal bound to the person. The
 * only writes here are the ladon_rhythm row, the inbox delivery and the witness envelope.
 *
 * SETTINGS ASKS (LADON-P7). Each tick first checks registered rhythm-settings approval cards (rhythmSettingsAsks.js,
 * the brief's shared checker), so a PERSON's pick on one opts them in, and takes effect, in that same tick.
 *
 * ZONE AND QUIET HOURS are the person's BRIEF settings (briefStore.js), not new ones; a person with no brief
 * settings is read in the composer's default zone (Europe/London) with the brief's default quiet hours.
 */

const { runAttributed } = require('../jobs/defaultRunner.js');
const crypto = require('crypto');
const os = require('os');
const store = require('./rhythmStore.js');
const { localParts, inQuietHours, backoffMs, MAX_ATTEMPTS, LEASE_MS } = require('./briefScheduler.js');
const R = require('./review.js');

const DEFAULT_INTERVAL_MS = 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;

const DELIVERED_TITLES = Object.freeze({ close: 'Your daily close', review: 'Your weekly review' });
const FAILED_TITLES = Object.freeze({
  close: 'Your daily close could not be made today',
  review: 'Your weekly review could not be made this week',
});
const INTENTS = Object.freeze({ close: 'quox.ladon.close.delivered', review: 'quox.ladon.review.delivered' });

let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pad = (v) => String(v).padStart(2, '0');

function dateParts(ymd) { const [y, m, d] = ymd.split('-').map(Number); return { y, m, d }; }
function shiftDate(ymd, days) { return new Date(Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10); }
/** The ISO week label (YYYY-Www) of a local date YYYY-MM-DD. */
function isoWeekLabel(ymd) { const w = R.isoWeekOf(dateParts(ymd)); return `${w.year}-W${pad(w.week)}`; }

/** The current and the previous period key for a kind, from the person's local date. */
function periodsFor(kind, localDate) {
  if (kind === 'close') return { current: localDate, previous: shiftDate(localDate, -1) };
  return { current: isoWeekLabel(localDate), previous: isoWeekLabel(shiftDate(localDate, -7)) };
}

/** The person's zone and quiet hours, from their brief settings (defaults when they have none). */
function defaultZoneFor({ orgId, userId }) {
  const BS = require('./briefStore.js');
  const s = BS.getSettings({ orgId, userId });
  return s && s.exists
    ? { tz: s.tz, quiet_start: s.quiet_start, quiet_end: s.quiet_end }
    : { tz: R.DEFAULT_TZ, quiet_start: BS.DEFAULTS.quiet_start, quiet_end: BS.DEFAULTS.quiet_end };
}

function countsOf(review) {
  return Object.fromEntries((review && Array.isArray(review.numbers) ? review.numbers : []).map((n) => [n.key, n.value]));
}
function refsOf(review) {
  const out = [];
  for (const m of (review && Array.isArray(review.memos) ? review.memos : [])) {
    const r = m.approval_id || m.id;
    if (r && !out.includes(r)) out.push(r);
  }
  return out;
}

/** Ids, the period and the counts only: never the text, a memo title or a name (WARD is append-only). */
function witnessDelivered({ orgId, kind, rhythmKey, periodKey, state, wireSha256, itemId, review }) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: 'service.ladon',
      to: 'audit.system',
      intent: INTENTS[kind],
      corr: rhythmKey,
      org_id: orgId,
      payload: {
        rhythm_key: rhythmKey, kind, period_key: periodKey, state, wire_sha256: wireSha256, delivered_item_id: itemId,
        counts: countsOf(review), memos: Array.isArray(review && review.memos) ? review.memos.length : 0,
      },
    });
  } catch (err) {
    console.warn('[ladon rhythm] witness envelope emit failed (non-fatal):', err && err.message);
  }
}

/** A person's card choice applied to their rhythm settings. Ids and values only, never a label or a name. */
function witnessSettingsApplied({ org_id: orgId, approval_id: approvalId, applied_user_id: appliedUserId, ...values }) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: 'service.ladon',
      to: 'audit.system',
      intent: 'quox.ladon.rhythm.settings.applied',
      corr: `ladon:rhythm:settings-ask:${orgId}:${approvalId}`,
      org_id: orgId,
      payload: { approval_id: approvalId, applied_user_id: appliedUserId, ...values },
    });
  } catch (err) {
    console.warn('[ladon rhythm] settings witness envelope emit failed (non-fatal):', err && err.message);
  }
}

function failureNote(kind, attempts) {
  if (kind === 'close') {
    return [
      'Ladon tried to make your daily close today and could not, so **no close was sent today**.',
      '',
      `It tried ${attempts} times. Tomorrow's close starts fresh, and you can ask for one now with \`quox ladon close\`.`,
    ].join('\n');
  }
  return [
    'Ladon tried to make your weekly review and could not, so **no review was sent this week**.',
    '',
    `It tried ${attempts} times. Next week's review starts fresh, and you can ask for one now with \`quox ladon review\`.`,
  ].join('\n');
}

function createRhythmScheduler(deps = {}) {
  const owner = deps.owner || `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
  const random = deps.random || Math.random;
  const mint = deps.mintInboxItem || ((fields) => require('../inboxMint.js').mintInboxItem(fields));
  const reviewFor = deps.reviewFor || ((ctx, q, d) => require('./reviewService.js').reviewFor(ctx, q, d));
  const getAeeDb = typeof deps.getAeeDb === 'function' ? deps.getAeeDb : () => null;
  const readOpenApprovals = deps.readOpenApprovals
    || ((c) => require('../lucid/intelligence/briefService.js').readOpenApprovalsInternal(c));
  const whatWords = deps.whatWords || ((a, it) => require('../lucid/intelligence/briefService.js').approvalWhatWords(a, it));
  const zoneFor = deps.zoneFor || defaultZoneFor;
  const leaseMs = deps.leaseMs || LEASE_MS;
  const asks = deps.askChecker || require('./rhythmSettingsAsks.js').createAskChecker({ ...(deps.askDeps || {}), witness: witnessSettingsApplied });
  let timer = null;
  let running = false;

  async function build(s, k, local, tz, now, stats) {
    const ctx = { orgId: s.org_id, userId: s.user_id, actorKind: 'service' };
    const q = k.kind === 'close' ? { kind: 'close', date: local.date, now } : { kind: 'week', week: k.periodKey, now };
    let review;
    try {
      review = await reviewFor(ctx, q, { db: getAeeDb, readOpenApprovals, tzFor: () => tz, whatWords });
      if (!review || typeof review !== 'object' || typeof review.text !== 'string') {
        const e = new Error('the composer returned no review'); e.error_class = 'no_review'; throw e;
      }
    } catch (err) {
      const errorClass = (err && (err.error_class || err.code)) || 'error';
      const peek = store.getRow(k);
      const n = ((peek && peek.attempts) || 0) + 1;
      const out = store.recordFailure(k, owner, { errorClass, now, waitMs: backoffMs(n, random), maxAttempts: MAX_ATTEMPTS });
      stats.failed += 1;
      const key = store.rhythmKey(k);
      if (out.retired) {
        stats.retired += 1;
        console.error(`[ladon rhythm] org=${s.org_id} key=${key}: RETIRED after ${out.attempts} attempts (${errorClass}); none this period`);
        const r = await mint({
          orgId: s.org_id, title: FAILED_TITLES[k.kind], kind: 'info', priority: 'normal', assigneeUserId: s.user_id,
          bodyMd: failureNote(k.kind, out.attempts),
          payload: { kind: `ladon.${k.kind}.failed`, rhythm_key: key, period_key: k.periodKey, conversation_id: key, error_class: errorClass },
          aeeCorrelationId: key,
        });
        if (!r || !r.ok) console.error(`[ladon rhythm] could not file the failure note for ${key}: ${(r && r.error) || 'unknown'}`);
      } else if (out.ok) {
        console.warn(`[ladon rhythm] org=${s.org_id} key=${key}: attempt ${out.attempts} failed (${errorClass}), backing off`);
      }
      return false;
    }
    const wire = JSON.stringify(review);
    const state = Array.isArray(review.missing) && review.missing.length ? 'partial' : 'issued';
    const ok = store.completeIssued(k, owner, { state, reviewJson: wire, wireSha256: sha256(wire), issuedAt: now });
    if (!ok) { stats.lost_lease += 1; return false; }
    stats.issued += 1;
    return true;
  }

  async function deliver(row, now, stats) {
    const k = { orgId: row.org_id, userId: row.principal_user_id, kind: row.kind, periodKey: row.period_key, scheduleVersion: row.schedule_version };
    if (!store.claimDelivery(k, { now, owner, leaseMs })) return;
    let review = {};
    try { review = JSON.parse(row.review_json || '{}'); } catch { review = {}; }
    const key = store.rhythmKey(k);
    const r = await mint({
      orgId: k.orgId, title: DELIVERED_TITLES[k.kind], bodyMd: review.text || '', kind: 'info', priority: 'normal',
      payload: { kind: `ladon.${k.kind}`, rhythm_key: key, period_key: k.periodKey, refs: refsOf(review), conversation_id: key },
      aeeCorrelationId: key, assigneeUserId: k.userId,
    });
    if (r && r.ok && r.itemId) {
      if (store.markDelivered(k, owner, r.itemId)) {
        stats.delivered += 1;
        witnessDelivered({ orgId: k.orgId, kind: k.kind, rhythmKey: key, periodKey: k.periodKey, state: row.state, wireSha256: row.wire_sha256, itemId: String(r.itemId), review });
      } else stats.lost_lease += 1;
    } else {
      stats.delivery_failed += 1;
      store.recordDeliveryFailure(k, owner, { now, waitMs: backoffMs((row.delivery_attempts || 0) + 1, random) });
      console.error(`[ladon rhythm] delivery of ${key} failed: ${(r && r.error) || 'no inbox item id'}`);
    }
  }

  function isDue(kind, s, local) {
    if (kind === 'close') return !!s.close_enabled && local.hm >= s.close_hour;
    return !!s.review_enabled && local.dow === s.review_day && local.hm >= s.review_hour;
  }

  async function tickKind(kind, s, local, tz, quiet, now, stats) {
    const { current, previous } = periodsFor(kind, local.date);
    const who = { orgId: s.org_id, userId: s.user_id, kind };
    store.retirePastPending({ ...who, current });
    const rows = store.rowsForPeriod({ ...who, periodKey: current });
    const done = rows.find((r) => store.DONE_STATES.includes(r.state));
    const retired = rows.some((r) => r.state === 'failed');
    if (!done && !retired && isDue(kind, s, local)) {
      const k = { ...who, periodKey: current, scheduleVersion: s.schedule_version };
      stats.due += 1;
      store.ensurePending(k, now);
      if (!store.claimBuild(k, { now, owner, leaseMs })) return;
      if (!(await build(s, k, local, tz, now, stats))) return;
    }
    // Delivery: this period's issued row, or the previous period's if quiet hours held it past the boundary.
    // Anything older is stale and never delivered late.
    const row = [current, previous]
      .flatMap((p) => store.rowsForPeriod({ ...who, periodKey: p }))
      .find((r) => store.DONE_STATES.includes(r.state) && !r.delivered_item_id);
    if (!row) return;
    if (inQuietHours(local.hm, quiet.start, quiet.end)) { stats.held += 1; return; }
    await deliver(row, now, stats);
  }

  async function tickPerson(s, now, stats) {
    const z = zoneFor({ orgId: s.org_id, userId: s.user_id }) || {};
    const tz = z.tz;
    if (!require('./briefStore.js').validTz(tz)) { stats.skipped += 1; return; }
    const local = localParts(now, tz);
    const quiet = { start: z.quiet_start, end: z.quiet_end };
    for (const kind of store.KINDS) {
      if (kind === 'close' && !s.close_enabled) continue;
      if (kind === 'review' && !s.review_enabled) continue;
      try { await tickKind(kind, s, local, tz, quiet, now, stats); } catch (err) {
        stats.errors += 1;
        console.error(`[ladon rhythm] org=${s.org_id} ${kind} tick error:`, err && err.message);
      }
    }
  }

  /** One pass. Never throws: one person's failure does not stop the others. */
  async function tick(now = Date.now()) {
    const stats = { people: 0, due: 0, issued: 0, failed: 0, retired: 0, delivered: 0, delivery_failed: 0, held: 0, skipped: 0, lost_lease: 0, errors: 0,
      asks_checked: 0, asks_applied: 0, asks_pending: 0, asks_declined: 0, asks_rejected: 0, asks_expired: 0, asks_retired: 0, asks_errors: 0 };
    // Registered settings asks first, so a choice just made takes effect in this same tick.
    try { await asks.check(now, stats); } catch (err) {
      stats.asks_errors += 1;
      console.error('[ladon rhythm] settings asks check failed:', err && err.message);
    }
    let people = [];
    try { people = store.listEnabledSettings(); } catch (err) {
      stats.errors += 1;
      console.error('[ladon rhythm] could not read settings:', err && err.message);
      return stats;
    }
    stats.people = people.length;
    for (const s of people) {
      try { await runAttributed('ladon-rhythm', () => tickPerson(s, now, stats), { org: s.org_id }); } catch (err) {
        stats.errors += 1;
        console.error(`[ladon rhythm] org=${s.org_id} tick error:`, err && err.message);
      }
    }
    if (stats.failed || stats.errors || stats.delivery_failed || stats.asks_errors) console.warn('[ladon rhythm] tick', JSON.stringify(stats));
    return stats;
  }

  function start({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
    if (timer) return timer;
    timer = setInterval(async () => {
      if (running) return;
      running = true;
      try { await tick(Date.now()); } finally { running = false; }
    }, intervalMs);
    if (timer.unref) timer.unref();
    return timer;
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  return { tick, start, stop, owner };
}

module.exports = {
  createRhythmScheduler, setAudit, periodsFor, isoWeekLabel, defaultZoneFor,
  MAX_ATTEMPTS, LEASE_MS, DELIVERED_TITLES, FAILED_TITLES, INTENTS,
};
