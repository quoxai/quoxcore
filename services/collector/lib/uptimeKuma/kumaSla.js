/**
 * Uptime Kuma SLA maths (NQ-KUMA P7). PURE and deterministic: no I/O, no clock reads (callers pass `now`),
 * no randomness. The same inputs always produce byte-identical output, which is what lets a signed
 * report be recomputed and compared.
 *
 * Inputs
 *   beats      [{ status, ts }]   Kuma heartbeats (0 down, 1 up, 2 pending, 3 maintenance), ts = epoch ms
 *   incidents  [{ id, opened_at, closed_at }]  outages Quox itself saw through the alert hook (kuma_incidents),
 *              used as a SECOND, independent source: it is reported alongside the beat-derived outages
 *              and never used to invent uptime.
 *
 * Rules (each one is a place a report could lie, so each is pinned by a test)
 *   - uptime % = up beats / (up + down + pending beats). Pending is NOT up. Maintenance is excluded from
 *     both sides and reported separately.
 *   - No beats in the window (or only maintenance beats) = status "no_data", uptime null. NEVER 100%.
 *   - An outage starts at the first DOWN beat and ends at the next UP beat (or a MAINTENANCE beat). One
 *     still open at the end of the window is counted to the window end and flagged ongoing.
 *   - Downtime is measured start-of-first-down-beat to first-recovery-beat, so it is bounded by beat
 *     resolution; the report says so.
 *   - A gap between consecutive beats longer than max(3 x interval, 180s), or from the window edge to the
 *     first/last beat, is a coverage gap: time Kuma did not observe. Reported, never counted as up.
 *   - MTTR = mean duration of RESOLVED outages only; null when none resolved.
 *   - The window never extends past `now`.
 */

'use strict';

const STATUS = Object.freeze({ DOWN: 0, UP: 1, PENDING: 2, MAINTENANCE: 3 });
const MIN_GAP_SECONDS = 180;
const MAX_SPAN_DAYS = 366;
const SCHEMA = 'quox.kuma.sla/1';

const round3 = (n) => Math.round(n * 1000) / 1000;
const iso = (ms) => new Date(ms).toISOString();
const secs = (a, b) => Math.max(0, Math.round((b - a) / 1000));

class SlaInputError extends Error {
  constructor(message) { super(message); this.name = 'SlaInputError'; this.code = 'invalid_input'; }
}

/**
 * Resolve a reporting period to [fromMs, toMs) clamped to `now`.
 * @param {{month?:string, from?:string, to?:string}} spec  month 'YYYY-MM', or from/to ISO instants
 * @param {number} now epoch ms
 */
function resolvePeriod(spec, now) {
  const s = spec || {};
  let fromMs; let toMs; let label; let kind;
  if (s.month !== undefined && s.month !== null && s.month !== '') {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(s.month));
    if (!m) throw new SlaInputError('month must look like YYYY-MM');
    fromMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, 1);
    toMs = Date.UTC(Number(m[1]), Number(m[2]), 1);
    label = m[0]; kind = 'month';
  } else if (s.from || s.to) {
    fromMs = Date.parse(s.from); toMs = Date.parse(s.to);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new SlaInputError('from and to must both be valid ISO dates');
    label = `${iso(fromMs)}..${iso(toMs)}`; kind = 'range';
  } else {
    throw new SlaInputError('give a month (YYYY-MM) or both from and to');
  }
  if (toMs <= fromMs) throw new SlaInputError('the period end must be after its start');
  if ((toMs - fromMs) / 86400000 > MAX_SPAN_DAYS) throw new SlaInputError(`the period may span at most ${MAX_SPAN_DAYS} days`);
  if (fromMs >= now) throw new SlaInputError('the period starts in the future: there is nothing to report yet');
  const effectiveToMs = Math.min(toMs, now);
  return { kind, label, from: iso(fromMs), to: iso(toMs), fromMs, toMs, effectiveToMs, partial: effectiveToMs < toMs };
}

/**
 * One monitor's SLA over the resolved period.
 * @param {{monitorId:(string|number), name?:string, beats:Array, incidents?:Array, intervalSec?:number}} m
 * @param {{fromMs:number, effectiveToMs:number}} period
 */
function computeMonitorSla(m, period) {
  const { fromMs, effectiveToMs } = period;
  const windowSec = secs(fromMs, effectiveToMs);
  const gapThresholdSec = Math.max(MIN_GAP_SECONDS, 3 * (Number(m.intervalSec) > 0 ? Number(m.intervalSec) : 60));
  const beats = (Array.isArray(m.beats) ? m.beats : [])
    .filter((b) => b && Number.isFinite(b.ts) && b.ts >= fromMs && b.ts < effectiveToMs && [0, 1, 2, 3].includes(b.status))
    .sort((a, b) => a.ts - b.ts);

  const c = { up: 0, down: 0, pending: 0, maintenance: 0 };
  for (const b of beats) {
    if (b.status === STATUS.UP) c.up += 1;
    else if (b.status === STATUS.DOWN) c.down += 1;
    else if (b.status === STATUS.PENDING) c.pending += 1;
    else c.maintenance += 1;
  }
  const counted = c.up + c.down + c.pending;

  const base = {
    monitor_id: String(m.monitorId),
    name: m.name == null ? null : String(m.name),
    beats: { total: beats.length, up: c.up, down: c.down, pending: c.pending, maintenance: c.maintenance, counted },
    quox_incidents: shapeIncidents(m.incidents, period),
  };

  if (counted === 0) {
    return {
      ...base,
      status: 'no_data',
      note: beats.length === 0 ? 'Kuma returned no heartbeats for this monitor in the period' : 'only maintenance heartbeats in the period',
      uptime_pct: null,
      outages: { count: 0, total_downtime_seconds: 0, longest_seconds: 0, mttr_seconds: null, items: [] },
      coverage: { window_seconds: windowSec, gap_threshold_seconds: gapThresholdSec, gap_seconds: windowSec, gaps: beats.length ? [] : [{ from: iso(fromMs), to: iso(effectiveToMs), seconds: windowSec }] },
    };
  }

  // Outages: DOWN beat opens, UP or MAINTENANCE beat closes, window end closes an ongoing one.
  const items = [];
  let open = null;
  for (const b of beats) {
    if (b.status === STATUS.DOWN) {
      if (!open) open = { start: b.ts };
    } else if (open && (b.status === STATUS.UP || b.status === STATUS.MAINTENANCE)) {
      items.push({ start: open.start, end: b.ts, ongoing: false, ended_by: b.status === STATUS.UP ? 'recovery' : 'maintenance' });
      open = null;
    }
  }
  if (open) items.push({ start: open.start, end: effectiveToMs, ongoing: true, ended_by: 'period_end' });
  const outageItems = items.map((o) => ({ from: iso(o.start), to: iso(o.end), seconds: secs(o.start, o.end), ongoing: o.ongoing, ended_by: o.ended_by }));
  const resolved = outageItems.filter((o) => !o.ongoing);
  const total = outageItems.reduce((a, o) => a + o.seconds, 0);

  // Coverage gaps
  const gaps = [];
  const addGap = (a, b) => { const s = secs(a, b); if (s > gapThresholdSec) gaps.push({ from: iso(a), to: iso(b), seconds: s }); };
  addGap(fromMs, beats[0].ts);
  for (let i = 1; i < beats.length; i += 1) addGap(beats[i - 1].ts, beats[i].ts);
  addGap(beats[beats.length - 1].ts, effectiveToMs);

  return {
    ...base,
    status: 'ok',
    uptime_pct: round3((c.up / counted) * 100),
    outages: {
      count: outageItems.length,
      total_downtime_seconds: total,
      longest_seconds: outageItems.reduce((a, o) => Math.max(a, o.seconds), 0),
      mttr_seconds: resolved.length ? Math.round(resolved.reduce((a, o) => a + o.seconds, 0) / resolved.length) : null,
      items: outageItems,
    },
    coverage: { window_seconds: windowSec, gap_threshold_seconds: gapThresholdSec, gap_seconds: gaps.reduce((a, g) => a + g.seconds, 0), gaps },
  };
}

/** Quox-observed incidents (kuma_incidents) that overlap the period. */
function shapeIncidents(incidents, period) {
  const list = (Array.isArray(incidents) ? incidents : []).filter((i) => {
    const o = Date.parse(i && i.opened_at); const cl = i && i.closed_at ? Date.parse(i.closed_at) : Infinity;
    return Number.isFinite(o) && o < period.effectiveToMs && cl > period.fromMs;
  }).sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at) || String(a.id).localeCompare(String(b.id)));
  const items = list.map((i) => {
    const o = Math.max(Date.parse(i.opened_at), period.fromMs);
    const cl = i.closed_at ? Math.min(Date.parse(i.closed_at), period.effectiveToMs) : period.effectiveToMs;
    return { id: String(i.id), opened_at: i.opened_at, closed_at: i.closed_at || null, seconds_in_period: secs(o, cl), open: !i.closed_at };
  });
  return { count: items.length, total_seconds: items.reduce((a, i) => a + i.seconds_in_period, 0), items };
}

/** Org rollup over per-monitor results. Monitors with no data are counted, never averaged in. */
function rollup(perMonitor) {
  const withData = perMonitor.filter((p) => p.status === 'ok');
  const up = withData.reduce((a, p) => a + p.beats.up, 0);
  const counted = withData.reduce((a, p) => a + p.beats.counted, 0);
  const allItems = withData.flatMap((p) => p.outages.items);
  const resolved = allItems.filter((o) => !o.ongoing);
  return {
    monitors_total: perMonitor.length,
    monitors_with_data: withData.length,
    monitors_no_data: perMonitor.length - withData.length,
    uptime_pct: counted ? round3((up / counted) * 100) : null,
    uptime_basis: 'beat-weighted across monitors with data',
    outages: {
      count: withData.reduce((a, p) => a + p.outages.count, 0),
      total_downtime_seconds: withData.reduce((a, p) => a + p.outages.total_downtime_seconds, 0),
      longest_seconds: allItems.reduce((a, o) => Math.max(a, o.seconds), 0),
      mttr_seconds: resolved.length ? Math.round(resolved.reduce((a, o) => a + o.seconds, 0) / resolved.length) : null,
    },
    monitors_with_coverage_gaps: withData.filter((p) => p.coverage.gaps.length > 0).length,
    quox_incidents: { count: perMonitor.reduce((a, p) => a + p.quox_incidents.count, 0) },
  };
}

/**
 * Assemble the report object (this is what gets canonicalised, hashed and signed).
 * @param {{orgId:string, period:object, monitors:Array<{monitorId,name,beats,incidents,intervalSec}>, now:number}} i
 */
function buildReport({ orgId, period, monitors, now }) {
  if (!orgId) throw new SlaInputError('orgId is required');
  const perMonitor = (monitors || []).map((m) => computeMonitorSla(m, period))
    .sort((a, b) => String(a.monitor_id).localeCompare(String(b.monitor_id), 'en', { numeric: true }));
  return {
    schema: SCHEMA,
    org_id: orgId,
    period: { kind: period.kind, label: period.label, from: period.from, to: period.to, effective_to: iso(period.effectiveToMs), partial: period.partial },
    generated_at: iso(now),
    method: {
      sources: ['uptime kuma heartbeats (getMonitorBeats)', 'quox kuma_incidents (alert hook)'],
      uptime: 'up beats / (up + down + pending beats); pending is not up; maintenance excluded and reported separately',
      outage: 'first down beat to the next up or maintenance beat; open outages counted to the period end',
      resolution: 'downtime is bounded by heartbeat resolution; coverage gaps are time Kuma did not observe and are never counted as up',
    },
    monitors: perMonitor,
    rollup: rollup(perMonitor),
  };
}

function fmtDuration(s) {
  if (s === null || s === undefined) return '-';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

module.exports = { SCHEMA, STATUS, SlaInputError, resolvePeriod, computeMonitorSla, rollup, buildReport, fmtDuration, MIN_GAP_SECONDS };
