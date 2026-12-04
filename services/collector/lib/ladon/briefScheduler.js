'use strict';

/**
 * AQ-9H LADON Phase 3 (plan v6.2 3.1.3, 3.1.5, 3.3): ONE office brief a day per opted-in person,
 * made server-side, stored (briefStore.js), delivered to their inbox and witnessed.
 *
 * THE LOOP TRIAD (house rule after the 2026-08-30 CPU incident; shape copied from
 * lib/xPublishScheduler.js):
 *
 *   FAILURE ACCOUNTING DISTINCT FROM EMPTY. A brief with zero items is ISSUED (an empty office is
 *   a true answer). A build that threw is counted in `failed`, its error class kept on the row,
 *   and is never written as issued.
 *
 *   CAPPED BACKOFF, per ROW (attempts + next_attempt_at in the table, not in memory): 60s, 120s,
 *   240s ... capped at an hour, with jitter. A restart resumes the backoff, it does not reset it.
 *
 *   DURABLE RETIREMENT. After 5 attempts in a local day the row is `failed`, ONE plain inbox note
 *   tells the person, and that day is over. A pending row from a past local date is retired as
 *   failed. The next local date starts fresh.
 *
 * NO STARTUP-TRIGGERED WORK. start() only arms a setInterval (unref'd); the first tick comes after
 * the first interval. A tick issues only today's row for a person whose local hour has passed, so a
 * restart loop cannot manufacture briefs and a missed day gets at most one catch-up (today's).
 *
 * ONE PER LOCAL DAY. The key is {org, person, LOCAL date in their zone, schedule_version}. A change
 * of settings bumps schedule_version, but once any version issued for that local date, no other
 * version issues that day: one brief per local date across DST and a zone change.
 *
 * THE LEASE. Rows are claimed with a conditional UPDATE (changes === 1 wins) and every completing
 * write is fenced on lease_owner, so two collectors (or a restart racing a slow build) cannot both
 * issue or both deliver.
 *
 * READ-ONLY JOB CONTEXT. The build is officeBriefFor with actorKind 'service': it reads. The only
 * writes here are the ladon_briefs row, the inbox delivery and the witness envelope.
 */

const { runAttributed } = require('../jobs/defaultRunner.js');
const crypto = require('crypto');
const os = require('os');
const store = require('./briefStore.js');

const DEFAULT_INTERVAL_MS = 60 * 1000;
const LEASE_MS = 5 * 60 * 1000;
const BACKOFF_BASE_MS = 60 * 1000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const DOW = { Sun: 'sun', Mon: 'mon', Tue: 'tue', Wed: 'wed', Thu: 'thu', Fri: 'fri', Sat: 'sat' };

const FAILED_TITLE = 'Your office brief could not be made today';
const DELIVERED_TITLE = 'Your office brief';

let _audit = null;
function setAudit(fn) { _audit = typeof fn === 'function' ? fn : null; }

/** The person's local date (YYYY-MM-DD), time (HH:MM) and weekday (mon..sun) at `now` in `tz`. */
function localParts(now, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, dow: DOW[p.weekday] };
}

/** Inside quiet hours? start..end, wrapping midnight when start > end; start === end means none. */
function inQuietHours(hm, start, end) {
  if (!start || !end || start === end) return false;
  return start < end ? (hm >= start && hm < end) : (hm >= start || hm < end);
}

/** Backoff after the nth failure: min(60s * 2^(n-1), 1h), then +-10% jitter (never above the cap). */
function backoffMs(n, random = Math.random) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, n - 1));
  return Math.min(BACKOFF_MAX_MS, Math.round(base * (0.9 + 0.2 * random())));
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function refsOf(brief) {
  const out = [];
  for (const it of (brief && Array.isArray(brief.items) ? brief.items : [])) {
    for (const r of (Array.isArray(it.refs) ? it.refs : (it.ref ? [it.ref] : []))) if (!out.includes(r)) out.push(r);
  }
  return out;
}

/** Ids only: never the brief text, never a name (WARD is append-only). */
function witnessIssued({ orgId, briefKey, wireSha256, state, coverage }) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: 'service.ladon',
      to: 'audit.system',
      intent: 'quox.ladon.brief.issued',
      corr: briefKey,
      org_id: orgId,
      payload: { brief_key: briefKey, wire_sha256: wireSha256, state, coverage_states: { ...(coverage || {}) } },
    });
  } catch (err) {
    console.warn('[ladon brief] witness envelope emit failed (non-fatal):', err && err.message);
  }
}

/** A person's card choice applied to their brief settings. Ids and values only, never a label or a name. */
function witnessSettingsApplied({ org_id: orgId, approval_id: approvalId, applied_user_id: appliedUserId, enabled, hour, tz, days }) {
  if (!_audit) return;
  try {
    _audit({
      type: 'event',
      from: 'service.ladon',
      to: 'audit.system',
      intent: 'quox.ladon.brief.settings.applied',
      corr: `ladon:brief:settings-ask:${orgId}:${approvalId}`,
      org_id: orgId,
      payload: { approval_id: approvalId, applied_user_id: appliedUserId, enabled: !!enabled, hour, tz, days },
    });
  } catch (err) {
    console.warn('[ladon brief] settings witness envelope emit failed (non-fatal):', err && err.message);
  }
}

function createBriefScheduler(deps = {}) {
  const owner = deps.owner || `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;
  const random = deps.random || Math.random;
  const mint = deps.mintInboxItem || ((fields) => require('../inboxMint.js').mintInboxItem(fields));
  const officeBrief = deps.officeBrief || ((ctx, opts) => require('../lucid/intelligence/briefService.js').officeBriefFor(ctx, opts));
  const adaptersFor = deps.internalAdapters
    || ((ctx, now) => require('../lucid/intelligence/briefService.js').internalAdapters(ctx, now, deps.adapterDeps || {}));
  const leaseMs = deps.leaseMs || LEASE_MS;
  const asks = deps.askChecker || require('./briefSettingsAsks.js').createAskChecker({ ...(deps.askDeps || {}), witness: witnessSettingsApplied });
  let timer = null;
  let running = false;

  async function build(s, key, now, stats) {
    const ctx = { orgId: s.org_id, userId: s.user_id, actorKind: 'service' };
    const k = key;
    let brief;
    try {
      brief = await officeBrief(ctx, { surface: 'cli', detail: 2, now, deps: { adapters: adaptersFor(ctx, now) } });
      if (!brief || typeof brief !== 'object' || !store.DONE_STATES.includes(brief.state)) {
        const e = new Error('the composer returned no brief'); e.error_class = 'no_brief'; throw e;
      }
    } catch (err) {
      const errorClass = (err && (err.error_class || err.code)) || 'error';
      const peek = store.getBrief(k);
      const n = ((peek && peek.attempts) || 0) + 1;
      const out = store.recordFailure(k, owner, { errorClass, now, waitMs: backoffMs(n, random), maxAttempts: MAX_ATTEMPTS });
      stats.failed += 1;
      if (out.retired) {
        stats.retired += 1;
        console.error(`[ladon brief] org=${s.org_id} key=${store.briefKey(k)}: RETIRED after ${out.attempts} attempts (${errorClass}); no brief today`);
        const r = await mint({
          orgId: s.org_id, title: FAILED_TITLE, kind: 'info', priority: 'normal', assigneeUserId: s.user_id,
          bodyMd: [
            'Ladon tried to make your office brief today and could not, so **no brief was sent today**.',
            '',
            `It tried ${out.attempts} times. Tomorrow's brief starts fresh, and you can ask for one now with \`quox ladon brief\`.`,
          ].join('\n'),
          payload: { kind: 'ladon.brief.failed', brief_key: store.briefKey(k), conversation_id: store.briefKey(k), error_class: errorClass },
          aeeCorrelationId: store.briefKey(k),
        });
        if (!r || !r.ok) console.error(`[ladon brief] could not file the failure note for ${store.briefKey(k)}: ${(r && r.error) || 'unknown'}`);
      } else if (out.ok) {
        console.warn(`[ladon brief] org=${s.org_id} key=${store.briefKey(k)}: attempt ${out.attempts} failed (${errorClass}), backing off`);
      }
      return false;
    }
    const wire = JSON.stringify(brief);
    const wireSha256 = sha256(wire);
    const ok = store.completeIssued(k, owner, { state: brief.state, surface: 'cli', detail: 2, briefJson: wire, wireSha256, issuedAt: now });
    if (!ok) { stats.lost_lease += 1; return false; }
    stats.issued += 1;
    witnessIssued({ orgId: s.org_id, briefKey: store.briefKey(k), wireSha256, state: brief.state, coverage: brief.coverage });
    return true;
  }

  async function deliver(s, row, now, stats) {
    const k = { orgId: row.org_id, userId: row.principal_user_id, localDate: row.local_date, scheduleVersion: row.schedule_version };
    if (!store.claimDelivery(k, { now, owner, leaseMs })) return;
    let brief = {};
    try { brief = JSON.parse(row.brief_json || '{}'); } catch { brief = {}; }
    const briefKey = store.briefKey(k);
    const r = await mint({
      orgId: k.orgId, title: DELIVERED_TITLE, bodyMd: brief.text || brief.headline || '', kind: 'info', priority: 'normal',
      payload: { kind: 'ladon.brief', brief_key: briefKey, refs: refsOf(brief), conversation_id: briefKey },
      aeeCorrelationId: briefKey, assigneeUserId: k.userId,
    });
    if (r && r.ok && r.itemId) {
      store.markDelivered(k, owner, r.itemId);
      stats.delivered += 1;
    } else {
      stats.delivery_failed += 1;
      store.recordDeliveryFailure(k, owner, { now, waitMs: backoffMs((row.delivery_attempts || 0) + 1, random) });
      console.error(`[ladon brief] delivery of ${briefKey} failed: ${(r && r.error) || 'no inbox item id'}`);
    }
  }

  async function tickPerson(s, now, stats) {
    if (!store.validTz(s.tz)) { stats.skipped += 1; return; }
    const local = localParts(now, s.tz);
    store.retirePastPending({ orgId: s.org_id, userId: s.user_id, today: local.date });
    const rows = store.rowsForDate({ orgId: s.org_id, userId: s.user_id, localDate: local.date });
    const done = rows.find((r) => store.DONE_STATES.includes(r.state));
    // Build today's brief when it is due: not yet issued, not retired for today (failed), a chosen
    // day, and the local hour has passed. Not building never skips delivery below.
    const retiredToday = rows.some((r) => r.state === 'failed');
    if (!done && !retiredToday && s.days.split(',').includes(local.dow) && local.hm >= s.hour) {
      const k = { orgId: s.org_id, userId: s.user_id, localDate: local.date, scheduleVersion: s.schedule_version };
      stats.due += 1;
      store.ensurePending(k, now);
      if (!store.claimBuild(k, { now, owner, leaseMs })) return;
      if (!(await build(s, k, now, stats))) return;
    }
    // Delivery: today's issued row, or yesterday's if quiet hours held it past local midnight (a
    // brief made at 22:00 inside quiet hours goes out when they end). Anything older is stale and
    // is never delivered late.
    const yesterday = new Date(Date.parse(`${local.date}T00:00:00Z`) - 24 * 3600 * 1000).toISOString().slice(0, 10);
    const row = [local.date, yesterday]
      .flatMap((d) => store.rowsForDate({ orgId: s.org_id, userId: s.user_id, localDate: d }))
      .find((r) => store.DONE_STATES.includes(r.state) && !r.delivered_item_id);
    if (!row) return;
    if (inQuietHours(local.hm, s.quiet_start, s.quiet_end)) { stats.held += 1; return; }
    await deliver(s, row, now, stats);
  }

  /** One pass. Never throws: one person's failure does not stop the others. */
  async function tick(now = Date.now()) {
    const stats = { people: 0, due: 0, issued: 0, failed: 0, retired: 0, delivered: 0, delivery_failed: 0, held: 0, skipped: 0, lost_lease: 0, errors: 0,
      asks_checked: 0, asks_applied: 0, asks_pending: 0, asks_declined: 0, asks_rejected: 0, asks_expired: 0, asks_retired: 0, asks_errors: 0 };
    // Registered settings asks first, so a choice just made takes effect in this same tick.
    try { await runAttributed('ladon-brief-settings-asks', () => asks.check(now, stats)); } catch (err) {
      stats.asks_errors += 1;
      console.error('[ladon brief] settings asks check failed:', err && err.message);
    }
    let people = [];
    try { people = store.listEnabledSettings(); } catch (err) {
      stats.errors += 1;
      console.error('[ladon brief] could not read settings:', err && err.message);
      return stats;
    }
    stats.people = people.length;
    for (const s of people) {
      try { await runAttributed('ladon-brief', () => tickPerson(s, now, stats), { org: s.org_id }); } catch (err) {
        stats.errors += 1;
        console.error(`[ladon brief] org=${s.org_id} tick error:`, err && err.message);
      }
    }
    if (stats.failed || stats.errors || stats.delivery_failed || stats.asks_errors) console.warn('[ladon brief] tick', JSON.stringify(stats));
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
  createBriefScheduler, setAudit, localParts, inQuietHours, backoffMs,
  MAX_ATTEMPTS, LEASE_MS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, FAILED_TITLE, DELIVERED_TITLE,
};
