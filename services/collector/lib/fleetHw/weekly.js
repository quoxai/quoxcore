'use strict';

/**
 * Fleet hardware weekly report (HYPERION-NEXT P11). Pure and deterministic: no store, no clock.
 *
 *   buildWeeklyReport({ latestReports, historyByHost, events, parts, since, until })
 *
 *   latestReports  the newest report per host (store.latest)
 *   historyByHost  { host: [reports] } around `since` (store.reportsAround): the comparison point is the newest report
 *                  at or before `since`; when history does not reach that far, the oldest one available, and the
 *                  report then says "since <date>" (coverage.full_week false), never claiming a full week
 *   events         SEL events (store.newEvents); counted when their own time (ts, else first_seen) is in [since, until]
 *   parts          open parts list rows (store.listParts)
 */

const RANK = { ok: 0, unknown: 0, warn: 1, fault: 2 };
const SEV_ORDER = { fault: 0, warn: 1 };
const PRIORITY_ORDER = { now: 0, soon: 1, later: 2 };
const MCE_KEY = 'cpu:kernel-mce';
/**
 * A flapping part whose most recent event is a recovery and that has logged no fault for this long is reported as
 * recovered (quiet_since), not "still failing on and off" (2026-11-17: hyp-01 Fan6B was swapped, last events a
 * deasserted Lower Critical and "Fan Redundancy Fully Redundant", and the report kept listing it as failing).
 */
const RECOVERY_QUIET_MS = 2 * 3600e3;

const stamp = (iso) => `${String(iso).slice(0, 10)} ${String(iso).slice(11, 16)} UTC`;
const isOpen = (f) => f && (f.severity === 'fault' || f.severity === 'warn');
const brief = (f) => ({ key: f.key, title: f.title, severity: f.severity });

/** The comparison point for a host: newest usable report at or before `since`, else the oldest usable one. */
function pickBaseline(reports, since, latest) {
  const usable = (reports || []).filter((r) => r && r.checked_at && r.overall !== 'unknown' && r !== latest
    && !(latest && latest.report_id && r.report_id === latest.report_id) && (!latest || r.checked_at < latest.checked_at))
    .slice().sort((a, b) => String(a.checked_at).localeCompare(String(b.checked_at)));
  if (!usable.length) return { baseline: null, full: false };
  const before = usable.filter((r) => r.checked_at <= since);
  if (before.length) return { baseline: before[before.length - 1], full: true };
  return { baseline: usable[0], full: false };
}

function mceCount(report) {
  const f = ((report && report.findings) || []).find((x) => x && x.key === MCE_KEY);
  return f && Number.isFinite(f.count) ? f.count : 0;
}

/**
 * Fault events in the last 24 h of the window for the part behind a finding key. Whole-server fan findings
 * (fan:chassis, fan:redundancy) count any fan's faults; other keys match their own sensor (last word of its name).
 */
function keyMatcher(key) {
  const part = String(key || '').split(':').slice(1).join(':');
  if (!part) return null;
  const wholeFan = key === 'fan:chassis' || key === 'fan:redundancy';
  return (e) => (wholeFan ? /^Fan\b/.test(String(e.sensor || '')) : String(e.sensor || '').split(' ').pop() === part);
}

function faultsLast24h(key, hostEvents, until) {
  const matches = keyMatcher(key);
  if (!matches) return 0;
  const dayAgo = new Date(Date.parse(until) - 86400e3).toISOString();
  return (hostEvents || []).filter((e) => e.severity === 'fault' && (e.ts || e.first_seen) >= dayAgo && matches(e)).length;
}

const isRecovery = (e) => e.direction === 'Deasserted' || e.severity === 'info' || /Fully Redundant|Redundancy Regained/i.test(String(e.event || ''));
const recordNo = (e) => { const n = parseInt(String(e.record_id || ''), 16); return Number.isFinite(n) ? n : null; };

/**
 * When the part behind a flapping key has recovered: the time of its most recent event, if that event is a recovery
 * (deasserted, redundancy regained, info) and no fault has been logged for RECOVERY_QUIET_MS before `until`; else
 * null. Same-second events are ordered by SEL record id (the store returns them newest first).
 */
function quietSince(key, hostEvents, until) {
  const matches = keyMatcher(key);
  if (!matches) return null;
  const evs = (hostEvents || []).map((e, i) => ({ e, i, t: e.ts || e.first_seen })).filter((x) => x.t && matches(x.e));
  if (!evs.length) return null;
  evs.sort((a, b) => {
    const byTime = String(a.t).localeCompare(String(b.t));
    if (byTime) return byTime;
    const ra = recordNo(a.e); const rb = recordNo(b.e);
    return ra !== null && rb !== null && ra !== rb ? ra - rb : a.i - b.i;
  });
  const last = evs[evs.length - 1];
  if (!isRecovery(last.e)) return null;
  const faults = evs.filter((x) => x.e.severity === 'fault');
  const lastFault = faults.length ? faults[faults.length - 1].t : null;
  if (lastFault && Date.parse(until) - Date.parse(lastFault) < RECOVERY_QUIET_MS) return null;
  return last.t;
}

function hostSection(latest, reports, hostEvents, since, until) {
  const { baseline, full } = pickBaseline(reports, since, latest);
  const findings = (latest.findings || []).filter(Boolean);
  const reachable = latest.overall !== 'unknown';
  const baseKeys = new Set(((baseline && baseline.findings) || []).filter(Boolean).map((f) => f.key));

  const open_faults = findings.filter(isOpen)
    .map((f, i) => ({ f, i }))
    .sort((a, b) => (SEV_ORDER[a.f.severity] - SEV_ORDER[b.f.severity]) || (a.i - b.i))
    .map(({ f }) => brief(f));

  const new_this_week = findings
    .filter((f) => isOpen(f) && f.first_seen && f.first_seen >= since && f.first_seen <= until && !(baseline && baseKeys.has(f.key)))
    .map((f) => ({ ...brief(f), first_seen: f.first_seen }));

  const presentKeys = new Set(findings.map((f) => f.key));
  const gone = baseline && reachable ? (baseline.findings || []).filter((f) => isOpen(f) && !presentKeys.has(f.key)) : [];
  // A part that read OK at the last check but still logged faults in the last 24 h is flapping, not fixed
  // (2026-11-17: hyp-01 Fan6B failed and recovered ~100 times an hour and was reported "resolved").
  const faults24h = (f) => faultsLast24h(f.key, hostEvents, until);
  const flapped = gone.map((f) => ({ ...brief(f), faults_24h: faults24h(f) })).filter((f) => f.faults_24h > 0)
    .map((f) => ({ f, quiet: quietSince(f.key, hostEvents, until) }));
  // still failing on and off vs. recovered and quiet since (still not "resolved": a person confirms the fix)
  const flapping = flapped.filter((x) => !x.quiet).map((x) => x.f);
  const recovered_flapping = flapped.filter((x) => x.quiet).map((x) => ({ ...x.f, quiet_since: x.quiet }));
  const flapKeys = new Set(flapped.map((x) => x.f.key));
  const resolved_this_week = gone.filter((f) => !flapKeys.has(f.key)).map(brief);

  const got_worse = [];
  if (baseline && reachable && (RANK[latest.overall] || 0) > (RANK[baseline.overall] || 0)) {
    got_worse.push({ what: 'overall', before: baseline.overall, now: latest.overall });
  }
  if (baseline && reachable) {
    const before = mceCount(baseline);
    const now = mceCount(latest);
    if (now > before) got_worse.push({ what: 'kernel machine checks', before, now });
  }
  for (const sev of ['fault', 'warn']) {
    const n = hostEvents.filter((e) => e.severity === sev).length;
    if (n > 0) got_worse.push({ what: `new ${sev} events in the hardware log`, before: 0, now: n });
  }

  let baseline_note;
  if (!baseline) baseline_note = 'no earlier report to compare with';
  else if (full) baseline_note = `compared with the report of ${stamp(baseline.checked_at)}`;
  else baseline_note = `history only reaches back to ${stamp(baseline.checked_at)}, compared with that`;
  if (!reachable) baseline_note = `the host did not answer the latest check (${stamp(latest.checked_at)}); ${baseline_note}`;

  return {
    section: { host: latest.host, model: latest.model || null, overall: latest.overall, open_faults, new_this_week, resolved_this_week, flapping, recovered_flapping, got_worse, baseline_note },
    baseline, full,
  };
}

/** One row per physical part: same host + same part name (case and spacing ignored). */
function dedupeParts(rows) {
  const out = [];
  const byKey = new Map();
  for (const p of rows) {
    const key = `${p.host}\u0000${String(p.part || '').trim().replace(/\s+/g, ' ').toLowerCase()}`;
    let row = byKey.get(key);
    if (!row) {
      row = { host: p.host, part: String(p.part || '').trim(), part_number: null, priority: p.priority, status: p.status, reason: null, ids: [], finding_cleared: true };
      byKey.set(key, row);
      out.push(row);
    }
    row.ids.push(p.part_id);
    if (!row.part_number && p.part_number) row.part_number = p.part_number;
    if (!row.reason && p.reason) row.reason = p.reason;
    if ((PRIORITY_ORDER[p.priority] ?? 9) < (PRIORITY_ORDER[row.priority] ?? 9)) row.priority = p.priority;
    if (!p.finding_cleared) row.finding_cleared = false;
    if (p.flapping) row.flapping = true;
    if (p.recovered_since && (!row.recovered_since || p.recovered_since > row.recovered_since)) row.recovered_since = p.recovered_since;
  }
  return out;
}

function buildWeeklyReport({ latestReports = [], historyByHost = {}, events = [], parts = [], since, until } = {}) {
  const latest = (latestReports || []).filter((r) => r && r.host).slice().sort((a, b) => String(a.host).localeCompare(String(b.host)));
  // An event is dated by its own BMC time (ts) when it has one; first_seen (when this tool imported it) is only the
  // fallback for undated events. The first poll imports a host's whole event history at once, so first_seen alone
  // would report years-old events as new this week.
  const eventTime = (e) => (e && (e.ts || e.first_seen)) || null;
  const inWindow = (events || []).filter((e) => { const t = eventTime(e); return t && t >= since && t <= until; });

  const hosts = [];
  const baselines = [];
  let full_week = latest.length > 0;
  let coveredFrom = null;
  for (const r of latest) {
    const { section, baseline, full } = hostSection(r, historyByHost[r.host], inWindow.filter((e) => e.host === r.host), since, until);
    hosts.push(section);
    if (baseline) baselines.push(baseline.checked_at);
    if (!full) full_week = false;
    if (baseline && !full && (!coveredFrom || baseline.checked_at > coveredFrom)) coveredFrom = baseline.checked_at;
  }
  baselines.sort();
  const coverage = { oldest_report_at: baselines[0] || null, full_week };

  const days = Math.round((Date.parse(until) - Date.parse(since)) / 86400e3);
  const period = full_week ? (days === 7 ? 'this week' : `in the last ${days} days`) : `since ${String(coveredFrom || since).slice(0, 10)}`;

  let verdict;
  if (!hosts.length) verdict = 'No hardware reports yet. Run: quox fleet hw refresh';
  else {
    const attention = hosts.filter((h) => h.open_faults.length).length;
    const worse = hosts.filter((h) => h.got_worse.length || h.new_this_week.length).length;
    const cleared = hosts.filter((h) => h.resolved_this_week.length).length;
    const parts2 = [];
    if (!attention && !worse) parts2.push(`${hosts.length} server${hosts.length === 1 ? ' looks' : 's look'} healthy, nothing got worse ${period}`);
    else {
      parts2.push(attention ? `${attention} server${attention === 1 ? ' needs' : 's need'} attention` : 'No server needs attention');
      parts2.push(worse ? `${worse} got worse ${period}` : `nothing got worse ${period}`);
    }
    if (cleared) parts2.push(`${cleared} had a fault clear`);
    verdict = parts2.join(', ');
  }

  // a part whose finding is flapping is not "fault cleared": it is still failing on and off
  // a recovered one says when it went quiet, so a person can confirm the fix and mark it (never marked here)
  const flapKeys = new Set(hosts.flatMap((h) => (h.flapping || []).map((f) => `${h.host}\u0000${f.key}`)));
  const recovered = new Map(hosts.flatMap((h) => (h.recovered_flapping || []).map((f) => [`${h.host}\u0000${f.key}`, f.quiet_since])));
  const open = (parts || []).filter(Boolean)
    // also a fault-cleared part whose finding came and went inside the week (so it was never in a baseline)
    .map((p) => {
      if (!p.finding_key) return p;
      const k = `${p.host}\u0000${p.finding_key}`;
      let flaps = flapKeys.has(k);
      let quiet = recovered.get(k) || null;
      if (!flaps && !quiet && p.finding_cleared) {
        const hostEvents = inWindow.filter((e) => e.host === p.host);
        if (faultsLast24h(p.finding_key, hostEvents, until) > 0) {
          quiet = quietSince(p.finding_key, hostEvents, until);
          flaps = !quiet;
        }
      }
      if (flaps) return { ...p, finding_cleared: 0, flapping: true };
      if (quiet) return { ...p, finding_cleared: 0, recovered_since: quiet };
      return p;
    });
  return {
    since, until, verdict, hosts,
    parts: { needed: dedupeParts(open.filter((p) => p.status === 'needed')), ordered: dedupeParts(open.filter((p) => p.status === 'ordered')) },
    coverage,
  };
}

module.exports = { buildWeeklyReport, pickBaseline, dedupeParts, RECOVERY_QUIET_MS };
