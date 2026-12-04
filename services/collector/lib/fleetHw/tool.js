'use strict';

/**
 * fleet_hw_read agent tool (HYPERION-NEXT P10): answers "is any hardware failing?" from the stored fleet hardware
 * reports. READ ONLY: it reads the store and never touches a host (a fresh check is `quox fleet hw refresh`).
 * The hardware is the instance operator's: the same instanceFleetRefusal as fleet_status gates it, so another org
 * gets an honest empty fleet. The org is ctx.orgId (the authenticated turn), never model input.
 */

const HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,62}|\d{1,3}(?:\.\d{1,3}){3})$/;
const brief = (f) => ({ severity: f.severity, component: f.component, title: f.title, meaning: f.meaning, action: f.action, first_seen: f.first_seen || null, ...(f.basis === 'events' ? { last_seen: f.last_seen || null } : {}) });

/**
 * HYPERION-NEXT P11: the window a weekly ask names. days (1 to 90) or period 'week' (= 7); neither = the current-state
 * read. Returns { days } | { error } | null.
 */
function windowDays(input) {
  const hasDays = input.days !== undefined && input.days !== null && input.days !== '';
  const hasPeriod = input.period !== undefined && input.period !== null && input.period !== '';
  if (!hasDays && !hasPeriod) return null;
  if (hasPeriod && String(input.period).toLowerCase() !== 'week') return { error: "period must be 'week' (or give days)" };
  if (!hasDays) return { days: 7 };
  const n = typeof input.days === 'number' ? input.days : (/^\d{1,3}$/.test(String(input.days).trim()) ? Number(input.days) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > 90) return { error: 'days must be a whole number from 1 to 90' };
  return { days: n };
}

/**
 * The weekly report for chat ("how's the hardware this week?", "what got worse?"): the same builder and store reads
 * as GET /api/v1/fleet/hw/report, cut down for the model. Only hosts with something to say are listed; the coverage
 * note says plainly when history does not reach back the whole window.
 */
function weeklyForChat(store, orgId, days, now) {
  const weekly = require('./weekly.js');
  const since = new Date(now - days * 86400e3).toISOString();
  const until = new Date(now).toISOString();
  const latestReports = store.latest(orgId);
  const historyByHost = store.reportsAround(orgId, since);
  const rep = weekly.buildWeeklyReport({ latestReports, historyByHost, events: store.newEvents(orgId, since), parts: store.listParts(orgId), since, until });
  const span = days === 7 ? 'week' : `${days} days`;
  let coveredFrom = null;
  let noBaseline = 0;
  for (const r of latestReports) {
    const { baseline, full } = weekly.pickBaseline(historyByHost[r.host], since, r);
    if (!baseline) noBaseline += 1;
    else if (!full && (!coveredFrom || baseline.checked_at > coveredFrom)) coveredFrom = baseline.checked_at;
  }
  let note;
  if (!rep.hosts.length) note = 'No hardware reports yet, so there is nothing to compare.';
  else if (rep.coverage.full_week) note = `Covers the full ${days} days: every host is compared with a report from before ${since.slice(0, 10)}.`;
  else {
    const bits = [];
    if (coveredFrom) bits.push(`hardware history only reaches back to ${coveredFrom.slice(0, 10)}, so changes are counted since then`);
    if (noBaseline) bits.push(`${noBaseline} host${noBaseline === 1 ? ' has' : 's have'} no earlier report to compare with`);
    note = `Not a full ${span}: ${bits.join('; ') || 'history does not reach the start of the window'}. Say so; do not call it a full ${span}.`;
  }
  const said = (h) => h.overall === 'unknown' || h.open_faults.length || h.new_this_week.length || h.resolved_this_week.length || h.got_worse.length
    || (h.flapping || []).length || (h.recovered_flapping || []).length;
  const hosts = rep.hosts.filter(said);
  return {
    success: true,
    period: span,
    since: rep.since,
    until: rep.until,
    verdict: rep.verdict,
    coverage: { full_week: rep.coverage.full_week, since: coveredFrom ? coveredFrom.slice(0, 10) : since.slice(0, 10), note },
    hosts,
    quiet_hosts: rep.hosts.length - hosts.length,
    parts: rep.parts,
    note: 'Weekly view: open_faults are open now; new_this_week first appeared in the window; resolved_this_week cleared; flapping failed and recovered repeatedly, faults_24h in the last day, still failing on and off; recovered_flapping did the same but has been quiet since quiet_since (a recovery event, no fault for 2 h or more): say it recovered and ask the person to confirm the fix, never that it is fixed; got_worse compares with the earlier report. quiet_hosts had nothing to say. parts are the open parts list, one row per physical part (ids lists the list items); flapping on a part = still failing on and off, recovered_since = recovered at that time, confirm the fix. Read only; a fresh check is quox fleet hw refresh, the full report is quox fleet hw report.',
  };
}

/**
 * HYPERION-NEXT P13 S3: the gate both tools use by default. The operator reads as before. An org with its OWN Bastion
 * bound (fleetBastion/orgFleet.js orgFleetRoute) reads its own rows: the store is keyed by ctx.orgId, so it never
 * sees the operator's hardware, and no Bastion is called (these tools never touch a host). Anyone else gets the
 * plain no-fleet answer or a failure, as before.
 */
async function orgAwareRefusal(ctx = {}, _deps = {}, opts = {}) {
  const route = await require('../fleetBastion/orgFleet.js').orgFleetRoute(ctx || {}, opts || {});
  if (route.kind === 'operator' || route.kind === 'bound') return null;
  return route.result;
}

async function fleetHwRead(input = {}, ctx = {}, deps = {}) {
  const host = typeof input.host === 'string' ? input.host.trim() : '';
  if (host && !HOST_RE.test(host)) return { success: false, _inputInvalid: true, error: 'host must be a short hostname' };
  const win = windowDays(input);
  if (win && win.error) return { success: false, _inputInvalid: true, error: win.error };
  if (win && host) return { success: false, _inputInvalid: true, error: 'the weekly view covers every host: give days or host, not both' };
  const refusal = deps.refusal || orgAwareRefusal;
  const r = await refusal(ctx, {}, { host: host || undefined });
  if (r) return r;
  const store = deps.store || require('./store.js');
  if (win) return weeklyForChat(store, ctx.orgId, win.days, deps.now ? deps.now() : Date.now());
  if (host) {
    const rep = store.get(ctx.orgId, host);
    if (!rep) return { success: true, host, found: false, message: `No hardware report for ${host} yet. A fresh check is: quox fleet hw refresh ${host}` };
    return {
      success: true, host, found: true, overall: rep.overall, checked_at: rep.checked_at, model: rep.model || null,
      components: rep.components, dimms: rep.dimms ? { count: rep.dimms.count, total_gb: rep.dimms.total_gb } : null,
      power_restore_policy: rep.power_restore_policy || null,
      sensors: rep.sensors || null,
      findings: (rep.findings || []).map(brief), gaps: rep.gaps || [],
    };
  }
  const reports = store.latest(ctx.orgId);
  if (!reports.length) return { success: true, count: 0, hosts: [], message: 'No hardware reports yet. A fresh check is: quox fleet hw refresh' };
  const hosts = reports.map((rep) => ({
    host: rep.host, overall: rep.overall, checked_at: rep.checked_at, model: rep.model || null,
    problems: (rep.findings || []).filter((f) => f.severity !== 'info').map(brief),
    gaps: rep.gaps || [],
  }));
  const failing = hosts.filter((h) => h.overall === 'fault' || h.overall === 'warn');
  const by = (o) => hosts.filter((h) => h.overall === o).length;
  return {
    success: true,
    count: hosts.length,
    overall: { fault: by('fault'), warn: by('warn'), ok: by('ok'), unknown: by('unknown') },
    failing: failing.map((h) => h.host),
    hosts,
    note: 'Severity: fault = broken now, act; warn = degrading or a past critical event; info findings are omitted here (cold room, lid opened, log cleared). Detail per host: fleet_hw_read with host.',
  };
}

/**
 * fleet_hw_parts: "what hardware do I need to buy?" from the org's hardware parts list (fleet_hw_parts table). READ
 * ONLY: adding or marking items is a person's job (quox fleet hw parts add / set; the REST refuses agents). Same
 * operator refusal gate as fleet_hw_read; the org is ctx.orgId, never model input.
 */
async function fleetHwParts(input = {}, ctx = {}, deps = {}) {
  const refusal = deps.refusal || orgAwareRefusal;
  const r = await refusal(ctx, {}, {});
  if (r) return r;
  const store = deps.store || require('./store.js');
  const all = input && (input.include_closed === true || input.include_closed === 'true');
  const rows = store.listParts(ctx.orgId, { all });
  const parts = rows.map((p) => ({
    id: p.part_id, host: p.host, part: p.part, part_number: p.part_number || null, reason: p.reason || null,
    priority: p.priority, status: p.status, source: p.source, evidence: p.evidence || null, note: p.note || null,
    fault_cleared: !!p.finding_cleared, added: p.created_at, updated: p.updated_at,
  }));
  if (!parts.length) return { success: true, count: 0, parts: [], message: all ? 'The hardware parts list is empty.' : 'No hardware parts needed right now. Failed fans, power supplies, RAID batteries, disks and memory add themselves when a hardware check finds them; a person adds the rest with quox fleet hw parts add.' };
  const by = (k, v) => parts.filter((p) => p[k] === v).length;
  return {
    success: true,
    count: parts.length,
    by_status: { needed: by('status', 'needed'), ordered: by('status', 'ordered'), ...(all ? { fitted: by('status', 'fitted'), dropped: by('status', 'dropped') } : {}) },
    by_priority: { now: by('priority', 'now'), soon: by('priority', 'soon'), later: by('priority', 'later') },
    parts,
    note: 'Priority now = a failed part (from a hardware fault). fault_cleared = the fault no longer shows, the item stays open until a person marks it. Read only: a person changes the list with quox fleet hw parts add / quox fleet hw parts set <id> --status ordered|fitted|dropped.',
  };
}

module.exports = { fleetHwRead, fleetHwParts, orgAwareRefusal };
