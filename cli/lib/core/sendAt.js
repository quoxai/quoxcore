/**
 * QUOXIDENTITY AS-21: the time a scheduled slot message is sent (`quox slot say <slot> --at <time>`, `/slot say ... --at`).
 * Forms: an ISO time (with a zone it is that instant; without one it is local), HH:MM (today, local, or tomorrow when
 * that time has already passed), +30m / +2h / +1d. Past times and more than 30 days ahead are refused here and again
 * by the collector. -> { ok: true, iso } | { ok: false, error }.
 */
export const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
const REL_RE = /^\+(\d{1,4})\s*(m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i;
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const UNIT_MS = { m: 60000, h: 3600000, d: 86400000 };

export const AT_FORMS = 'an ISO time (2026-11-20T09:00Z), HH:MM (today, or tomorrow if it has passed), +30m, +2h or +1d';

export function parseSendAt(input, now = new Date()) {
  const s = String(input == null ? '' : input).trim();
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  let at = null;
  let m;
  if ((m = REL_RE.exec(s))) {
    const n = Number(m[1]);
    at = nowMs + n * UNIT_MS[m[2][0].toLowerCase()];
  } else if ((m = HHMM_RE.exec(s))) {
    const d = new Date(nowMs);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
    at = d.getTime();
  } else if ((m = ISO_RE.exec(s))) {
    const [, y, mo, da, hh, mi, ss] = m;
    if (Number(mo) < 1 || Number(mo) > 12 || Number(da) < 1 || Number(da) > 31 || Number(hh) > 23 || Number(mi) > 59 || Number(ss || 0) > 59) return { ok: false, error: `--at ${s} is not a valid time` };
    at = m[7] ? Date.parse(s.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')) : new Date(Number(y), Number(mo) - 1, Number(da), Number(hh), Number(mi), Number(ss || 0), 0).getTime();
  } else {
    return { ok: false, error: `--at takes ${AT_FORMS}` };
  }
  if (!Number.isFinite(at)) return { ok: false, error: `--at ${s} is not a valid time` };
  if (at <= nowMs) return { ok: false, error: `--at ${s} is in the past` };
  if (at - nowMs > MAX_AHEAD_MS) return { ok: false, error: `--at ${s} is more than 30 days ahead` };
  return { ok: true, iso: new Date(at).toISOString() };
}

/** '2026-11-20T08:00:00.000Z' -> '2026-11-20 08:00 UTC'. */
export function formatSendAt(iso) {
  const s = String(iso || '');
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) ? `${s.slice(0, 10)} ${s.slice(11, 16)} UTC` : s;
}
