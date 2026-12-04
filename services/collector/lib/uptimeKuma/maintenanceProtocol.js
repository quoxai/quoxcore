/**
 * Uptime Kuma 1.23 maintenance-window and status-page-incident protocol (NQ-KUMA P8).
 *
 * Event names and ack shapes were checked against the uptime-kuma 1.23.16 source:
 *   server/socket-handlers/maintenance-socket-handler.js
 *     addMaintenance(maintenance, cb)            -> {ok, msg, maintenanceID}
 *     addMonitorMaintenance(id, [{id}], cb)      -> {ok, msg}   (replaces the window's monitor set)
 *     getMaintenanceList(cb)                      -> {ok}, the list itself is PUSHED as `maintenanceList`
 *     pauseMaintenance(id, cb) / resumeMaintenance(id, cb) / deleteMaintenance(id, cb) -> {ok, msg}
 *   server/socket-handlers/status-page-socket-handler.js
 *     postIncident(slug, {title, content, style}, cb) -> {ok, incident}   (pins it, unpins the others)
 *     unpinIncident(slug, cb)                         -> {ok}
 *   server/model/maintenance.js jsonToBean: reads title, description, strategy, intervalDay,
 *     timezoneOption, active, dateRange[0..1] (and, for other strategies, fields we never send).
 *
 * Kuma stores whatever it is sent, so every payload is BUILT from validated scalars here; nothing a
 * caller supplies is spread into a Kuma payload. All names live in MAINT_EVENTS so a protocol drift
 * is a one-line fix.
 */

'use strict';

const MAINT_EVENTS = Object.freeze({
  ADD: 'addMaintenance',
  ADD_MONITORS: 'addMonitorMaintenance',
  GET_LIST: 'getMaintenanceList',
  LIST_PUSH: 'maintenanceList', // server push: object keyed by maintenance id
  PAUSE: 'pauseMaintenance',
  RESUME: 'resumeMaintenance',
  DELETE: 'deleteMaintenance',
  POST_INCIDENT: 'postIncident',
  UNPIN_INCIDENT: 'unpinIncident',
});

const INCIDENT_STYLES = Object.freeze(['info', 'warning', 'danger', 'primary', 'light', 'dark']);
const MAX_WINDOW_MINUTES = 24 * 60;
const MAX_LEAD_MS = 7 * 24 * 3600 * 1000;
const MAX_MONITORS = 200;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

class ProtocolError extends Error {
  constructor(message) { super(message); this.name = 'ProtocolError'; this.code = 'invalid_input'; }
}

const isStr = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function validateMaintenanceId(id) {
  const n = typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
  if (!Number.isInteger(n) || n < 1 || n > 2147483647) throw new ProtocolError('maintenance id must be a positive integer');
  return n;
}

function validateSlug(slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw new ProtocolError('status page slug must be letters, digits, - or _ (up to 64 chars)');
  return slug;
}

const ALLOWED_WINDOW_FIELDS = ['title', 'description', 'start', 'end', 'monitor_ids'];

/**
 * Validate a one-off window. Unknown fields are rejected.
 * @param {object} input {title, description?, start?, end, monitor_ids}
 * @param {{now?:number}} [opts]
 * @returns {{title:string, description:string, start:string, end:string, monitor_ids:number[]}} ISO strings
 */
function validateWindow(input, { now = Date.now() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProtocolError('maintenance body must be an object');
  const errors = [];
  const unknown = Object.keys(input).filter((k) => !ALLOWED_WINDOW_FIELDS.includes(k));
  if (unknown.length) errors.push(`unknown field(s): ${unknown.join(', ')}`);
  if (!isStr(input.title, 200)) errors.push('title must be a non-empty string up to 200 chars');
  if (input.description !== undefined && input.description !== null && !(typeof input.description === 'string' && input.description.length <= 500)) {
    errors.push('description must be a string up to 500 chars');
  }
  const parse = (v, name) => {
    const t = typeof v === 'string' || typeof v === 'number' ? new Date(v).getTime() : NaN;
    if (!Number.isFinite(t)) { errors.push(`${name} must be an ISO date-time`); return null; }
    return t;
  };
  const start = input.start === undefined || input.start === null ? now : parse(input.start, 'start');
  const end = parse(input.end, 'end');
  if (start !== null && end !== null) {
    if (end <= start) errors.push('end must be after start');
    else if (end - start > MAX_WINDOW_MINUTES * 60000) errors.push(`a window can be at most ${MAX_WINDOW_MINUTES} minutes`);
    if (end <= now) errors.push('end is already in the past');
    if (start - now > MAX_LEAD_MS) errors.push('start is more than 7 days away');
  }
  const ids = input.monitor_ids;
  let clean = [];
  if (!Array.isArray(ids) || !ids.length) errors.push('monitor_ids must be a non-empty array of monitor ids');
  else if (ids.length > MAX_MONITORS) errors.push(`at most ${MAX_MONITORS} monitors per window`);
  else {
    clean = ids.map((i) => (typeof i === 'string' && /^\d+$/.test(i) ? Number(i) : i));
    if (!clean.every((i) => Number.isInteger(i) && i >= 1 && i <= 2147483647)) errors.push('monitor_ids must be positive integers');
    clean = [...new Set(clean)];
  }
  if (errors.length) throw new ProtocolError(errors.join('; '));
  return {
    title: input.title.trim(),
    description: typeof input.description === 'string' ? input.description : '',
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
    monitor_ids: clean,
  };
}

// Kuma's single-window dateRange is read in the maintenance's own timezone; we send UTC explicitly.
const kumaDate = (iso) => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');

/** The addMaintenance payload: only keys Maintenance.jsonToBean reads for a `single` window. */
function buildMaintenancePayload(w) {
  return {
    title: w.title,
    description: w.description || '',
    strategy: 'single',
    active: true,
    intervalDay: 1,
    timezoneOption: 'UTC',
    dateRange: [kumaDate(w.start), kumaDate(w.end)],
    timeRange: [{ hours: 2, minutes: 0 }, { hours: 3, minutes: 0 }],
    weekdays: [],
    daysOfMonth: [],
  };
}

/** Reduce Kuma's maintenance JSON to the stable shape we expose. */
function normalizeMaintenance(m) {
  if (!m || typeof m !== 'object') return null;
  const range = Array.isArray(m.dateRange) ? m.dateRange : [];
  return {
    id: m.id ?? null,
    title: m.title ?? null,
    strategy: m.strategy ?? null,
    active: m.active === undefined ? null : !!m.active,
    status: m.status ?? null,
    start: range[0] ?? null,
    end: range[1] ?? null,
    // The window's own zone, only when Kuma sent one ('SAME_AS_SERVER' or an IANA name).
    ...(typeof m.timezone === 'string' && m.timezone ? { timezone: m.timezone } : {}),
  };
}

const HAS_ZONE = /(?:Z|[+-]\d\d:?\d\d)$/i;
const LOCAL_TIME = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d))?(?:\.\d+)?$/;

/** 'YYYY-MM-DD HH:mm[:ss]' wall time in an IANA zone or at a fixed '+HH:MM' offset -> ISO UTC string, or null when it cannot be converted. */
function localToUtcIso(str, { timezone, offset } = {}) {
  if (typeof str !== 'string') return null;
  if (HAS_ZONE.test(str)) { const d = new Date(str); return Number.isNaN(d.getTime()) ? null : d.toISOString(); }
  const m = LOCAL_TIME.exec(str);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (timezone && timezone !== 'SAME_AS_SERVER') {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(wall));
      const g = (t) => Number(parts.find((x) => x.type === t).value);
      const shown = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second'));
      return new Date(wall - (shown - wall)).toISOString();
    } catch { /* unknown zone name: try the offset */ }
  }
  const o = /^([+-])(\d\d):?(\d\d)$/.exec(String(offset || ''));
  if (o) return new Date(wall - (o[1] === '-' ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3])) * 60000).toISOString();
  return null;
}

/** scheduled | running | ended | paused. Kuma's own `active` stays true on an ended window, so it is NOT a state. */
function maintenanceState(w, nowMs) {
  if (w.active === false || w.status === 'inactive') return 'paused';
  if (w.status === 'under-maintenance') return 'running';
  if (w.status === 'scheduled') return 'scheduled';
  if (w.status === 'ended') return 'ended';
  const s = Date.parse(w.start); const e = Date.parse(w.end);
  if (Number.isFinite(e) && nowMs >= e) return 'ended';
  if (Number.isFinite(s) && nowMs < s) return 'scheduled';
  return 'running';
}

/**
 * Add what a reader needs: start/end as ISO UTC (when the zone is known; the raw server-local strings stay in
 * start_local/end_local), the zone used, and a plain `state`.
 */
function enrichWindow(w, { serverTimezone, serverTimezoneOffset } = {}, nowMs = Date.now()) {
  if (!w || typeof w !== 'object') return w;
  const timezone = (w.timezone && w.timezone !== 'SAME_AS_SERVER' ? w.timezone : serverTimezone) || null;
  const zone = { timezone, offset: serverTimezoneOffset };
  const start = localToUtcIso(w.start, zone);
  const end = localToUtcIso(w.end, zone);
  const converted = (w.start == null || start) && (w.end == null || end);
  const out = {
    ...w,
    start: start || w.start,
    end: end || w.end,
    start_local: w.start,
    end_local: w.end,
    timezone: converted ? (timezone || (serverTimezoneOffset ? `UTC${serverTimezoneOffset}` : null)) : null,
    times: converted && (start || end) ? 'utc' : (w.start == null && w.end == null ? 'none' : 'kuma_server_local'),
  };
  out.state = maintenanceState({ ...w, start: out.start, end: out.end }, nowMs);
  return out;
}

/** {title, content, style} for postIncident; style is allowlisted, text is length-bounded. */
function validateIncident(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProtocolError('incident must be an object');
  const errors = [];
  const unknown = Object.keys(input).filter((k) => !['title', 'content', 'style'].includes(k));
  if (unknown.length) errors.push(`unknown field(s): ${unknown.join(', ')}`);
  if (!isStr(input.title, 200)) errors.push('title must be a non-empty string up to 200 chars');
  if (!isStr(input.content, 4000)) errors.push('content must be a non-empty string up to 4000 chars');
  if (!INCIDENT_STYLES.includes(input.style)) errors.push(`style must be one of ${INCIDENT_STYLES.join(', ')}`);
  if (errors.length) throw new ProtocolError(errors.join('; '));
  return { title: input.title.trim(), content: input.content, style: input.style };
}

module.exports = {
  MAINT_EVENTS,
  INCIDENT_STYLES,
  MAX_WINDOW_MINUTES,
  ProtocolError,
  validateMaintenanceId,
  validateSlug,
  validateWindow,
  validateIncident,
  buildMaintenancePayload,
  normalizeMaintenance,
  localToUtcIso,
  maintenanceState,
  enrichWindow,
};
