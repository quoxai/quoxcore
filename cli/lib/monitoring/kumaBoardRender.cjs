/**
 * NQ-KUMA-11: the Kuma board, a terminal picture of the org's Uptime Kuma (owner ask: "graphs, much
 * like kuma, but here in the command line"). PURE: data in, text out. No network, no env reads.
 *
 * ONE renderer, two callers:
 *   - the CLI (`quox kuma board`) runs cli/lib/monitoring/kumaBoardRender.cjs, a BYTE-IDENTICAL copy
 *     of this file (the CLI ships as its own package and cannot require collector code). After any edit:
 *       cp services/collector/lib/uptimeKuma/kumaBoardRender.js cli/lib/monitoring/kumaBoardRender.cjs
 *     cli/test/commands/kumaBoard.test.js fails when the two drift.
 *   - VIGIL's kuma_board tool (lib/kumaTools.js), which returns the plain text for chat.
 *
 * Per monitor, worst state first: the name and state, a heartbeat bar (one block per beat, newest on
 * the right, like Kuma's own bar), a response-time sparkline aligned under the bar, and current/avg
 * ping with 24h/30d uptime. Colour is opt-in (opts.color); without it every state has its own glyph,
 * so the picture survives NO_COLOR, pipes and chat code blocks.
 *
 * Layout (owner 2026-12-17: "messy and colourless"): when the terminal is wide enough, one aligned
 * table, a column header once, then per monitor a row (state glyph, name, 24h, 30d, ping now, avg)
 * with its bar and sparkline under the name, a state line only when it is not up. Narrower than
 * that, the stacked layout (stats under the bar). Chat colours the plain text by its glyphs
 * (kumaBoardTokens.js), so the text itself stays plain there.
 *
 * Input monitor shape (the GET /api/v1/kuma/board body; a status-page monitor works too, without beats):
 *   { id, name, state ('up'|'down'|'pending'|'maintenance'|'paused'|'unknown') or status (0..3),
 *     ping, avgPing, uptime24h, uptime30d, message, beats: [{ status: 0..3, ping, time }] (oldest first) }
 */

'use strict';

const BEAT_STATE = { 0: 'down', 1: 'up', 2: 'pending', 3: 'maintenance' };
const RGB = {
  up: [48, 209, 88], down: [255, 69, 58], pending: [255, 214, 10], maintenance: [10, 132, 255],
  spark: [56, 189, 248], empty: [110, 118, 129],
};
// Plain (no colour) glyphs: each state distinguishable without colour.
const PLAIN_BEAT = { up: '█', down: 'x', pending: '~', maintenance: 'm' };
const EMPTY_BEAT = '·';
const STATE_GLYPH = { up: '✔', down: '✖', pending: '◐', maintenance: '◆', paused: '‖', unknown: '?' };
const SPARK = '▁▂▃▄▅▆▇█';
const ORDER = { down: 0, pending: 1, unknown: 2, maintenance: 3, paused: 4, up: 5 };
const DEFAULT_BEATS = 50;
const MIN_BAR = 10;
const INDENT = '  ';

const R = '\x1b[0m';
const BOLD = '\x1b[1m';
const fg = ([r, g, b]) => `\x1b[38;2;${r};${g};${b}m`;
const paint = (on, rgb, s) => (on && rgb ? `${fg(rgb)}${s}${R}` : s);

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const len = (s) => [...String(s)].length;
const trunc = (s, max) => (len(s) > max ? `${[...String(s)].slice(0, Math.max(0, max - 1)).join('')}…` : String(s));

function stateOf(m) {
  if (m && typeof m.state === 'string' && m.state) return m.state;
  if (m && Object.prototype.hasOwnProperty.call(BEAT_STATE, m.status)) return BEAT_STATE[m.status];
  return 'unknown';
}

const fmtMs = (v) => { const n = num(v); return n === null ? '-' : `${Math.round(n)}ms`; };
const fmtPct = (v) => { const n = num(v); return n === null ? '-' : `${n.toFixed(2)}%`; };

/** Bar width for a terminal of `columns`: never wider than the beats asked for, never under MIN_BAR. */
function barWidth(columns, beats = DEFAULT_BEATS) {
  const cols = num(columns) || 80;
  const want = Math.max(1, Math.floor(num(beats) || DEFAULT_BEATS));
  return Math.max(Math.min(MIN_BAR, want), Math.min(want, cols - len(INDENT) - 1));
}

/** The last `width` beats, left-padded with empty slots (Kuma shows empty slots on the left too). */
function lastSlots(beats, width) {
  const list = Array.isArray(beats) ? beats.filter((b) => b && Object.prototype.hasOwnProperty.call(BEAT_STATE, b.status)) : [];
  const tail = list.slice(-width);
  return [...Array(width - tail.length).fill(null), ...tail];
}

/** Heartbeat bar: one block per beat, newest on the right. */
function heartbeatBar(beats, width, opts = {}) {
  const cells = lastSlots(beats, width).map((b) => (b ? BEAT_STATE[b.status] : 'empty'));
  if (!opts.color) return cells.map((k) => (k === 'empty' ? EMPTY_BEAT : PLAIN_BEAT[k])).join('');
  // One colour escape per run of the same state, not per cell.
  let out = ''; let i = 0;
  while (i < cells.length) {
    let j = i;
    while (j < cells.length && cells[j] === cells[i]) j += 1;
    out += paint(true, RGB[cells[i]], (cells[i] === 'empty' ? EMPTY_BEAT : '█').repeat(j - i));
    i = j;
  }
  return out;
}

/** Response-time sparkline aligned under the bar: one cell per beat, a space where there is no ping. */
function sparkline(beats, width, opts = {}) {
  const slots = lastSlots(beats, width);
  const pings = slots.map((b) => (b ? num(b.ping) : null));
  const have = pings.filter((p) => p !== null);
  if (!have.length) return '';
  const lo = Math.min(...have); const hi = Math.max(...have);
  const cells = pings.map((p) => {
    if (p === null) return ' ';
    const i = hi === lo ? 3 : Math.round(((p - lo) / (hi - lo)) * (SPARK.length - 1));
    return SPARK[Math.max(0, Math.min(SPARK.length - 1, i))];
  }).join('');
  return paint(!!opts.color, RGB.spark, cells.replace(/\s+$/, ''));
}

function avgPingOf(m) {
  const given = num(m.avgPing);
  if (given !== null) return given;
  const ps = (Array.isArray(m.beats) ? m.beats : []).map((b) => num(b && b.ping)).filter((p) => p !== null);
  return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null;
}

/** Worst state first, then lowest 24h uptime, then name. Stable. */
function sortWorstFirst(monitors) {
  return (Array.isArray(monitors) ? monitors : []).map((m, i) => ({ m, i })).sort((a, b) => {
    const sa = ORDER[stateOf(a.m)] ?? 2; const sb = ORDER[stateOf(b.m)] ?? 2;
    if (sa !== sb) return sa - sb;
    const ua = num(a.m.uptime24h) ?? 101; const ub = num(b.m.uptime24h) ?? 101;
    if (ua !== ub) return ua - ub;
    return String(a.m.name || '').localeCompare(String(b.m.name || '')) || a.i - b.i;
  }).map((x) => x.m);
}

function summaryOf(monitors) {
  const c = { total: 0, up: 0, down: 0, pending: 0, maintenance: 0, paused: 0, unknown: 0 };
  for (const m of Array.isArray(monitors) ? monitors : []) { c.total += 1; const s = stateOf(m); c[Object.prototype.hasOwnProperty.call(c, s) ? s : 'unknown'] += 1; }
  return c;
}

/** The header pieces in QuoxGlyph grammar: `Ⓠ KUMA │ board <label> │ <result> <status glyph>`. */
function header(data) {
  const ms = (data && data.monitors) || [];
  const c = summaryOf(ms);
  const parts = [`${c.up}/${c.total} up`];
  for (const k of ['down', 'pending', 'maintenance', 'paused', 'unknown']) if (c[k]) parts.push(`${c[k]} ${k}`);
  const stale = !!(data && data.stale);
  const status = stale ? 'warn' : c.down ? 'fail' : c.pending || c.unknown ? 'warn' : 'ok';
  return { verb: `board ${(data && data.label) || 'vault'}`, result: parts.join(' · '), status };
}

const STATUS_GLYPH = { ok: '✔', fail: '✖', warn: '⚠' };
function plainHeader(data) {
  const h = header(data);
  return `Ⓠ KUMA │ ${h.verb} │ ${h.result} ${STATUS_GLYPH[h.status]}`;
}

function relAge(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

/** `source vault · Kuma 1.23.16 · read 12s ago (2026-...Z)`, or a STALE warning. */
function freshness(data, now) {
  const d = data || {};
  const bits = [`source ${d.source || 'vault'}`];
  if (d.kumaVersion) bits.push(`Kuma ${d.kumaVersion}`);
  const at = d.scannedAt ? Date.parse(d.scannedAt) : NaN;
  const read = Number.isFinite(at) ? `read ${relAge((num(now) ?? Date.now()) - at)} ago (${d.scannedAt})` : 'read at an unknown time';
  bits.push(d.stale ? `⚠ STALE, ${read}; this is not current state` : read);
  return bits.join(' · ');
}

// Table layout: four right-aligned stat columns after the name.
const STAT_COLS = ['24H', '30D', 'PING', 'AVG'];
const STAT_W = 7;
const STAT_GAP = '  ';
const STATS_W = STAT_COLS.length * STAT_W + (STAT_COLS.length - 1) * len(STAT_GAP);
const MIN_NAME = 8;
const MAX_NAME = 32;
const padEnd = (s, n) => `${s}${' '.repeat(Math.max(0, n - len(s)))}`;
const padStart = (s, n) => `${' '.repeat(Math.max(0, n - len(s)))}${s}`;
const nameOf = (m) => String(m.name || `monitor ${m.id}`);
/** Uptime colour: green at 99% or better, amber from 95%, red below. */
function pctRgb(v) {
  const n = num(v);
  if (n === null) return null;
  return n >= 99 ? RGB.up : n >= 95 ? RGB.pending : RGB.down;
}

/** The name column width for the table layout, or null when the terminal is too narrow for it. */
function tableNameWidth(monitors, columns) {
  const room = columns - len(INDENT) - len(STAT_GAP) - STATS_W;
  if (room < MIN_NAME) return null;
  const longest = Math.max(MIN_NAME, ...monitors.map((m) => len(nameOf(m))));
  return Math.min(longest, room, MAX_NAME);
}

function tableHeader(nameW, opts) {
  const row = `${INDENT}${padEnd('MONITOR', nameW)}${STAT_GAP}${STAT_COLS.map((c) => padStart(c, STAT_W)).join(STAT_GAP)}`;
  return paint(!!opts.color, RGB.empty, row);
}

function tableBlock(m, width, nameW, opts) {
  const color = !!opts.color;
  const st = stateOf(m);
  const glyph = paint(color, RGB[st], STATE_GLYPH[st] || '?');
  const name = padEnd(trunc(nameOf(m), nameW), nameW);
  const cells = [
    paint(color, pctRgb(m.uptime24h), padStart(fmtPct(m.uptime24h), STAT_W)),
    paint(color, pctRgb(m.uptime30d), padStart(fmtPct(m.uptime30d), STAT_W)),
    padStart(fmtMs(m.ping), STAT_W),
    padStart(fmtMs(avgPingOf(m)), STAT_W),
  ];
  const lines = [`${glyph} ${color ? BOLD + name + R : name}${STAT_GAP}${cells.join(STAT_GAP)}`];
  if (st !== 'up') {
    const msg = m.message ? String(m.message).replace(/\s+/g, ' ').trim() : '';
    const word = st.toUpperCase();
    const rest = msg ? ` · ${trunc(msg, Math.max(8, opts.columns - len(INDENT) - word.length - 3))}` : '';
    lines.push(`${INDENT}${paint(color, RGB[st], word)}${rest}`);
  }
  const hasBeats = Array.isArray(m.beats) && m.beats.length > 0;
  if (hasBeats) {
    lines.push(INDENT + heartbeatBar(m.beats, width, opts));
    const sp = sparkline(m.beats, width, opts);
    if (sp) lines.push(INDENT + sp);
  } else {
    lines.push(`${INDENT}(no heartbeats ${opts.beatsAvailable === false ? 'from this source' : 'yet'})`);
  }
  return lines;
}

function monitorBlock(m, width, opts) {
  const color = !!opts.color;
  const st = stateOf(m);
  const glyph = paint(color, RGB[st], STATE_GLYPH[st] || '?');
  const stateWord = paint(color, RGB[st], st.toUpperCase());
  const name = trunc(m.name || `monitor ${m.id}`, Math.max(8, opts.columns - 16));
  const lines = [`${glyph} ${color ? BOLD + name + R : name}  ${stateWord}`];
  if (st !== 'up' && m.message) {
    const msg = String(m.message).replace(/\s+/g, ' ').trim();
    const room = opts.columns - (2 + len(name) + 2 + st.length) - 2; // measured on the plain text
    if (room >= 12) lines[0] += `  ${trunc(msg, room)}`;
    else lines.push(INDENT + trunc(msg, Math.max(8, opts.columns - len(INDENT))));
  }
  const hasBeats = Array.isArray(m.beats) && m.beats.length > 0;
  if (hasBeats) {
    lines.push(INDENT + heartbeatBar(m.beats, width, opts));
    const sp = sparkline(m.beats, width, opts);
    if (sp) lines.push(INDENT + sp);
  } else {
    lines.push(`${INDENT}(no heartbeats ${opts.beatsAvailable === false ? 'from this source' : 'yet'})`);
  }
  const ping = `ping now ${fmtMs(m.ping)} · avg ${fmtMs(avgPingOf(m))}`;
  const up = `uptime 24h ${fmtPct(m.uptime24h)} · 30d ${fmtPct(m.uptime30d)}`;
  if (len(INDENT) + len(ping) + 3 + len(up) <= opts.columns) lines.push(`${INDENT}${ping}   ${up}`);
  else lines.push(INDENT + ping, INDENT + up);
  return lines;
}

/**
 * Render the board.
 * @param {object} data  { label, source, kumaVersion, scannedAt, stale, beatsAvailable, monitors: [...] }
 * @param {{color?:boolean, columns?:number, beats?:number, now?:number, header?:boolean}} [opts]
 *   header:false leaves out the glyph line (the CLI prints its own, brand-coloured, via quoxglyph)
 * @returns {string}
 */
function renderBoard(data, opts = {}) {
  const d = data || {};
  const columns = num(opts.columns) || 80;
  const width = barWidth(columns, opts.beats);
  const o = { color: !!opts.color, columns, beatsAvailable: d.beatsAvailable };
  const out = [];
  if (opts.header !== false) out.push(plainHeader(d));
  out.push(freshness(d, opts.now));
  const ms = sortWorstFirst(d.monitors);
  if (!ms.length) { out.push('', 'No monitors.'); return out.join('\n'); }
  const nameW = tableNameWidth(ms, columns);
  if (nameW === null) for (const m of ms) out.push('', ...monitorBlock(m, width, o));
  else {
    out.push('', tableHeader(nameW, o));
    ms.forEach((m, i) => { if (i) out.push(''); out.push(...tableBlock(m, width, nameW, o)); });
  }
  const keys = ['up', 'down', 'pending', 'maintenance'].map((s) => `${o.color ? paint(true, RGB[s], '█') : PLAIN_BEAT[s]} ${s}`);
  keys.push(`${paint(o.color, RGB.empty, EMPTY_BEAT)} no beat`);
  const lead = `beats oldest→newest, last ${width}:`;
  const plainLegend = `${lead} ${['up', 'down', 'pending', 'maintenance'].map((s) => `${PLAIN_BEAT[s]} ${s}`).join('  ')}  ${EMPTY_BEAT} no beat`;
  out.push('');
  if (len(plainLegend) <= columns) out.push(`${lead} ${keys.join('  ')}`);
  else if (len(INDENT) + len(plainLegend) - len(lead) - 1 <= columns) out.push(lead, `${INDENT}${keys.join('  ')}`);
  else out.push(lead, `${INDENT}${keys.slice(0, 3).join('  ')}`, `${INDENT}${keys.slice(3).join('  ')}`);
  return out.join('\n');
}

module.exports = {
  renderBoard, heartbeatBar, sparkline, barWidth, sortWorstFirst, summaryOf, header, plainHeader, freshness, stateOf,
  PLAIN_BEAT, STATE_GLYPH, SPARK, DEFAULT_BEATS,
};
