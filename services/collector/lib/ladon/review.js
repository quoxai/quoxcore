'use strict';

/**
 * AQ-9H LADON Phase 7 slice 1 (Rhythm): the daily close and the weekly review, composed ONLY from receipts.
 *
 * Pure. composeReview takes receipt counts (lib/ladon/receiptCounts.js results) and the person's open approval
 * cards and returns numbers, at most three decision memos, and a short plain text. Rules:
 *   - every number is the sum of its receipts; each receipt is {intent, from, to, count}, so a reader can
 *     recount it. A receipt count that is missing is refused, never defaulted to zero;
 *   - the text is built only from those numbers and the memo titles, at most WORDS_MAX words, and passes
 *     lintBrief (lib/lucid/intelligence/briefQuality.js); zero lines are left out of the text;
 *   - a memo field comes from the card's own data or is absent: options are the card's labels, the
 *     recommendation is the card's recommend, reversible is said only when the card states it (else
 *     'not stated'), the deadline is the card's expiry. Nothing is invented.
 *
 * Periods: close = one local date in the person's zone (Europe/London when none is known); week = one ISO
 * week, local Monday 00:00 to the next Monday 00:00.
 */

const { lintBrief, WORDS_MAX } = require('../lucid/intelligence/briefQuality.js');

const DEFAULT_TZ = 'Europe/London';
const MEMOS_MAX = 3;
const DAY_MS = 24 * 3600 * 1000;

/** The numbers, in order. Each is the sum of its intents' receipt counts. */
const NUMBERS = [
  { key: 'done', label: 'promises done', intents: ['quox.commitments.done'], one: 'promise done', many: 'promises done' },
  { key: 'confirmed', label: 'promises confirmed', intents: ['quox.commitments.confirmed'], one: 'promise confirmed', many: 'promises confirmed' },
  { key: 'slipped', label: 'promises slipped (at risk or escalated)', intents: ['quox.commitments.at_risk', 'quox.commitments.escalated'], one: 'promise slipped (at risk or escalated)', many: 'promises slipped (at risk or escalated)' },
  { key: 'dropped', label: 'promises dropped', intents: ['quox.commitments.dropped'], one: 'promise dropped', many: 'promises dropped' },
  { key: 'proposed', label: 'promises proposed for you to confirm', intents: ['quox.commitments.proposed'], one: 'promise proposed for you to confirm', many: 'promises proposed for you to confirm' },
  { key: 'handoffs_closed', label: 'hand-offs that came back', intents: ['quox.ladon.delegation.closed'], one: 'hand-off came back', many: 'hand-offs came back' },
  { key: 'handoffs_late', label: 'hand-offs late or abandoned', intents: ['quox.ladon.delegation.late', 'quox.ladon.delegation.abandoned'], one: 'hand-off late or abandoned', many: 'hand-offs late or abandoned' },
];

class ReviewError extends Error {
  constructor(message, code, status = 400) { super(message); this.code = code; this.status = status; }
}

// ── time zones and periods ───────────────────────────────────────────────────
function validTz(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

/** Offset of tz at instant ms, in ms (local wall clock minus UTC). */
function tzOffsetMs(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The UTC instant of local midnight on y-m-d in tz. */
function localMidnightUtc(y, m, d, tz) {
  const guess = Date.UTC(y, m - 1, d);
  const off = tzOffsetMs(guess, tz);
  let t = guess - off;
  const off2 = tzOffsetMs(t, tz);
  if (off2 !== off) t = guess - off2;
  return t;
}

/** {y, m, d} of the local date at instant ms in tz. */
function localDateOf(ms, tz) {
  const s = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

const pad = (v) => String(v).padStart(2, '0');
const ymd = ({ y, m, d }) => `${y}-${pad(m)}-${pad(d)}`;
const iso = (ms) => new Date(ms).toISOString();
function addDays({ y, m, d }, k) {
  const t = new Date(Date.UTC(y, m - 1, d) + k * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
function sayDate({ y, m, d }) {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(Date.UTC(y, m - 1, d));
}

/** ISO week {year, week} of a calendar date. */
function isoWeekOf({ y, m, d }) {
  const t = Date.UTC(y, m - 1, d);
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  const thu = new Date(t + (3 - dow) * DAY_MS);
  const year = thu.getUTCFullYear();
  return { year, week: 1 + Math.floor((thu.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) };
}

/** Monday of ISO week w of year Y. */
function mondayOf(year, week) {
  const jan4 = Date.UTC(year, 0, 4);
  const dow = (new Date(jan4).getUTCDay() + 6) % 7;
  const t = new Date(jan4 - dow * DAY_MS + (week - 1) * 7 * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

function zoneOf(tz) { return validTz(tz) ? tz : DEFAULT_TZ; }

/** close: one local date. date is YYYY-MM-DD or absent (today, in the person's zone). */
function closePeriod({ now = Date.now(), tz, date } = {}) {
  const zone = zoneOf(tz);
  const today = localDateOf(now, zone);
  let day = today;
  if (date !== undefined && date !== null && date !== '') {
    const mm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date));
    const t = mm ? new Date(Date.UTC(Number(mm[1]), Number(mm[2]) - 1, Number(mm[3]))) : null;
    if (!mm || !t || t.getUTCFullYear() !== Number(mm[1]) || t.getUTCMonth() + 1 !== Number(mm[2]) || t.getUTCDate() !== Number(mm[3])) {
      throw new ReviewError('date must be a real calendar date written YYYY-MM-DD', 'invalid_date');
    }
    day = { y: Number(mm[1]), m: Number(mm[2]), d: Number(mm[3]) };
  }
  const next = addDays(day, 1);
  return {
    label: ymd(day), tz: zone,
    from: iso(localMidnightUtc(day.y, day.m, day.d, zone)), to: iso(localMidnightUtc(next.y, next.m, next.d, zone)),
    said: ymd(day) === ymd(today) ? 'Today' : `On ${sayDate(day)}`,
  };
}

/** week: one ISO week YYYY-Www, or absent (the current week in the person's zone). */
function weekPeriod({ now = Date.now(), tz, week } = {}) {
  const zone = zoneOf(tz);
  const current = isoWeekOf(localDateOf(now, zone));
  let w = current;
  if (week !== undefined && week !== null && week !== '') {
    const mm = /^(\d{4})-W(\d{2})$/.exec(String(week));
    const ok = mm && Number(mm[2]) >= 1 && (() => { const c = isoWeekOf(mondayOf(Number(mm[1]), Number(mm[2]))); return c.year === Number(mm[1]) && c.week === Number(mm[2]); })();
    if (!ok) throw new ReviewError('week must be an ISO week written YYYY-Www, like 2026-W47', 'invalid_week');
    w = { year: Number(mm[1]), week: Number(mm[2]) };
  }
  const mon = mondayOf(w.year, w.week);
  const next = addDays(mon, 7);
  const isCurrent = w.year === current.year && w.week === current.week;
  return {
    label: `${w.year}-W${pad(w.week)}`, tz: zone,
    from: iso(localMidnightUtc(mon.y, mon.m, mon.d, zone)), to: iso(localMidnightUtc(next.y, next.m, next.d, zone)),
    said: isCurrent ? 'This week' : `In the week of ${sayDate(mon)}`,
  };
}

/** The receipt queries a review needs: one per intent, all over the period. */
function receiptPlan(period) {
  const seen = new Set();
  const out = [];
  for (const n of NUMBERS) for (const intent of n.intents) {
    if (seen.has(intent)) continue;
    seen.add(intent);
    out.push({ intent, from: period.from, to: period.to });
  }
  return out;
}

// ── memos ────────────────────────────────────────────────────────────────────
function expiryOf(it) {
  const t = Date.parse((it && (it.due_at || (it.payload && it.payload.expires_at))) || '');
  return Number.isFinite(t) ? t : null;
}

function memoOf(a, whatWords) {
  const it = a.item || {};
  const p = it.payload && typeof it.payload === 'object' ? it.payload : {};
  const opts = Array.isArray(p.options) ? p.options.filter((o) => o && typeof o === 'object') : [];
  const labels = opts.map((o) => (typeof o.label === 'string' && o.label ? o.label : (typeof o.key === 'string' ? o.key : null))).filter(Boolean);
  let recommendation = null;
  if (typeof p.recommend === 'string' && p.recommend) {
    const hit = opts.find((o) => o.key === p.recommend);
    recommendation = hit && typeof hit.label === 'string' && hit.label ? hit.label : p.recommend;
  }
  let title = '';
  try { title = String(whatWords(a, it) || ''); } catch { title = ''; }
  const exp = expiryOf(it);
  return {
    id: a.id || it.id || null,
    approval_id: a.approvalId || null,
    title: title || a.title || it.title || '',
    options: labels,
    recommendation,
    why: typeof p.why === 'string' && p.why ? p.why : null,
    reversible: p.reversible === true ? 'reversible' : (p.reversible === false ? 'not reversible' : 'not stated'),
    deadline: exp != null ? iso(exp) : null,
    _exp: exp == null ? Infinity : exp,
  };
}

// ── compose ──────────────────────────────────────────────────────────────────
const wordsIn = (t) => lintBrief(t, { surface: 'cli' }).words;

function sentenceFor(def, value, capped) {
  const amount = capped ? `At least ${value}` : String(value);
  return `${amount} ${value === 1 && !capped ? def.one : def.many}.`;
}

/**
 * @param {{kind: 'close'|'week', orgId: string, period: {from, to, label, tz, said?}, counts: Array<{intent, from, to, count, capped}>,
 *          approvals: Array|null, approvalsMissing?: object|null, now?: number, whatWords?: Function}} args
 */
function composeReview({ kind, orgId, period, counts, approvals, approvalsMissing = null, now = Date.now(), whatWords, tracked = null } = {}) {
  if (kind !== 'close' && kind !== 'week') throw new ReviewError('kind must be close or week', 'invalid_kind');
  if (!period || !period.from || !period.to) throw new ReviewError('a period is required', 'invalid_period');
  const byIntent = new Map();
  for (const c of counts || []) {
    if (c && c.from === period.from && c.to === period.to && Number.isInteger(c.count)) byIntent.set(c.intent, c);
  }
  const numbers = NUMBERS.map((def) => {
    const receipts = def.intents.map((intent) => {
      const c = byIntent.get(intent);
      if (!c) throw new ReviewError(`no receipt count for ${intent} over the period`, 'receipt_missing', 500);
      const unreadable = Number(c.unreadable) || 0;
      const unattributed = Number(c.unattributed) || 0;
      // capped = the true number may be higher: the scan hit its cap, or receipts in range could not be read or name
      // no person (hand-offs before Phase 7, VULCAN review). The number then reads "at least".
      return { intent, from: c.from, to: c.to, count: c.count, capped: !!c.capped || unreadable > 0 || unattributed > 0, unreadable, unattributed };
    });
    return { key: def.key, label: def.label, value: receipts.reduce((s, r) => s + r.count, 0), capped: receipts.some((r) => r.capped), receipts };
  });

  const words = typeof whatWords === 'function' ? whatWords : (a, it) => a.title || it.title || '';
  const memos = (Array.isArray(approvals) ? approvals : [])
    .filter((a) => a && typeof a === 'object')
    .filter((a) => !orgId || String((a.item && a.item.org_id) || orgId) === String(orgId))
    .map((a) => memoOf(a, words))
    .filter((m) => !(m._exp !== Infinity && m._exp <= now))
    .sort((x, y) => x._exp - y._exp)
    .slice(0, MEMOS_MAX)
    .map(({ _exp, ...m }) => m);

  const said = period.said || (kind === 'close' ? 'Today' : 'This week');
  const lines = numbers.filter((n) => n.value > 0).map((n) => sentenceFor(NUMBERS.find((d) => d.key === n.key), n.value, n.capped));
  const unattributed = numbers.reduce((s, n) => s + n.receipts.reduce((t, r) => t + (r.unattributed || 0), 0), 0);
  const older = unattributed > 0 ? ` ${unattributed} older receipt${unattributed === 1 ? '' : 's'} do not name a person and are not counted.` : '';
  // Owner 2026-11-28: with no promise or hand-off at all, "nothing moved" implied there were some. Only a KNOWN none
  // (tracked from the stores) says so; unknown keeps the old words, never a false "you have none".
  const none = !!tracked && tracked.promises === false && tracked.handoffs === false;
  const idle = none ? `${said}: you have no open promises or hand-offs for Ladon to track.` : `${said}: nothing moved on your promises or hand-offs.`;
  const head = (lines.length ? `${said}: ${lines.join(' ')}` : idle) + older;
  let tail = '';
  if (approvalsMissing) tail = 'I could not read your decisions right now.';
  else if (memos.length) {
    const titled = `Decide next: ${memos.map((m) => m.title.replace(/[.;\s]+$/, '')).join('; ')}.`;
    const candidate = `${head} ${titled}`;
    const lint = lintBrief(candidate, { surface: 'cli' });
    tail = memos.every((m) => m.title) && lint.ok && lint.words <= WORDS_MAX ? titled : 'Your next decisions are in the memos.';
  }
  const text = tail ? `${head} ${tail}` : head;
  return {
    kind,
    period: { label: period.label, from: period.from, to: period.to, tz: period.tz },
    numbers, memos, text, words: wordsIn(text),
    ...(approvalsMissing ? { missing: [approvalsMissing] } : {}),
  };
}

module.exports = {
  composeReview, closePeriod, weekPeriod, receiptPlan, NUMBERS, MEMOS_MAX, DEFAULT_TZ, ReviewError,
  localMidnightUtc, isoWeekOf,
};
