'use strict';

/**
 * Wazuh daily triage digest scheduler (WAZ P6). Server side, in the collector process, never a browser timer.
 * Once a day per org with an active Wazuh hook it posts ONE inbox item summarising the open Wazuh incidents
 * seen in the last 24h (all levels; level >= 12 also alerted on their own when they opened).
 *
 * Loop hygiene (the triad, house reference lib/proxmoxPoolScheduler.js):
 *   1. Failures are counted DISTINCTLY from empty. "No open incidents" is `empty`: nothing is posted, the day
 *      is marked done, and it is never a failure. A mint that throws or answers ok:false is `failed`.
 *   2. A failing org backs off for a growing, CAPPED number of ticks (1, 2, 4 ... maxBackoffTicks).
 *   3. A day's digest that has failed maxAttempts times is RETIRED durably (wazuh_digest_state.last_outcome
 *      'retired', last_digest_at set), so neither the next tick nor a restart retries it: no retry storm.
 *      The next day's cycle is a fresh attempt.
 * Not boot-triggered: start() only arms an unref'd interval with no startup timer, so a restart never fires a run.
 *
 * WAZ-10 AWARE: every tick beats on LUCID feed `wazuh` (declared expected, ttl three ticks) for each org with a hook,
 * before that org's digest work, so a backing-off or not-due org is still visibly alive and silence is a fact. A
 * heartbeat failure is counted DISTINCTLY (heartbeat_failures) and never stops the digest. A digest retired after
 * maxAttempts raises ONE ask, wazuh:digest, for the owner; the next delivered or empty digest retracts it.
 * WAZ-10 SURFACED: the cadence (and the window the digest covers) is the org setting WAZUH_DIGEST_INTERVAL_HOURS and
 * the "high" mark is WAZUH_ALERT_LEVEL, both resolved per org per tick through lib/wazuhSettings.js (defaults 24h, 12).
 * WAZ P11 slice 2: each tick, per org, next to the quiet sweep, escalates unowned high/critical Wazuh governance incidents
 * older than WAZUH_UNOWNED_ESCALATE_HOURS (wazuhAlerts.escalateUnowned; retired once escalated). Delivered escalations
 * and escalation failures are counted separately (escalated, escalation_failures); a failure never stops the digest.
 * WAZ P12: with WAZUH_UNOWNED_ESCALATE_SLOT set, each escalation also posts once to that org slot, counted apart as
 * slot_posted, slot_skipped (not in the roster / no hand-off) and slot_failures (the post threw or was refused).
 * WAZ-11 (audit 2): then wazuhAlerts.remindQuietOpen sends ONE reminder per open, unowned governance incident whose Wazuh
 * side closed on quiet 24h+ ago (any severity; retired once sent), counted as quiet_reminded / quiet_reminder_failures.
 */

const { runAttributed } = require('./jobs/defaultRunner.js');

const TICK_MS = 15 * 60 * 1000;
const DIGEST_EVERY_MS = 24 * 60 * 60 * 1000;
const MAX_BACKOFF_TICKS = 8; // 2h at the default cadence
const MAX_ATTEMPTS = 4;
const FEED = 'wazuh';
const HEARTBEAT_TTL_S = (3 * TICK_MS) / 1000; // three ticks
const DIGEST_SUBJECT = 'wazuh:digest';

function createWazuhDigestScheduler({
  alerts = require('./wazuhAlerts.js'),
  notify,
  now = () => Date.now(),
  tickMs = TICK_MS,
  digestEveryMs, // injected = fixed for every org (tests, ops); omitted = the org setting, per org per tick
  maxBackoffTicks = MAX_BACKOFF_TICKS,
  maxAttempts = MAX_ATTEMPTS,
  settings = require('./wazuhSettings.js'),
  lucid,
  journal,
  logger,
} = {}) {
  const log = logger || ((m) => console.log(m));
  const send = typeof notify === 'function' ? notify : (fields) => alerts.mint(fields);
  const orgState = new Map(); // org -> { streak, backoff }
  const totals = { ticks: 0, delivered: 0, empty: 0, failures: 0, failed_ticks: 0, retired: 0, skipped_backoff: 0, not_due: 0, heartbeats: 0, heartbeat_failures: 0, quiet_closed: 0, sweep_failures: 0, escalated: 0, escalation_failures: 0, slot_posted: 0, slot_skipped: 0, slot_failures: 0, quiet_reminded: 0, quiet_reminder_failures: 0, cve_gone_closed: 0, cve_still_present: 0, cve_verify_failures: 0 };
  let timer = null;
  let running = false;
  const L = () => lucid || require('./lucid/emit.js');
  const J = () => journal || require('./lucid/journal.js');
  const everyFor = (orgId) => (Number.isFinite(digestEveryMs) && digestEveryMs > 0 ? digestEveryMs : settings.digestEveryMs(orgId));

  /** LUCID not ready (tests, early boot) is not a failure; a throw is, counted on its own and logged. */
  function heartbeat(orgId) {
    try {
      const j = J();
      if (typeof j.isReady === 'function' && !j.isReady()) return;
      if (typeof j.declareExpected === 'function') j.declareExpected(orgId, [FEED]);
      L().emit({ org_id: orgId, kind: 'heartbeat', ttl_s: HEARTBEAT_TTL_S, source: { surface: 'collector', feed: FEED } });
      totals.heartbeats += 1;
    } catch (e) {
      totals.heartbeat_failures += 1;
      log(`[WazuhDigest] org=${orgId} heartbeat FAILED (digest unaffected): ${(e && e.message) || e}`);
    }
  }

  /** Plain words only: the failure text stays in the log line, never in LUCID. */
  function digestAsk(orgId, failCount) {
    try {
      const j = J();
      if (typeof j.isReady === 'function' && !j.isReady()) return;
      L().emit({
        org_id: orgId, ledger: 'operational', subject: DIGEST_SUBJECT, kind: 'ask', source: { surface: 'collector', feed: FEED },
        state: { status: 'needs_you', issue: 'digest_retired', failed_runs: failCount, actor: { type: 'system', id: 'wazuh', name: 'Wazuh triage digest' } },
        summary: 'The Wazuh daily triage digest could not be delivered', salience: { needs: 'owner', gates: [] },
      });
    } catch (e) { log(`[WazuhDigest] org=${orgId} LUCID ask FAILED: ${(e && e.message) || e}`); }
  }

  function digestClear(orgId) {
    try {
      const j = J();
      if (typeof j.isReady === 'function' && !j.isReady()) return;
      const open = typeof j.getSubject === 'function' ? j.getSubject(orgId, DIGEST_SUBJECT) : null;
      if (!open || open.resolved_at) return;
      L().emit({ org_id: orgId, ledger: 'operational', subject: DIGEST_SUBJECT, kind: 'retract', source: { surface: 'collector', feed: FEED }, state: { status: 'resolved' } });
    } catch (e) { log(`[WazuhDigest] org=${orgId} LUCID retract FAILED: ${(e && e.message) || e}`); }
  }

  async function tickOrg(orgId) {
    const s = orgState.get(orgId) || { streak: 0, backoff: 0 };
    orgState.set(orgId, s);
    if (s.backoff > 0) {
      s.backoff -= 1;
      totals.skipped_backoff += 1;
      return 'backoff';
    }
    const t = now();
    const every = everyFor(orgId);
    const st = alerts.getDigestState(orgId) || {};
    const last = st.last_digest_at ? Date.parse(st.last_digest_at) : NaN;
    if (Number.isFinite(last) && t - last < every) { totals.not_due += 1; return 'not_due'; }
    const at = new Date(t).toISOString();

    const incidents = alerts.digestIncidents(orgId, { sinceMs: t - every });
    if (!incidents.length) {
      alerts.setDigestState(orgId, { lastDigestAt: at, lastAttemptAt: at, lastOutcome: 'empty', failCount: 0 });
      s.streak = 0; s.backoff = 0;
      totals.empty += 1;
      digestClear(orgId);
      return 'empty';
    }

    let ok = false; let why = '';
    try {
      const windowHours = Math.round(every / 3600000);
      const r = await send(alerts.buildDigest(orgId, incidents, { windowHours, notifyLevel: settings.notifyLevel(orgId) }));
      ok = !(r && r.ok === false);
      if (!ok) why = (r && r.error) || 'mint answered ok:false';
    } catch (e) { why = (e && e.message) || String(e); }

    if (ok) {
      alerts.setDigestState(orgId, { lastDigestAt: at, lastAttemptAt: at, lastOutcome: 'delivered', failCount: 0 });
      s.streak = 0; s.backoff = 0;
      totals.delivered += 1;
      digestClear(orgId);
      log(`[WazuhDigest] org=${orgId} digest delivered: ${incidents.length} open incident(s)`);
      return 'delivered';
    }

    totals.failures += 1;
    const failCount = (st.fail_count || 0) + 1;
    if (failCount >= maxAttempts) {
      alerts.setDigestState(orgId, { lastDigestAt: at, lastAttemptAt: at, lastOutcome: 'retired', failCount: 0 });
      s.streak = 0; s.backoff = 0;
      totals.retired += 1;
      digestAsk(orgId, failCount);
      log(`[WazuhDigest] org=${orgId} digest FAILED ${failCount} time(s), retiring this cycle's digest (next attempt in ${Math.round(every / 3600000)}h): ${why}`);
      return 'retired';
    }
    alerts.setDigestState(orgId, { lastDigestAt: st.last_digest_at || null, lastAttemptAt: at, lastOutcome: 'failed', failCount });
    s.streak += 1;
    s.backoff = Math.min(2 ** (s.streak - 1), maxBackoffTicks);
    log(`[WazuhDigest] org=${orgId} digest FAILED (attempt ${failCount} of ${maxAttempts}, backing off ${s.backoff} tick(s)): ${why}`);
    return 'failed';
  }

  /** One pass over every org with an active hook. Single flight. Never throws. */
  async function tick() {
    const out = { orgs: 0, delivered: 0, empty: 0, failed: 0, retired: 0, backoff: 0, not_due: 0 };
    if (running) return { ...out, skipped: 'overlap' };
    running = true;
    totals.ticks += 1;
    try {
      const orgs = alerts.digestOrgs();
      out.orgs = orgs.length;
      for (const orgId of orgs) {
        await runAttributed('wazuh-digest-org', async () => {
          heartbeat(orgId);
          // WAZ P11 verify-to-close: close incidents quiet past the window without waiting for another alert. A failure is
          // counted on its own and never stops the digest for this org.
          if (typeof alerts.sweepQuiet === 'function') {
            try { totals.quiet_closed += (alerts.sweepQuiet(orgId) || {}).closed || 0; } catch (e) {
              totals.sweep_failures += 1;
              log(`[WazuhDigest] org=${orgId} quiet sweep FAILED: ${e && e.message}`);
            }
          }
          // WAZ P12: a resolved CVE incident closes only when the indexer no longer reports the CVE on its host(s); an
          // unreadable host state is a failure (left resolved), counted on its own and never stops the digest for this org.
          if (typeof alerts.verifyCveGone === 'function') {
            try {
              const v = (await alerts.verifyCveGone(orgId)) || {};
              totals.cve_gone_closed += Number(v.closed) || 0;
              totals.cve_still_present += Number(v.still_present) || 0;
              totals.cve_verify_failures += Number(v.failed) || 0;
              if (v.failed) log(`[WazuhDigest] org=${orgId} CVE verify: ${v.failed} failure(s) (left resolved)`);
            } catch (e) {
              totals.cve_verify_failures += 1;
              log(`[WazuhDigest] org=${orgId} CVE verify FAILED: ${e && e.message}`);
            }
          }
          // WAZ P11 slice 2: escalate unowned high Wazuh incidents. Counted on its own; never stops the digest for this org.
          if (typeof alerts.escalateUnowned === 'function') {
            try {
              const e = (await alerts.escalateUnowned(orgId)) || {};
              totals.escalated += Number(e.escalated) || 0;
              totals.escalation_failures += Number(e.failed) || 0;
              // WAZ P12: the org-configured slot post, counted apart (a slot failure is not an escalation failure).
              totals.slot_posted += Number(e.slot_posted) || 0;
              totals.slot_skipped += Number(e.slot_skipped) || 0;
              totals.slot_failures += Number(e.slot_failures) || 0;
              if (e.slot_failures) log(`[WazuhDigest] org=${orgId} unowned escalation slot: ${e.slot_failures} post failure(s)`);
              if (e.failed) log(`[WazuhDigest] org=${orgId} unowned escalation: ${e.failed} failure(s)`);
            } catch (e) {
              totals.escalation_failures += 1;
              log(`[WazuhDigest] org=${orgId} unowned escalation FAILED: ${e && e.message}`);
            }
          }
          // WAZ-11 (audit 2): ONE reminder per open, unowned governance incident whose Wazuh side went quiet 24h+ ago (any
          // severity). Counted on its own; never stops the digest for this org.
          if (typeof alerts.remindQuietOpen === 'function') {
            try {
              const q = (await alerts.remindQuietOpen(orgId)) || {};
              totals.quiet_reminded += Number(q.reminded) || 0;
              totals.quiet_reminder_failures += Number(q.failed) || 0;
              if (q.failed) log(`[WazuhDigest] org=${orgId} quiet-open reminder: ${q.failed} failure(s)`);
            } catch (e) {
              totals.quiet_reminder_failures += 1;
              log(`[WazuhDigest] org=${orgId} quiet-open reminder FAILED: ${e && e.message}`);
            }
          }
          let r;
          try { r = await tickOrg(orgId); } catch (e) {
            totals.failures += 1;
            log(`[WazuhDigest] org=${orgId} digest FAILED (store error): ${e && e.message}`);
            r = 'failed';
          }
          if (r === 'retired') { out.retired += 1; out.failed += 1; } else out[r] += 1;
        }, { org: orgId });
      }
      return out;
    } catch (e) {
      totals.failed_ticks += 1;
      log(`[WazuhDigest] tick FAILED: ${e && e.message}`);
      return { ...out, error: (e && e.message) || String(e) };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return api;
    timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return api;
  }

  function stop() { if (timer) clearInterval(timer); timer = null; }

  const stats = () => ({ ...totals });
  const api = { tick, start, stop, stats };
  return api;
}

module.exports = { createWazuhDigestScheduler, TICK_MS, DIGEST_EVERY_MS, MAX_BACKOFF_TICKS, MAX_ATTEMPTS, FEED, HEARTBEAT_TTL_S, DIGEST_SUBJECT };
