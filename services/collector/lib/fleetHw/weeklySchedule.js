'use strict';

/**
 * Fleet hardware weekly report, scheduled delivery (HYPERION-NEXT P11).
 *
 * The report `quox fleet hw report` prints (weekly.js buildWeeklyReport) is delivered to the instance operator org's
 * inbox (mintInboxItem, the same path fleet hardware alerts use; the inbox routes it on to the owner's channels) on a
 * per-org schedule kept server-side (store.js fleet_hw_report_schedule: enabled, day, hour UTC; default OFF, Monday
 * 08:00). The schedule is set by a human org admin (PUT /api/v1/fleet/hw/report/schedule, `quox fleet hw report
 * set-schedule`); the scheduler that acts on it only arms when FLEET_HW_WEEKLY=1, so a deploy is inert until the
 * operator turns it on.
 *
 * Due-ness (dueState): the slot is the configured weekday + hour inside the current ISO week (Monday to Sunday, UTC).
 * Due when the slot has passed, this ISO week has not been delivered (last_sent_week), and the schedule was switched
 * on before the slot (switched on later, it waits for next week rather than sending at once). Never two in a week.
 *
 * Loop hygiene (the triad, house reference: poller.js / proxmoxPoolScheduler):
 *   1. Failures are counted DISTINCTLY from empty ticks. Disabled, not due, no operator org and no hardware reports
 *      are noops; a refused or thrown delivery, or an operator org that cannot be confirmed, is a failure.
 *   2. A failed delivery backs off for a growing, CAPPED number of ticks (1, 2, 4 .. maxBackoffTicks). The failure
 *      state is DURABLE (store), so a restart does not reset the backoff.
 *   3. No infinite retries: after maxWeekFailures failed attempts in one ISO week, that week is given up; the next
 *      week tries again.
 * Not boot-triggered: start() only arms the interval (unref()'d), so a restart never sends a report.
 */

const TICK_MS = 15 * 60 * 1000;
const MAX_BACKOFF_TICKS = 8;   // 2 h at the default cadence
const MAX_WEEK_FAILURES = 8;   // about 10 h of retries inside one week at the default cadence
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_MS = 86400e3;

function weeklyEnabled(env = process.env) { return env.FLEET_HW_WEEKLY === '1'; }

/** Monday 00:00 UTC of the ISO week containing ms. */
function weekStart(ms) {
  const d = new Date(ms);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return midnight - ((d.getUTCDay() + 6) % 7) * DAY_MS;
}

/** ISO 8601 week key, e.g. 2026-W47 (the year is the ISO week-year: the year of that week's Thursday). */
function isoWeekKey(ms) {
  const thursday = new Date(weekStart(ms) + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** The configured slot inside the ISO week containing ms. */
function slotFor(ms, { day = 'mon', hour = 8 } = {}) {
  const i = Math.max(0, DAYS.indexOf(day));
  return weekStart(ms) + i * DAY_MS + hour * 3600e3;
}

/** The next slot at or after ms. */
function nextSlot(ms, schedule) {
  const s = slotFor(ms, schedule);
  return s >= ms ? s : s + 7 * DAY_MS;
}

/**
 * Is a delivery due now? Pure: reads only the schedule row and the clock it is given.
 * @returns {{ due: boolean, reason: string, week: string, slot_at: string }}
 */
function dueState(schedule, nowMs, { tickMs = TICK_MS, maxBackoffTicks = MAX_BACKOFF_TICKS, maxWeekFailures = MAX_WEEK_FAILURES } = {}) {
  const week = isoWeekKey(nowMs);
  const slot = slotFor(nowMs, schedule || {});
  const out = (due, reason) => ({ due, reason, week, slot_at: new Date(slot).toISOString() });
  if (!schedule || !schedule.enabled) return out(false, 'disabled');
  if (nowMs < slot) return out(false, 'before_slot');
  if (schedule.last_sent_week === week) return out(false, 'sent_this_week');
  if (schedule.enabled_at && Date.parse(schedule.enabled_at) > slot) return out(false, 'enabled_after_slot');
  const n = schedule.last_attempt_week === week ? (schedule.week_failures || 0) : 0;
  if (n >= maxWeekFailures) return out(false, 'given_up_this_week');
  if (n > 0 && schedule.last_attempt_at) {
    const wait = Math.min(2 ** (n - 1), maxBackoffTicks) * tickMs;
    if (nowMs < Date.parse(schedule.last_attempt_at) + wait) return out(false, 'backoff');
  }
  return out(true, 'due');
}

/** The weekly report for an org over the 7 days up to nowMs (the same inputs GET /api/v1/fleet/hw/report uses). */
function buildReportForOrg(store, orgId, nowMs, days = 7) {
  const since = new Date(nowMs - days * DAY_MS).toISOString();
  return require('./weekly.js').buildWeeklyReport({
    latestReports: store.latest(orgId),
    historyByHost: store.reportsAround(orgId, since),
    events: store.newEvents(orgId, since),
    parts: store.listParts(orgId),
    since, until: new Date(nowMs).toISOString(),
  });
}

const noDash = (s) => String(s == null ? '' : s).replace(/\s*[\u2014\u2013]\s*/g, ', ');

/** { title, bodyMd }: the title is the fleet one-line verdict, the body a per-host summary in markdown. */
function reportMessage(report) {
  const r = report || {};
  const lines = [];
  lines.push(`**${noDash(r.verdict || 'Fleet hardware report')}**`);
  lines.push('');
  lines.push(`Window: ${String(r.since || '').slice(0, 10)} to ${String(r.until || '').slice(0, 10)} (UTC)`);
  if ((r.hosts || []).length && r.coverage && !r.coverage.full_week) lines.push('Not a full week: some hosts have no report that old, so each is compared with its oldest report.');
  for (const h of r.hosts || []) {
    lines.push('');
    lines.push(`### ${noDash(h.host)}: ${String(h.overall || 'unknown').toUpperCase()}${h.model ? ` (${noDash(h.model)})` : ''}`);
    const open = h.open_faults || []; const fresh = h.new_this_week || []; const gone = h.resolved_this_week || [];
    const flap = h.flapping || []; const worse = h.got_worse || [];
    if (!open.length && !fresh.length && !gone.length && !flap.length && !worse.length) lines.push('- nothing to report');
    for (const f of open) lines.push(`- open (${f.severity}): ${noDash(f.title || f.key)}`);
    for (const f of fresh) lines.push(`- new this week (${f.severity}): ${noDash(f.title || f.key)}`);
    for (const f of flap) lines.push(`- flapping: ${noDash(f.title || f.key)}, ${f.faults_24h} faults in the last 24 h`);
    for (const f of gone) lines.push(`- resolved: ${noDash(f.title || f.key)}`);
    for (const w of worse) lines.push(`- got worse: ${noDash(w.what)}, ${w.before} to ${w.now}`);
    if (h.baseline_note) lines.push(`- _${noDash(h.baseline_note)}_`);
  }
  const partLine = (p) => `- ${noDash(p.host)}: ${noDash(p.part)}${p.part_number ? ` (${noDash(p.part_number)})` : ''}, priority ${p.priority}${p.flapping ? ', still failing on and off' : p.finding_cleared ? ', fault cleared' : ''}`;
  const needed = (r.parts && r.parts.needed) || [];
  const ordered = (r.parts && r.parts.ordered) || [];
  lines.push('');
  lines.push('### Parts to buy');
  lines.push(...(needed.length ? needed.map(partLine) : ['- none']));
  lines.push('');
  lines.push('### On order');
  lines.push(...(ordered.length ? ordered.map(partLine) : ['- none']));
  lines.push('');
  lines.push('Full report: `quox fleet hw report`');
  return { title: noDash(r.verdict || 'Fleet hardware report').slice(0, 200), bodyMd: lines.join('\n') };
}

/**
 * HYPERION-NEXT P11 (owner ask 01K7O4DIBBMB1YYHBS8F280GG5, answer a): after the inbox delivery, a short Telegram
 * message (the fleet verdict, then one line pointing at the inbox) goes to the person's own saved Telegram chat, through
 * the same notification driver InboxQ watches use. The driver resolves the bot token (vault, then
 * NOTIFICATION_TELEGRAM_TOKEN) but never a recipient, so the chat is resolved here from the person's saved destinations
 * (resolveDestinationsForUser): the human who pressed send, or for the scheduled send the admin who last set the
 * schedule. Best-effort and isolated: it never throws, never fails the inbox delivery and never causes a retry.
 * Outcome { ok, status: sent | held | unconfigured | recipient_not_member | recipient_unverified | failed, reason? }; only sent/held are ok.
 */
const TELEGRAM_UNCONFIGURED = /not configured|not provided|no driver registered/i;

function telegramText(verdict) {
  const v = noDash(verdict || 'Fleet hardware report').replace(/[*_`[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${v}\nDetails in your Quox inbox.`;
}

function defaultTelegram() {
  const ns = require('../notificationService.js');
  return {
    send: (input) => ns.sendNotification(input),
    // VULCAN on bde1a4b4d: auth's resolve-destinations has no membership check, so the scheduled ping re-reads the
    // person's org membership live (auth's internal member route): { role, active } | null. Throws on any failure.
    verifyRecipient: (orgId, userId) => require('../orgOwnerLookup.js').memberRole(orgId, userId),
    resolveRecipient: async (orgId, userId) => {
      if (!userId) return null;
      const d = await ns.resolveDestinationsForUser(userId, orgId, ['telegram']);
      return (d && d.telegram) || null;
    },
  };
}

// The roles that can set the schedule (PUT schedule: requireHumanAdmin, ADMIN_ROLES in utils/httpAuth.js).
const SCHEDULE_ADMIN_ROLES = new Set(['owner', 'admin']);

async function pingTelegram(orgId, verdict, { telegram, userId, requireAdmin = false } = {}) {
  const tg = telegram || defaultTelegram();
  try {
    if (!userId) return { ok: false, status: 'unconfigured', reason: 'no person to send it to (nobody has set the schedule)' };
    // Scheduled send: the recipient is whoever last set the schedule, so confirm they are STILL an active owner/admin
    // of this org before anything is sent. Removed, demoted or inactive: recipient_not_member. A failed lookup is
    // fail-closed (failed, nothing sent). An adapter with no membership check at all is fail-closed too
    // (recipient_unverified, nothing sent): the check is never skipped.
    if (requireAdmin) {
      if (typeof tg.verifyRecipient !== 'function') {
        return { ok: false, status: 'recipient_unverified', reason: 'no membership check is available, so the person who set the schedule cannot be confirmed as an admin' };
      }
      let m;
      try { m = await tg.verifyRecipient(orgId, userId); } catch (e) {
        return { ok: false, status: 'failed', reason: `membership check failed: ${String((e && e.message) || e).slice(0, 200)}` };
      }
      if (!m || m.active !== true || !SCHEDULE_ADMIN_ROLES.has(m.role)) {
        return { ok: false, status: 'recipient_not_member', reason: 'the person who set the schedule is no longer an active owner or admin of this org' };
      }
    }
    const recipient = await tg.resolveRecipient(orgId, userId);
    if (!recipient) return { ok: false, status: 'unconfigured', reason: 'no Telegram chat saved in your notification settings' };
    const r = await tg.send({ channel: 'telegram', recipient, orgId, title: null, message: telegramText(verdict), priority: 'normal' });
    if (r && r.held) return { ok: true, status: 'held' };
    if (r && r.success !== false && r.ok !== false && !r.error) return { ok: true, status: 'sent' };
    const reason = String((r && r.error) || 'the Telegram send was refused').slice(0, 240);
    return { ok: false, status: TELEGRAM_UNCONFIGURED.test(reason) ? 'unconfigured' : 'failed', reason };
  } catch (e) {
    return { ok: false, status: 'failed', reason: String((e && e.message) || e).slice(0, 240) };
  }
}

function recordTelegram(store, orgId, at, t) {
  try {
    if (store && typeof store.recordReportTelegram === 'function') store.recordReportTelegram(orgId, { at, status: t.status, error: t.ok ? null : t.reason });
  } catch { /* the Telegram record is best-effort too */ }
}

/**
 * Build and deliver the report to the org's inbox, then ping Telegram (best-effort, result.telegram). Never throws.
 * @returns {Promise<{ sent: boolean, item_id?: string, verdict?: string, empty?: boolean, error?: string, deduplicated?: boolean }>}
 */
async function sendWeeklyReport(orgId, { store, notify, now = Date.now(), scheduled = false, week, telegram, userId } = {}) {
  let report;
  const st = store || require('./store.js');
  try {
    report = buildReportForOrg(st, orgId, now);
  } catch (e) {
    return { sent: false, error: `the report could not be built: ${String((e && e.message) || e).slice(0, 200)}` };
  }
  if (!(report.hosts || []).length) return { sent: false, empty: true, verdict: report.verdict };
  const { title, bodyMd } = reportMessage(report);
  const send = notify || require('../inboxMint.js').mintInboxItem;
  let delivered;
  try {
    const r = await send({
      orgId, title, bodyMd, kind: 'info', priority: 'normal',
      payload: {
        type: 'fleet_hw_weekly_report',
        scheduled: !!scheduled,
        week: week || isoWeekKey(now),
        since: report.since, until: report.until,
        verdict: report.verdict,
        hosts: (report.hosts || []).map((h) => ({ host: h.host, overall: h.overall, open: (h.open_faults || []).length, new: (h.new_this_week || []).length, got_worse: (h.got_worse || []).length })),
        parts_needed: ((report.parts && report.parts.needed) || []).length,
      },
    });
    if (!r || r.ok === false) return { sent: false, verdict: report.verdict, error: String((r && r.error) || 'delivery failed').slice(0, 240) };
    delivered = { sent: true, verdict: report.verdict, ...(r.itemId ? { item_id: r.itemId } : {}), ...(r.deduplicated ? { deduplicated: true } : {}) };
  } catch (e) {
    return { sent: false, verdict: report.verdict, error: String((e && e.message) || e).slice(0, 240) };
  }
  const tgResult = await pingTelegram(orgId, report.verdict, { telegram, userId, requireAdmin: !!scheduled });
  recordTelegram(st, orgId, new Date(now).toISOString(), tgResult);
  return { ...delivered, telegram: tgResult };
}

function createWeeklyReportScheduler({ resolveOrg, store, notify, telegram, now = () => Date.now(), tickMs = TICK_MS, maxBackoffTicks = MAX_BACKOFF_TICKS, maxWeekFailures = MAX_WEEK_FAILURES, logger, enabled = weeklyEnabled() } = {}) {
  if (typeof resolveOrg !== 'function') throw new Error('createWeeklyReportScheduler requires resolveOrg');
  const log = logger || ((m) => console.log(m));
  const getStore = () => store || require('./store.js');
  const totals = { ticks: 0, noop: 0, sent: 0, failed_ticks: 0, failures: 0, skipped_backoff: 0 };
  // Tick-level failures (operator org unconfirmable, store unreadable) back off in memory; delivery failures are durable.
  const state = { streak: 0, backoff: 0, last_tick_at: null, last_outcome: null, last_reason: null, last_error: null, last_telegram: null };
  let timer = null;
  let running = false;

  const noop = (reason, extra = {}) => {
    totals.noop += 1;
    state.last_outcome = 'noop'; state.last_reason = reason;
    return { outcome: 'noop', reason, ...extra };
  };

  function tickFail(msg) {
    totals.failures += 1;
    totals.failed_ticks += 1;
    state.streak += 1;
    state.backoff = Math.min(2 ** (state.streak - 1), maxBackoffTicks);
    state.last_outcome = 'failed'; state.last_reason = null;
    state.last_error = String(msg).slice(0, 240);
    log(`[FleetHwWeekly] tick FAILED (streak ${state.streak}, backing off ${state.backoff} tick(s)): ${state.last_error}`);
    return { outcome: 'failed', error: state.last_error };
  }

  async function tick() {
    if (running) return { outcome: 'busy' };
    running = true;
    totals.ticks += 1;
    const nowMs = now();
    state.last_tick_at = new Date(nowMs).toISOString();
    try {
      if (state.backoff > 0) {
        state.backoff -= 1;
        totals.skipped_backoff += 1;
        state.last_outcome = 'backoff';
        return { outcome: 'noop', reason: 'backoff' };
      }
      let orgId;
      try { orgId = await resolveOrg(); } catch (e) { orgId = undefined; state.last_error = `operator org lookup failed: ${e && e.message}`; }
      if (orgId === undefined) return tickFail(state.last_error || 'operator org could not be confirmed (auth did not answer)');
      if (!orgId) return noop('no_operator_org');
      const st = getStore();
      let schedule;
      try { schedule = st.getReportSchedule(orgId); } catch (e) { return tickFail(`schedule read failed: ${e && e.message}`); }
      state.streak = 0; state.backoff = 0; state.last_error = null;
      const d = dueState(schedule, nowMs, { tickMs, maxBackoffTicks, maxWeekFailures });
      if (!d.due) {
        if (d.reason === 'backoff') totals.skipped_backoff += 1;
        return noop(d.reason, { week: d.week });
      }
      const r = await sendWeeklyReport(orgId, { store: st, notify, telegram, userId: schedule.updated_by || null, now: nowMs, scheduled: true, week: d.week });
      const at = new Date(nowMs).toISOString();
      if (r.empty) { log('[FleetHwWeekly] tick noop: no hardware reports to send'); return noop('no_reports', { week: d.week }); }
      if (!r.sent) {
        totals.failures += 1;
        totals.failed_ticks += 1;
        st.recordReportFailure(orgId, { at, week: d.week, error: r.error });
        state.last_outcome = 'failed'; state.last_reason = null; state.last_error = r.error;
        log(`[FleetHwWeekly] delivery FAILED for ${d.week}: ${r.error}`);
        return { outcome: 'failed', week: d.week, error: r.error };
      }
      st.recordReportSent(orgId, { at, week: d.week, itemId: r.item_id });
      totals.sent += 1;
      state.last_outcome = 'sent'; state.last_reason = null;
      state.last_telegram = r.telegram || null;
      const tgNote = r.telegram ? (r.telegram.ok ? `telegram ${r.telegram.status}` : `telegram ${r.telegram.status}: ${r.telegram.reason || '-'}`) : 'telegram -';
      log(`[FleetHwWeekly] weekly hardware report for ${d.week} delivered (item ${r.item_id || '-'}, ${tgNote})`);
      return { outcome: 'sent', week: d.week, item_id: r.item_id, verdict: r.verdict, ...(r.telegram ? { telegram: r.telegram } : {}) };
    } catch (e) {
      return tickFail(`tick crashed: ${e && e.message}`);
    } finally { running = false; }
  }

  function start() {
    if (!enabled) { log('[FleetHwWeekly] scheduler not armed (set FLEET_HW_WEEKLY=1 to enable)'); return false; }
    if (timer) return true;
    timer = setInterval(() => { tick().catch((e) => log(`[FleetHwWeekly] tick crashed: ${e && e.message}`)); }, tickMs);
    if (timer.unref) timer.unref();
    log(`[FleetHwWeekly] scheduler armed (every ${Math.round(tickMs / 1000)}s, operator org only, no boot-time send)`);
    return true;
  }
  function stop() { if (timer) clearInterval(timer); timer = null; }

  function status() {
    return { enabled, armed: !!timer, interval_ms: tickMs, totals: { ...totals }, state: { ...state }, env_flag: 'FLEET_HW_WEEKLY' };
  }

  return { start, stop, tick, status };
}

module.exports = {
  weeklyEnabled, isoWeekKey, slotFor, nextSlot, dueState, buildReportForOrg, reportMessage, sendWeeklyReport, telegramText, pingTelegram, defaultTelegram,
  createWeeklyReportScheduler, TICK_MS, MAX_BACKOFF_TICKS, MAX_WEEK_FAILURES, DAYS,
};
