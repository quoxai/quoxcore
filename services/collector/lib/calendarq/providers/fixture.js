'use strict';

/**
 * AQ-9H LADON-P1B: the Calendar-Q FIXTURE provider, for scratch-org proof runs only.
 *
 * Mirrors providers/google.js: resolveCredential / getAccessToken / listEventsWindow / listCalendars /
 * insertEvent / getEvent, same argument objects, same CalendarProviderError codes, and it serves raw
 * events in the Google Calendar v3 resource shape so google.js normalizeEvent (re-exported here) is the
 * one normalizer for both. No network call anywhere in this module.
 *
 * Loading: only through providers/index.js providerForConnection, which runs lib/fixtureProviderGate.js
 * (instance setting FIXTURE_PROVIDERS on AND a scratch-marked org) for every sync, execute and reconcile pass.
 *
 * Seeds: lib/fixtureSeeds/<seed>.json `calendar.events`. Times are seeded as local wall-clock times on a
 * day relative to "today" in the seed's timezone (`dayOffset`), so the meetings land inside every sync
 * window; event ids are fixed in the seed, so they are stable across reloads. Edge cases carried by
 * scratch-office-day: a DST-crossing event (anchored to the NEXT clock change in the seed timezone, so its
 * real duration differs from its wall-clock span), an all-day event, and a cancelled event.
 */

const { CalendarProviderError, normalizeEvent } = require('./google');
const { loadSeed, DEFAULT_RUN } = require('../../fixtureSeeds');

const TOKEN_PREFIX = 'fixture-token';
const _inserted = new Map(); // `${seed}|${run}` -> Map(eventId -> raw event)

function pad2(n) { return String(n).padStart(2, '0'); }

function parseFixtureRef(credentialRef) {
  if (typeof credentialRef !== 'string' || !credentialRef.startsWith('fixture:')) return null;
  const parts = credentialRef.split(':');
  if (parts.length < 2 || parts.length > 3 || !parts[1]) return null;
  return { seed: parts[1], run: parts[2] || DEFAULT_RUN };
}

function tzOffsetMsAt(utcMs, tz) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const map = {};
  for (const p of dtf.formatToParts(new Date(utcMs))) map[p.type] = p.value;
  let hour = Number(map.hour);
  if (hour === 24) hour = 0;
  return Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day), hour, Number(map.minute), Number(map.second)) - utcMs;
}

/** UTC ms at which the wall clock in tz reads dateOnly HH:MM (fixed point, DST-safe). */
function wallClockToUtcMs(dateOnly, hhmm, tz) {
  const [y, m, d] = dateOnly.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const want = Date.UTC(y, m - 1, d, hh, mm, 0);
  let utc = want;
  for (let i = 0; i < 4; i++) utc = want - tzOffsetMsAt(utc, tz);
  return utc;
}

function todayInTz(nowMs, tz) {
  const map = {};
  for (const p of new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: tz }).formatToParts(new Date(nowMs))) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day}`;
}

function addDays(dateOnly, days) {
  const [y, m, d] = dateOnly.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** The local date (in tz) of the next UTC-offset change after nowMs, or null within ~400 days. */
function nextDstTransitionDate(nowMs, tz) {
  const DAY = 86400000;
  let prev = tzOffsetMsAt(nowMs, tz);
  for (let i = 1; i <= 400; i++) {
    const t = nowMs + i * DAY;
    const off = tzOffsetMsAt(t, tz);
    if (off !== prev) {
      // The change happened in (t - DAY, t]; its local date is the date of t minus a day or t itself.
      let lo = t - DAY; let hi = t;
      while (hi - lo > 60000) { const mid = Math.floor((lo + hi) / 2); if (tzOffsetMsAt(mid, tz) === prev) lo = mid; else hi = mid; }
      return todayInTz(hi, tz);
    }
    prev = off;
  }
  return null;
}

/** Materialise one seed event into a Google v3 event resource, or null when it cannot be placed. */
function materialise(ev, { nowMs, tz }) {
  let date;
  if (ev.anchor === 'nextDstTransition') {
    date = nextDstTransitionDate(nowMs, tz);
    if (!date) return null;
  } else {
    date = addDays(todayInTz(nowMs, tz), Number(ev.dayOffset) || 0);
  }
  const raw = {
    kind: 'calendar#event',
    id: ev.id,
    etag: `"fixture-${ev.id}-v1"`,
    status: ev.status || 'confirmed',
    summary: ev.summary || '',
    updated: '2026-11-01T00:00:00.000Z',
  };
  if (ev.description != null) raw.description = ev.description;
  if (ev.location != null) raw.location = ev.location;
  if (ev.transparency) raw.transparency = ev.transparency;
  if (Array.isArray(ev.attendees)) raw.attendees = ev.attendees.map((a) => ({ ...a }));
  if (ev.allDay) {
    raw.start = { date };
    raw.end = { date: addDays(date, Number(ev.days) || 1) };
  } else {
    raw.start = { dateTime: new Date(wallClockToUtcMs(date, ev.start, tz)).toISOString(), timeZone: tz };
    raw.end = { dateTime: new Date(wallClockToUtcMs(date, ev.end, tz)).toISOString(), timeZone: tz };
  }
  return raw;
}

function eventBoundsMs(raw) {
  if (raw.start.date) return [Date.parse(`${raw.start.date}T00:00:00.000Z`), Date.parse(`${raw.end.date}T00:00:00.000Z`)];
  return [Date.parse(raw.start.dateTime), Date.parse(raw.end.dateTime)];
}

function seedFromToken(accessToken) {
  if (typeof accessToken !== 'string' || !accessToken.startsWith(`${TOKEN_PREFIX}:`)) throw new CalendarProviderError('token_refresh_failed');
  const [, seed, run] = accessToken.split(':');
  return { seed, run };
}

// --- google.js interface -----------------------------------------------------

/** google.js resolveGoogleCredential equivalent. Gate is the caller's (providers/index.js). */
async function resolveCredential(orgId, credentialRef) {
  if (!orgId || !credentialRef) throw new CalendarProviderError('credential_resolve_failed');
  const ref = parseFixtureRef(credentialRef);
  if (!ref) throw new CalendarProviderError('credential_resolve_failed');
  try {
    loadSeed(ref.seed, { run: ref.run });
  } catch (e) {
    throw new CalendarProviderError(e.code || 'credential_resolve_failed');
  }
  return { credentialId: credentialRef, provider: 'fixture', seed: ref.seed, run: ref.run };
}

async function getAccessToken(cred) {
  if (!cred || cred.provider !== 'fixture') throw new CalendarProviderError('token_refresh_failed');
  return `${TOKEN_PREFIX}:${cred.seed}:${cred.run}`;
}

async function listEventsWindow({ accessToken, calendarId, timeMinIso, timeMaxIso, nowMs = Date.now() }) {
  const { seed: seedName, run } = seedFromToken(accessToken);
  const seed = loadSeed(seedName, { run });
  const cal = seed.calendar || {};
  if (calendarId && cal.calendarId && calendarId !== cal.calendarId) throw new CalendarProviderError('pagination_incomplete');
  const tz = seed.timezone || 'UTC';
  const minMs = Date.parse(timeMinIso);
  const maxMs = Date.parse(timeMaxIso);
  const items = [];
  const all = (cal.events || []).map((ev) => materialise(ev, { nowMs, tz })).filter(Boolean);
  const extra = _inserted.get(`${seedName}|${run}`);
  if (extra) all.push(...extra.values());
  for (const raw of all) {
    const [s, e] = eventBoundsMs(raw);
    // Google's window semantics: an event is returned when it overlaps [timeMin, timeMax).
    if (Number.isFinite(minMs) && e <= minMs) continue;
    if (Number.isFinite(maxMs) && s >= maxMs) continue;
    items.push(raw);
  }
  items.sort((a, b) => eventBoundsMs(a)[0] - eventBoundsMs(b)[0]);
  return items;
}

async function listCalendars({ accessToken }) {
  const { seed: seedName, run } = seedFromToken(accessToken);
  const seed = loadSeed(seedName, { run });
  const cal = seed.calendar || {};
  return [{ kind: 'calendar#calendarListEntry', id: cal.calendarId || 'primary', summary: cal.summary || seedName, timeZone: seed.timezone || 'UTC', primary: true, accessRole: 'owner' }];
}

async function insertEvent({ accessToken, calendarId, eventId, eventBody }) {
  const { seed, run } = seedFromToken(accessToken);
  if (!eventId) throw new CalendarProviderError('provider_http_error', { status: 400, body: { error: 'id required' } });
  const key = `${seed}|${run}`;
  if (!_inserted.has(key)) _inserted.set(key, new Map());
  const bucket = _inserted.get(key);
  if (bucket.has(eventId)) throw new CalendarProviderError('provider_http_error', { status: 409, body: { error: 'duplicate' } });
  const raw = { kind: 'calendar#event', ...eventBody, id: eventId, etag: `"fixture-${eventId}-v1"`, status: (eventBody && eventBody.status) || 'confirmed', organizer: { self: true }, calendarId };
  bucket.set(eventId, raw);
  return { ...raw };
}

async function getEvent({ accessToken, eventId, nowMs = Date.now() }) {
  const { seed: seedName, run } = seedFromToken(accessToken);
  const bucket = _inserted.get(`${seedName}|${run}`);
  if (bucket && bucket.has(eventId)) return { ...bucket.get(eventId) };
  const seed = loadSeed(seedName, { run });
  const ev = ((seed.calendar && seed.calendar.events) || []).find((x) => x.id === eventId);
  const raw = ev ? materialise(ev, { nowMs, tz: seed.timezone || 'UTC' }) : null;
  if (!raw) throw new CalendarProviderError('not_found');
  return raw;
}

function _resetFixtureCalendars() { _inserted.clear(); }

module.exports = {
  name: 'fixture',
  CalendarProviderError,
  resolveCredential,
  getAccessToken,
  listEventsWindow,
  listCalendars,
  insertEvent,
  getEvent,
  normalizeEvent,
  parseFixtureRef,
  nextDstTransitionDate,
  wallClockToUtcMs,
  _resetFixtureCalendars,
};
