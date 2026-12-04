'use strict';

/**
 * ContactsQ scheduled-send time helpers. Pure: no I/O, the clock is always an argument.
 *
 * send_at is ISO 8601. An offset or Z is authoritative. A bare local time ("2026-10-25T10:00")
 * is read in the named IANA zone (default Europe/London, the owner's zone), so "10am" on the
 * day the UK clocks go back is GMT, not BST.
 */

const policy = require('./policy.js');

const DEFAULT_TZ = 'Europe/London';
const MAX_HORIZON_MS = 90 * 86400000;
const OFFSET_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const NAIVE_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

function partsIn(ms, tz) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { y: Number(o.year), mo: Number(o.month), d: Number(o.day), h: Number(o.hour), mi: Number(o.minute), s: Number(o.second) };
}

function tzOffsetMs(ms, tz) {
  const p = partsIn(ms, tz);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** Wall-clock fields in an IANA zone -> UTC ms. */
function zonedToUtc(y, mo, d, h, mi, s, tz) {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  let guess = wall;
  for (let i = 0; i < 3; i += 1) {
    const next = wall - tzOffsetMs(guess, tz);
    if (next === guess) break;
    guess = next;
  }
  return guess;
}

/** -> { ok:true, ms, iso } | { ok:false, error, message } */
function parseSendAt(raw, { tz, nowMs = Date.now() } = {}) {
  const zone = tz || DEFAULT_TZ;
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'invalid_send_at', message: 'send_at must be an ISO 8601 date-time such as 2026-10-25T10:00:00+00:00' };
  if (!policy.isValidTz(zone)) return { ok: false, error: 'invalid_timezone', message: `unknown timezone ${zone}` };
  const s = raw.trim();
  let ms;
  if (OFFSET_RE.test(s)) {
    ms = Date.parse(s);
  } else {
    const m = NAIVE_RE.exec(s);
    if (m) ms = zonedToUtc(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0), zone);
  }
  if (!Number.isFinite(ms)) return { ok: false, error: 'invalid_send_at', message: 'send_at must be an ISO 8601 date-time such as 2026-10-25T10:00:00+00:00' };
  if (ms <= nowMs) return { ok: false, error: 'send_at_in_past', message: 'send_at is not in the future; omit it to send now' };
  if (ms - nowMs > MAX_HORIZON_MS) return { ok: false, error: 'send_at_too_far', message: 'send_at is more than 90 days away' };
  return { ok: true, ms, iso: new Date(ms).toISOString() };
}

function zoneAbbr(ms, tz) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(ms)).find((x) => x.type === 'timeZoneName');
  return p ? p.value : tz;
}

/** "10:00 GMT" when it is the same local day as now, else "Mon 26 Oct 10:00 GMT". */
function formatLocal(ms, tz, nowMs = Date.now()) {
  const zone = tz || DEFAULT_TZ;
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  const a = partsIn(ms, zone);
  const b = partsIn(nowMs, zone);
  const sameDay = a.y === b.y && a.mo === b.mo && a.d === b.d;
  const day = sameDay ? '' : `${new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(ms))} `;
  return `${day}${hm} ${zoneAbbr(ms, zone)}`;
}

function formatIn(deltaMs) {
  const mins = Math.round(deltaMs / 60000);
  if (mins < 1) return 'in under a minute';
  if (mins < 60) return `in ${mins}m`;
  if (mins < 48 * 60) return `in ${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}m`;
  return `in ${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
}

/** "will send at 10:00 GMT (in 2h13m)" */
function describeSendAt(ms, tz, nowMs = Date.now()) {
  return `will send at ${formatLocal(ms, tz, nowMs)} (${formatIn(ms - nowMs)})`;
}

/** First minute at/after nowMs that is outside the quiet window; null when not currently quiet or no end within 24h. */
function nextQuietEnd(window, nowMs, tz) {
  if (!policy.inQuietHours(window, nowMs, tz)) return null;
  const start = Math.floor(nowMs / 60000) * 60000;
  for (let i = 1; i <= 1440; i += 1) {
    const t = start + i * 60000;
    if (!policy.inQuietHours(window, t, tz)) return t;
  }
  return null;
}

module.exports = { DEFAULT_TZ, MAX_HORIZON_MS, zonedToUtc, parseSendAt, formatLocal, formatIn, describeSendAt, nextQuietEnd, tzOffsetMs };
