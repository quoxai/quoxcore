'use strict';
/**
 * QLLAMA P4b: summarise a host's PUSHED hardware history (lib/qllama/telemetry.js history(): one point per minute,
 * 24 h) over the last N minutes, for GET /api/v1/llama/watch, the llama_watch chat tool and `quox llama watch`.
 *
 * Per metric: min, avg, max, last and a trend word. The trend compares the average of the first third of the
 * metric's values with the average of the last third: a change of more than 10% (of the larger of the two) is
 * rising or falling, otherwise steady; with fewer than 3 values the trend is unknown, never guessed.
 * A value the host did not report is skipped, never counted as 0. Pure: no store, no clock of its own.
 */

const WATCH_DEFAULT_MINUTES = 60;
const WATCH_MAX_MINUTES = 1440;
const MINUTE_MS = 60 * 1000;
const TREND_BAND = 0.1;

// [output name, history field, scale]. gpu_active is pushed as a busy fraction; the watch speaks percent.
const METRICS = [
  ['package_w', 'package_w', 1],
  ['gpu_w', 'gpu_w', 1],
  ['cpu_w', 'cpu_w', 1],
  ['max_temp_c', 'max_temp_c', 1],
  ['mem_pressure_pct', 'mem_pressure_pct', 1],
  ['swap_used', 'swap_used', 1],
  ['gpu_busy_pct', 'gpu_active', 100],
];
// Only listed when at least one point carried it (many hosts never decode while watched).
const OPTIONAL_METRICS = [['decode_tps', 'decode_tps', 1]];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (v) => Math.round(v * 100) / 100;
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;

/** rising / falling / steady from first third vs last third; unknown under 3 values. */
function trendOf(values) {
  const v = Array.isArray(values) ? values.filter((x) => num(x) !== null) : [];
  if (v.length < 3) return 'unknown';
  const k = Math.max(1, Math.floor(v.length / 3));
  const a = mean(v.slice(0, k));
  const b = mean(v.slice(v.length - k));
  const band = TREND_BAND * Math.max(Math.abs(a), Math.abs(b));
  if (Math.abs(b - a) <= band) return 'steady';
  return b > a ? 'rising' : 'falling';
}

function statsOf(values) {
  if (!values.length) return { min: null, avg: null, max: null, last: null, trend: 'unknown' };
  return {
    min: round(Math.min(...values)), avg: round(mean(values)), max: round(Math.max(...values)),
    last: round(values[values.length - 1]), trend: trendOf(values),
  };
}

/**
 * @param {Array<object>} points history rows ({ minute, package_w, ... }), any order
 * @param {{ minutes?: number, now?: number }} opts
 */
function summarizeWindow(points, { minutes = WATCH_DEFAULT_MINUTES, now = Date.now() } = {}) {
  const since = now - minutes * MINUTE_MS;
  const rows = (Array.isArray(points) ? points : [])
    .filter((p) => p && num(p.minute) !== null && p.minute >= since && p.minute <= now)
    .sort((x, y) => x.minute - y.minute);
  const valuesOf = (field, scale) => rows.map((p) => num(p[field])).filter((v) => v !== null).map((v) => v * scale);

  const metrics = {};
  for (const [name, field, scale] of METRICS) metrics[name] = statsOf(valuesOf(field, scale));
  for (const [name, field, scale] of OPTIONAL_METRICS) {
    const v = valuesOf(field, scale);
    if (v.length) metrics[name] = statsOf(v);
  }
  return {
    minutes,
    points: rows.length,
    first_minute: rows.length ? new Date(rows[0].minute).toISOString() : null,
    last_minute: rows.length ? new Date(rows[rows.length - 1].minute).toISOString() : null,
    on_battery_minutes: rows.filter((p) => p.on_battery === 1).length,
    metrics,
  };
}

module.exports = { summarizeWindow, trendOf, WATCH_DEFAULT_MINUTES, WATCH_MAX_MINUTES };
