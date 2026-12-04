'use strict';

/**
 * Fleet hardware health store (HYPERION-NEXT P10).
 *
 * Tables on the collector's aee.db handle, same ensure(db) / needOrg pattern as proxmoxDoctorStore. EVERY query
 * filters by org_id and org_id always comes from the trusted caller, never from tool input.
 *   fleet_hw_reports    one row per collected host report (history); the latest per host is the newest checked_at
 *   fleet_hw_events     IPMI SEL entries, deduped by org + host + record id + the controller's own timestamp text
 *                       (record ids recycle after a log clear, the timestamp keeps them distinct), with first_seen
 *   fleet_hw_baselines  per-host DIMM count / total GB; a drop below it is a FAULT ("memory missing or unseated")
 *   fleet_hw_parts      the hardware parts ("shopping") list: one row per part to buy, added by hand or from a FAULT
 *                       finding on a replaceable component. A finding never closes an item: when the fault goes away
 *                       the item is only flagged finding_cleared; a person marks it ordered / fitted / dropped.
 *   fleet_hw_report_schedule  HYPERION-NEXT P11: one row per org, the weekly report delivery setting (enabled, day,
 *                       hour UTC; default off, mon, 8) and its delivery state (last sent week, failures, last error).
 *                       No row reads as the defaults.
 */

const crypto = require('crypto');

const HISTORY_PER_HOST = 200;
// HYPERION-NEXT P11: the weekly report needs two weeks of history. A row is kept while it is within HISTORY_DAYS of the
// host's newest report OR among the newest HISTORY_PER_HOST rows (whichever keeps more), never beyond HISTORY_HARD_CAP.
const HISTORY_DAYS = 14;
const HISTORY_HARD_CAP = 1000;
let _db = null;

function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_hw_reports (
      org_id      TEXT NOT NULL,
      report_id   TEXT NOT NULL,
      host        TEXT NOT NULL,
      overall     TEXT NOT NULL,
      checked_at  TEXT NOT NULL,
      report_json TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (org_id, report_id)
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_hw_reports_host ON fleet_hw_reports(org_id, host, checked_at);
    CREATE TABLE IF NOT EXISTS fleet_hw_events (
      org_id     TEXT NOT NULL,
      host       TEXT NOT NULL,
      record_id  TEXT NOT NULL,
      raw_time   TEXT NOT NULL,
      ts         TEXT,
      sensor     TEXT,
      event      TEXT,
      direction  TEXT,
      detail     TEXT,
      severity   TEXT NOT NULL,
      first_seen TEXT NOT NULL,
      PRIMARY KEY (org_id, host, record_id, raw_time)
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_hw_events_ts ON fleet_hw_events(org_id, ts);
    CREATE TABLE IF NOT EXISTS fleet_hw_baselines (
      org_id        TEXT NOT NULL,
      host          TEXT NOT NULL,
      dimm_count    INTEGER NOT NULL,
      dimm_total_gb REAL NOT NULL,
      set_at        TEXT NOT NULL,
      PRIMARY KEY (org_id, host)
    );
    CREATE TABLE IF NOT EXISTS fleet_hw_parts (
      org_id          TEXT NOT NULL,
      part_id         TEXT NOT NULL,
      host            TEXT NOT NULL,
      part            TEXT NOT NULL,
      part_number     TEXT,
      reason          TEXT,
      evidence        TEXT,
      note            TEXT,
      priority        TEXT NOT NULL,
      status          TEXT NOT NULL,
      source          TEXT NOT NULL,
      finding_key     TEXT,
      finding_cleared INTEGER NOT NULL DEFAULT 0,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      updated_by      TEXT,
      PRIMARY KEY (org_id, part_id)
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_hw_parts_finding ON fleet_hw_parts(org_id, host, finding_key);
    CREATE TABLE IF NOT EXISTS fleet_hw_report_schedule (
      org_id               TEXT NOT NULL PRIMARY KEY,
      enabled              INTEGER NOT NULL DEFAULT 0,
      day                  TEXT NOT NULL DEFAULT 'mon',
      hour                 INTEGER NOT NULL DEFAULT 8,
      enabled_at           TEXT,
      last_sent_at         TEXT,
      last_sent_week       TEXT,
      last_item_id         TEXT,
      last_attempt_at      TEXT,
      last_attempt_week    TEXT,
      last_error           TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      week_failures        INTEGER NOT NULL DEFAULT 0,
      updated_at           TEXT,
      updated_by           TEXT
    );
  `);
  // HYPERION-NEXT P11 (telegram ping): the last Telegram outcome, kept apart from the inbox delivery state. Added by
  // migration so a schedule table created before this change keeps its rows.
  const have = new Set(db.prepare('PRAGMA table_info(fleet_hw_report_schedule)').all().map((c) => c.name));
  for (const col of ['last_telegram_at', 'last_telegram_status', 'last_telegram_error']) {
    if (!have.has(col)) db.exec(`ALTER TABLE fleet_hw_report_schedule ADD COLUMN ${col} TEXT`);
  }
  _db = db;
}

function requireDb() {
  if (!_db) throw new Error('fleetHw store.ensure(db) must be called before use');
  return _db;
}

function needOrg(orgId) {
  if (!orgId || typeof orgId !== 'string') throw new Error('org_id is required');
}

const unjson = (t) => { try { return t === null || t === undefined ? null : JSON.parse(t); } catch { return null; } };
function newId() { return `HW_${crypto.randomBytes(8).toString('hex').toUpperCase()}`; }

function getBaseline(orgId, host) {
  needOrg(orgId);
  const r = requireDb().prepare('SELECT dimm_count, dimm_total_gb, set_at FROM fleet_hw_baselines WHERE org_id = ? AND host = ?').get(orgId, String(host));
  return r ? { count: r.dimm_count, total_gb: r.dimm_total_gb, set_at: r.set_at } : null;
}

/** Record the DIMM baseline: set on first read, raised when memory is added, never lowered by a drop. */
function updateBaseline(orgId, host, dimms, at) {
  needOrg(orgId);
  if (!dimms || !Number.isFinite(dimms.count) || dimms.count <= 0) return getBaseline(orgId, host);
  const cur = getBaseline(orgId, host);
  if (cur && dimms.count <= cur.count && dimms.total_gb <= cur.total_gb) return cur;
  const count = cur ? Math.max(cur.count, dimms.count) : dimms.count;
  const total = cur ? Math.max(cur.total_gb, dimms.total_gb) : dimms.total_gb;
  requireDb().prepare(`INSERT INTO fleet_hw_baselines (org_id, host, dimm_count, dimm_total_gb, set_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(org_id, host) DO UPDATE SET dimm_count = excluded.dimm_count, dimm_total_gb = excluded.dimm_total_gb, set_at = excluded.set_at`)
    .run(orgId, String(host), count, total, at);
  return { count, total_gb: total, set_at: at };
}

/** Explicitly reset a host's baseline to what it has now (after a planned memory change). */
function resetBaseline(orgId, host, dimms, at) {
  needOrg(orgId);
  requireDb().prepare('DELETE FROM fleet_hw_baselines WHERE org_id = ? AND host = ?').run(orgId, String(host));
  return updateBaseline(orgId, host, dimms, at);
}

function latestRow(orgId, host) {
  return requireDb().prepare('SELECT * FROM fleet_hw_reports WHERE org_id = ? AND host = ? ORDER BY checked_at DESC, created_at DESC LIMIT 1').get(orgId, String(host));
}

/**
 * Save one host report: carry each finding's first_seen forward from the previous report (by finding key), insert
 * new SEL events (existing ones keep their first_seen), trim history. Returns the stored report.
 */
function save(orgId, report) {
  needOrg(orgId);
  if (!report || !report.host) throw new Error('report.host is required');
  const db = requireDb();
  const prev = latestRow(orgId, report.host);
  const prevFindings = new Map(((unjson(prev && prev.report_json) || {}).findings || []).map((f) => [f.key, f]));
  const stored = { ...report, report_id: report.report_id || newId() };
  stored.findings = (report.findings || []).map((f) => {
    const p = prevFindings.get(f.key);
    if (f.basis === 'events') {
      // Built from logged events: first_seen is the earliest REAL event date, or null when the controller recorded
      // none. Never the collection time. Only a previous value that was itself event-dated is carried forward
      // (reports stored before this rule held the collection time there).
      const candidates = [f.first_seen, p && p.basis === 'events' && p.first_seen].filter(Boolean).sort();
      return { ...f, first_seen: candidates[0] || null };
    }
    // A current-state finding (a reading right now): first_seen is when this tool first saw it.
    const candidates = [f.first_seen, p && p.first_seen].filter(Boolean).sort();
    return { ...f, first_seen: candidates[0] || report.checked_at };
  });
  const events = Array.isArray(report.events) ? report.events : [];
  delete stored.events; // events live in their own table; the report keeps a count
  stored.event_count = events.length;
  const tx = db.transaction(() => {
    db.prepare(`INSERT INTO fleet_hw_reports (org_id, report_id, host, overall, checked_at, report_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(orgId, stored.report_id, String(report.host), String(report.overall), String(report.checked_at), JSON.stringify(stored), Date.now());
    const ins = db.prepare(`INSERT OR IGNORE INTO fleet_hw_events (org_id, host, record_id, raw_time, ts, sensor, event, direction, detail, severity, first_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let added = 0;
    for (const e of events) {
      const r = ins.run(orgId, String(report.host), String(e.record_id), String(e.raw_time || ''), e.ts || null, e.sensor || null, e.event || null, e.direction || null, e.detail || null, e.severity || 'info', report.checked_at);
      added += r.changes;
    }
    stored.new_events = added;
    syncFromReport(orgId, stored);
    trimHistory(orgId, String(report.host));
  });
  tx();
  return stored;
}

/**
 * Trim one host's history: drop a row only when it is outside the newest HISTORY_PER_HOST rows AND older than
 * HISTORY_DAYS before the host's newest report, or when it is beyond the newest HISTORY_HARD_CAP rows.
 */
// COLLECTOR-RES profile 2026-12-01: the old trim ordered by created_at, the LAST column after the large report_json, so
// every save read every history row's JSON twice plus a temp sort (~40 s of blocked collector loop on a slow disk).
// These read only the (org_id, host, checked_at) index (rowid is its tiebreak, the insertion order created_at gave),
// and one save deletes at most TRIM_BATCH rows, so a big backlog drains over later saves instead of in one block.
const TRIM_BATCH = 25;
const TRIM_SQL = [
  'SELECT MAX(checked_at) AS mx FROM fleet_hw_reports WHERE org_id = ? AND host = ?',
  'SELECT COUNT(*) AS n FROM fleet_hw_reports WHERE org_id = ? AND host = ? AND checked_at >= ?',
  `DELETE FROM fleet_hw_reports WHERE rowid IN (SELECT rowid FROM fleet_hw_reports WHERE org_id = ? AND host = ?
    ORDER BY checked_at DESC, rowid DESC LIMIT ? OFFSET ?)`,
];

function trimHistory(orgId, host) {
  const db = requireDb();
  const [newestSql, recentSql, deleteSql] = TRIM_SQL;
  const newest = db.prepare(newestSql).get(orgId, host);
  const newestMs = Date.parse(newest && newest.mx);
  const cutoff = new Date((Number.isFinite(newestMs) ? newestMs : Date.now()) - HISTORY_DAYS * 86400e3).toISOString();
  // Kept: the newest HISTORY_PER_HOST rows, plus every row within HISTORY_DAYS, never beyond HISTORY_HARD_CAP. The rows
  // within the window are the newest ones, so that is simply the newest min(CAP, max(PER_HOST, recent)) rows.
  const recent = db.prepare(recentSql).get(orgId, host, cutoff).n;
  const keep = Math.min(HISTORY_HARD_CAP, Math.max(HISTORY_PER_HOST, recent));
  db.prepare(deleteSql).run(orgId, host, TRIM_BATCH, keep);
}

/** Latest report per host for an org. */
function latest(orgId) {
  needOrg(orgId);
  const rows = requireDb().prepare(`SELECT r.* FROM fleet_hw_reports r
    JOIN (SELECT host, MAX(checked_at) AS mx FROM fleet_hw_reports WHERE org_id = ? GROUP BY host) m
      ON r.host = m.host AND r.checked_at = m.mx
    WHERE r.org_id = ? ORDER BY r.host`).all(orgId, orgId);
  const seen = new Set();
  const out = [];
  for (const r of rows) { if (seen.has(r.host)) continue; seen.add(r.host); out.push(unjson(r.report_json)); }
  return out.filter(Boolean);
}

/** The newest report for a host that is not "unknown" (an unreachable host's placeholder is not a clear). */
function lastKnown(orgId, host) {
  needOrg(orgId);
  const r = requireDb().prepare(`SELECT report_json FROM fleet_hw_reports WHERE org_id = ? AND host = ? AND overall != 'unknown'
    ORDER BY checked_at DESC, created_at DESC LIMIT 1`).get(orgId, String(host));
  return r ? unjson(r.report_json) : null;
}

function get(orgId, host) {
  needOrg(orgId);
  const r = latestRow(orgId, host);
  return r ? unjson(r.report_json) : null;
}

function history(orgId, host, { limit = 20 } = {}) {
  needOrg(orgId);
  const lim = Math.min(Math.max(Number(limit) || 20, 1), HISTORY_PER_HOST);
  return requireDb().prepare('SELECT report_id, overall, checked_at FROM fleet_hw_reports WHERE org_id = ? AND host = ? ORDER BY checked_at DESC LIMIT ?').all(orgId, String(host), lim);
}

/** SEL events, newest first. since: ISO time (matched against the event time, or first_seen when the time is unknown). */
function events(orgId, { since, host, severity, limit = 200 } = {}) {
  needOrg(orgId);
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const where = ['org_id = ?'];
  const args = [orgId];
  if (host) { where.push('host = ?'); args.push(String(host)); }
  if (since) { where.push('COALESCE(ts, first_seen) >= ?'); args.push(String(since)); }
  if (severity) { where.push('severity = ?'); args.push(String(severity)); }
  args.push(lim);
  return requireDb().prepare(`SELECT host, record_id, raw_time, ts, sensor, event, direction, detail, severity, first_seen FROM fleet_hw_events
    WHERE ${where.join(' AND ')} ORDER BY COALESCE(ts, first_seen) DESC, record_id DESC LIMIT ?`).all(...args);
}

/**
 * HYPERION-NEXT P11, weekly report: per host, the newest usable report at or before `since` (the comparison point)
 * and the oldest usable report after it (the fallback when history does not reach `since`). An unreachable host's
 * placeholder (overall unknown) is never a comparison point. Returns { host: [reports, oldest first] }.
 */
function reportsAround(orgId, since) {
  needOrg(orgId);
  const db = requireDb();
  const at = String(since);
  const before = db.prepare(`SELECT host, report_json, checked_at FROM fleet_hw_reports r WHERE org_id = ? AND overall != 'unknown' AND checked_at <= ?
    AND report_id = (SELECT report_id FROM fleet_hw_reports WHERE org_id = r.org_id AND host = r.host AND overall != 'unknown' AND checked_at <= ?
      ORDER BY checked_at DESC, created_at DESC LIMIT 1)`).all(orgId, at, at);
  const after = db.prepare(`SELECT host, report_json, checked_at FROM fleet_hw_reports r WHERE org_id = ? AND overall != 'unknown' AND checked_at > ?
    AND report_id = (SELECT report_id FROM fleet_hw_reports WHERE org_id = r.org_id AND host = r.host AND overall != 'unknown' AND checked_at > ?
      ORDER BY checked_at ASC, created_at ASC LIMIT 1)`).all(orgId, at, at);
  const out = {};
  for (const r of before.concat(after)) {
    const rep = unjson(r.report_json);
    if (!rep) continue;
    (out[r.host] = out[r.host] || []).push(rep);
  }
  for (const h of Object.keys(out)) out[h].sort((a, b) => String(a.checked_at).localeCompare(String(b.checked_at)));
  return out;
}

/** HYPERION-NEXT P11: SEL events this tool first saw at or after `since` (by first_seen, not the controller's clock). */
function newEvents(orgId, since, { limit = 5000 } = {}) {
  needOrg(orgId);
  const lim = Math.min(Math.max(Number(limit) || 5000, 1), 5000);
  return requireDb().prepare(`SELECT host, record_id, raw_time, ts, sensor, event, direction, detail, severity, first_seen FROM fleet_hw_events
    WHERE org_id = ? AND (ts >= ? OR (ts IS NULL AND first_seen >= ?)) ORDER BY COALESCE(ts, first_seen) DESC, host, record_id LIMIT ?`).all(orgId, String(since), String(since), lim);
}

// ── Parts ("shopping") list ─────────────────────────────────────────────────────────────────────────────────────────
const HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,62}|\d{1,3}(?:\.\d{1,3}){3})$/;
const PART_PRIORITIES = ['now', 'soon', 'later'];
const PART_STATUSES = ['needed', 'ordered', 'fitted', 'dropped'];
const OPEN_STATUSES = ['needed', 'ordered'];
const PART_COMPONENTS = new Set(['fans', 'psu', 'raid', 'disks', 'memory']);
const PART_COLS = 'part_id, host, part, part_number, reason, evidence, note, priority, status, source, finding_key, finding_cleared, created_at, updated_at, updated_by';

function invalid(msg) { const e = new Error(msg); e.code = 'invalid'; return e; }
function optText(v, name, max) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw invalid(`${name} must be text`);
  const t = v.trim();
  if (t.length > max) throw invalid(`${name} must be at most ${max} characters`);
  return t || null;
}
function newPartId() { return `HWP_${crypto.randomBytes(8).toString('hex').toUpperCase()}`; }
const partRow = (orgId, id) => requireDb().prepare(`SELECT ${PART_COLS} FROM fleet_hw_parts WHERE org_id = ? AND part_id = ?`).get(orgId, String(id)) || null;

/** A replaceable-part FAULT that belongs on the list: not a pure log/event key (sel:*, *history, kernel-mce). */
function isPartFinding(f) {
  if (!f || f.severity !== 'fault' || !PART_COMPONENTS.has(f.component) || typeof f.key !== 'string') return false;
  return !(/^sel:/.test(f.key) || /history$/.test(f.key) || /kernel-mce/.test(f.key));
}

/** "Replace fan Fan6B." -> "fan Fan6B"; anything else falls back to the finding title. */
function partFromFinding(f) {
  const first = String(f.action || '').split(/\.(?:\s|$)/)[0].trim();
  const m = /^Replace\s+(?:the\s+)?(.+)$/i.exec(first);
  return (m ? m[1] : String(f.title || f.key)).slice(0, 200);
}

/** Open items by default (needed, ordered); all: true includes fitted and dropped. Newest first within priority. */
function listParts(orgId, { all = false } = {}) {
  needOrg(orgId);
  const where = all ? '' : `AND status IN (${OPEN_STATUSES.map(() => '?').join(', ')})`;
  return requireDb().prepare(`SELECT ${PART_COLS} FROM fleet_hw_parts WHERE org_id = ? ${where}
    ORDER BY CASE priority WHEN 'now' THEN 0 WHEN 'soon' THEN 1 ELSE 2 END, created_at DESC, part_id`).all(orgId, ...(all ? [] : OPEN_STATUSES));
}

function addPart(orgId, fields = {}, by = null) {
  needOrg(orgId);
  const host = typeof fields.host === 'string' ? fields.host.trim() : '';
  if (!HOST_RE.test(host)) throw invalid('host must be a short hostname');
  const part = optText(fields.part, 'part', 200);
  if (!part) throw invalid('part is required');
  const priority = fields.priority === undefined || fields.priority === null || fields.priority === '' ? 'soon' : fields.priority;
  if (!PART_PRIORITIES.includes(priority)) throw invalid(`priority must be one of ${PART_PRIORITIES.join(', ')}`);
  const row = {
    part_id: newPartId(), host, part,
    part_number: optText(fields.part_number, 'part_number', 80),
    reason: optText(fields.reason, 'reason', 500),
    evidence: optText(fields.evidence, 'evidence', 500),
    note: optText(fields.note, 'note', 500),
    priority, status: 'needed', source: fields.source === 'finding' ? 'finding' : 'manual',
    finding_key: fields.source === 'finding' ? optText(fields.finding_key, 'finding_key', 200) : null,
    at: fields.at || new Date().toISOString(),
  };
  requireDb().prepare(`INSERT INTO fleet_hw_parts (org_id, part_id, host, part, part_number, reason, evidence, note, priority, status, source, finding_key, finding_cleared, created_at, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
    .run(orgId, row.part_id, host, part, row.part_number, row.reason, row.evidence, row.note, priority, row.status, row.source, row.finding_key, row.at, row.at, by ? String(by) : null);
  return partRow(orgId, row.part_id);
}

/** Change status / priority / part_number / note. Another org's id (or an unknown one) is null: not found. */
function setPart(orgId, partId, changes = {}, by = null) {
  needOrg(orgId);
  const sets = [];
  const args = [];
  if (changes.status !== undefined) {
    if (!PART_STATUSES.includes(changes.status)) throw invalid(`status must be one of ${PART_STATUSES.join(', ')}`);
    sets.push('status = ?'); args.push(changes.status);
  }
  if (changes.priority !== undefined) {
    if (!PART_PRIORITIES.includes(changes.priority)) throw invalid(`priority must be one of ${PART_PRIORITIES.join(', ')}`);
    sets.push('priority = ?'); args.push(changes.priority);
  }
  if (changes.part_number !== undefined) { sets.push('part_number = ?'); args.push(optText(changes.part_number, 'part_number', 80)); }
  if (changes.note !== undefined) { sets.push('note = ?'); args.push(optText(changes.note, 'note', 500)); }
  if (!sets.length) throw invalid('nothing to change: give status, priority, part_number or note');
  if (!partRow(orgId, partId)) return null;
  sets.push('updated_at = ?', 'updated_by = ?');
  args.push(new Date().toISOString(), by ? String(by) : null);
  requireDb().prepare(`UPDATE fleet_hw_parts SET ${sets.join(', ')} WHERE org_id = ? AND part_id = ?`).run(...args, orgId, String(partId));
  return partRow(orgId, partId);
}

/**
 * Keep the list in step with one stored host report (called from save()). Each replaceable-part FAULT gets ONE open
 * item per (org, host, finding_key); a fitted/dropped one is only re-added when the finding is new after it was closed.
 * Open finding-sourced items whose finding has gone are flagged finding_cleared (status is never touched). An
 * unreachable host's placeholder report (overall unknown) proves nothing and changes nothing.
 */
function syncFromReport(orgId, report) {
  needOrg(orgId);
  if (!report || !report.host || report.overall === 'unknown') return;
  const db = requireDb();
  const host = String(report.host);
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const present = new Set(findings.map((f) => f && f.key).filter(Boolean));
  const day = String(report.checked_at || '').slice(0, 10);
  const byKey = db.prepare(`SELECT ${PART_COLS} FROM fleet_hw_parts WHERE org_id = ? AND host = ? AND source = 'finding' AND finding_key = ? ORDER BY updated_at DESC`);
  for (const f of findings.filter(isPartFinding)) {
    const rows = byKey.all(orgId, host, f.key);
    if (rows.some((r) => OPEN_STATUSES.includes(r.status))) continue;
    const lastClosed = rows[0];
    if (lastClosed && !(f.first_seen && f.first_seen > lastClosed.updated_at)) continue;
    addPart(orgId, {
      host, part: partFromFinding(f), reason: String(f.title || '').slice(0, 500) || null, priority: 'now',
      evidence: `finding ${f.key} ${day}`.slice(0, 500), source: 'finding', finding_key: f.key,
      at: report.checked_at && !Number.isNaN(Date.parse(report.checked_at)) ? new Date(report.checked_at).toISOString() : undefined,
    }, 'fleet-hw');
  }
  const open = db.prepare(`SELECT part_id, finding_key, finding_cleared FROM fleet_hw_parts WHERE org_id = ? AND host = ? AND source = 'finding' AND status IN ('needed', 'ordered')`).all(orgId, host);
  const upd = db.prepare('UPDATE fleet_hw_parts SET finding_cleared = ? WHERE org_id = ? AND part_id = ?');
  for (const r of open) {
    const cleared = present.has(r.finding_key) ? 0 : 1;
    if (cleared !== r.finding_cleared) upd.run(cleared, orgId, r.part_id);
  }
}

// HYPERION-NEXT P11 (scheduled delivery): the weekly hardware report schedule, one row per org.
const REPORT_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const SCHEDULE_COLS = 'enabled, day, hour, enabled_at, last_sent_at, last_sent_week, last_item_id, last_attempt_at, last_attempt_week, last_error, consecutive_failures, week_failures, updated_at, updated_by, last_telegram_at, last_telegram_status, last_telegram_error';
const SCHEDULE_DEFAULTS = Object.freeze({ enabled: false, day: 'mon', hour: 8, enabled_at: null, last_sent_at: null, last_sent_week: null, last_item_id: null, last_attempt_at: null, last_attempt_week: null, last_error: null, consecutive_failures: 0, week_failures: 0, updated_at: null, updated_by: null, last_telegram_at: null, last_telegram_status: null, last_telegram_error: null });

function scheduleRow(orgId) {
  return requireDb().prepare(`SELECT ${SCHEDULE_COLS} FROM fleet_hw_report_schedule WHERE org_id = ?`).get(orgId) || null;
}

function writeSchedule(orgId, s) {
  requireDb().prepare(`INSERT INTO fleet_hw_report_schedule (org_id, ${SCHEDULE_COLS})
    VALUES (@org_id, @enabled, @day, @hour, @enabled_at, @last_sent_at, @last_sent_week, @last_item_id, @last_attempt_at, @last_attempt_week, @last_error, @consecutive_failures, @week_failures, @updated_at, @updated_by, @last_telegram_at, @last_telegram_status, @last_telegram_error)
    ON CONFLICT(org_id) DO UPDATE SET enabled = excluded.enabled, day = excluded.day, hour = excluded.hour, enabled_at = excluded.enabled_at,
      last_sent_at = excluded.last_sent_at, last_sent_week = excluded.last_sent_week, last_item_id = excluded.last_item_id,
      last_attempt_at = excluded.last_attempt_at, last_attempt_week = excluded.last_attempt_week, last_error = excluded.last_error,
      consecutive_failures = excluded.consecutive_failures, week_failures = excluded.week_failures, updated_at = excluded.updated_at, updated_by = excluded.updated_by,
      last_telegram_at = excluded.last_telegram_at, last_telegram_status = excluded.last_telegram_status, last_telegram_error = excluded.last_telegram_error`)
    .run({ last_telegram_at: null, last_telegram_status: null, last_telegram_error: null, org_id: orgId, ...s, enabled: s.enabled ? 1 : 0 });
}

/** The org's weekly report schedule; an org with no row reads as the defaults (off, mon, 08:00 UTC). */
function getReportSchedule(orgId) {
  needOrg(orgId);
  const r = scheduleRow(orgId);
  return r ? { ...r, enabled: !!r.enabled } : { ...SCHEDULE_DEFAULTS };
}

/** Change enabled / day / hour (any subset). Validates everything before writing. enabled_at moves on off-to-on only. */
function setReportSchedule(orgId, changes = {}, by = null, at = new Date().toISOString()) {
  needOrg(orgId);
  const c = changes || {};
  if (c.enabled !== undefined && typeof c.enabled !== 'boolean') throw invalid('enabled must be true or false');
  if (c.day !== undefined && !REPORT_DAYS.includes(c.day)) throw invalid(`day must be one of ${REPORT_DAYS.join(', ')}`);
  if (c.hour !== undefined && !(Number.isInteger(c.hour) && c.hour >= 0 && c.hour <= 23)) throw invalid('hour must be a whole number from 0 to 23 (UTC)');
  const cur = getReportSchedule(orgId);
  const next = { ...cur, updated_at: at, updated_by: by ? String(by) : null };
  if (c.day !== undefined) next.day = c.day;
  if (c.hour !== undefined) next.hour = c.hour;
  if (c.enabled !== undefined) {
    if (c.enabled && !cur.enabled) next.enabled_at = at;
    next.enabled = c.enabled;
  }
  writeSchedule(orgId, next);
  return getReportSchedule(orgId);
}

/** A delivered week: clears the failure counters and the error. */
function recordReportSent(orgId, { at, week, itemId } = {}) {
  needOrg(orgId);
  const cur = getReportSchedule(orgId);
  writeSchedule(orgId, { ...cur, last_sent_at: at, last_sent_week: week, last_item_id: itemId || null, last_attempt_at: at, last_attempt_week: week, last_error: null, consecutive_failures: 0, week_failures: 0 });
  return getReportSchedule(orgId);
}

/** A failed delivery attempt: counts up (the per-week count restarts in a new week) and keeps the error. */
function recordReportFailure(orgId, { at, week, error } = {}) {
  needOrg(orgId);
  const cur = getReportSchedule(orgId);
  const weekFailures = cur.last_attempt_week === week ? (cur.week_failures || 0) + 1 : 1;
  writeSchedule(orgId, { ...cur, last_attempt_at: at, last_attempt_week: week, last_error: String(error || 'delivery failed').slice(0, 240), consecutive_failures: (cur.consecutive_failures || 0) + 1, week_failures: weekFailures });
  return getReportSchedule(orgId);
}

/**
 * The Telegram ping outcome for the last delivered report (sent, held, unconfigured, failed). Best-effort and apart from
 * the inbox delivery: it never touches the inbox failure counters, so a Telegram problem never causes a retry.
 */
function recordReportTelegram(orgId, { at, status, error } = {}) {
  needOrg(orgId);
  const cur = getReportSchedule(orgId);
  writeSchedule(orgId, { ...cur, last_telegram_at: at || null, last_telegram_status: String(status || 'failed').slice(0, 32), last_telegram_error: error ? String(error).slice(0, 240) : null });
  return getReportSchedule(orgId);
}

/** Every org with the weekly report switched on (the scheduler only acts for the operator org). */
function listEnabledReportSchedules() {
  return requireDb().prepare(`SELECT org_id, ${SCHEDULE_COLS} FROM fleet_hw_report_schedule WHERE enabled = 1 ORDER BY org_id`).all().map((r) => ({ ...r, enabled: true }));
}

module.exports = { getReportSchedule, setReportSchedule, recordReportSent, recordReportFailure, recordReportTelegram, listEnabledReportSchedules, REPORT_DAYS, ensure, newId, save, reportsAround, newEvents, listParts, addPart, setPart, syncFromReport, PART_PRIORITIES, PART_STATUSES, latest, get, lastKnown, history, events, getBaseline, updateBaseline, resetBaseline, HISTORY_PER_HOST, HISTORY_DAYS, HISTORY_HARD_CAP, TRIM_BATCH, TRIM_SQL };
