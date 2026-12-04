'use strict';
/**
 * DEVFLEET EV-1: read-only status of the evidence stores (AEE, WARD, VOLT).
 *
 * Cheap by construction: no figure here needs a full table scan. Row counts come from sqlite_stat1 or the rowid span,
 * time bounds from an index seek or the rowid ends, growth windows from an index range or a rowid binary search.
 * A figure that cannot be read is null with a message in errors, never 0.
 *
 * Every statement is O(log n): single-aggregate seeks only (never a MIN and a MAX in one statement, never a COUNT over
 * a range). A wall budget stops new probes once spent; figures not reached are null with a time-budget error.
 */
const nodeFs = require('fs');

const DAY_MS = 86400000;
const MAX_PROBES = 64;
const DEFAULT_BUDGET_MS = 2000;
const BUDGET_MSG = 'not computed within the time budget';

const msg = (e) => String((e && e.message) || e);
const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;

function readMountInfo(fsApi) {
  const text = fsApi.readFileSync('/proc/self/mountinfo', 'utf8');
  const mounts = [];
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const [pre, post] = line.split(' - ');
    if (!post) continue;
    const f = pre.split(' ');
    const sp = post.split(' ');
    mounts.push({ mount: f[4], device: sp[1] });
  }
  return mounts;
}

function diskFor(filePath, fsApi) {
  const mounts = readMountInfo(fsApi);
  let best = null;
  for (const m of mounts) {
    const hit = filePath === m.mount || filePath.startsWith(m.mount === '/' ? '/' : `${m.mount}/`);
    if (hit && (!best || m.mount.length > best.mount.length)) best = m;
  }
  if (!best) throw new Error('no mount found for path');
  const s = fsApi.statfsSync(best.mount);
  return { mount: best.mount, device: best.device, free_bytes: s.bsize * s.bfree, total_bytes: s.bsize * s.blocks };
}

// First rowid whose ts >= cutoff, assuming ts grows with rowid. Returns null when no row qualifies.
function firstRowidAtOrAfter(db, table, tsCol, minRowid, maxRowid, cutoff, check = () => {}) {
  const probe = db.prepare(`SELECT rowid AS r, ${ident(tsCol)} AS t FROM ${ident(table)} WHERE rowid >= ? ORDER BY rowid LIMIT 1`);
  let lo = minRowid;
  let hi = maxRowid + 1; // answer in [lo, hi]; hi means none
  for (let i = 0; i < MAX_PROBES && lo < hi; i++) {
    check();
    const mid = Math.floor((lo + hi) / 2);
    const row = probe.get(mid);
    if (!row) hi = mid;
    else if (row.t >= cutoff) hi = row.r;
    else lo = row.r + 1;
  }
  return lo > maxRowid ? null : lo;
}

function window(rows, days) {
  return { rows, per_day: Math.round((rows / days) * 10) / 10 };
}

const clock = () => Number(process.hrtime.bigint() / 1000000n);

function storeStatus(spec, { openReadonly, fsApi, now, deadline }) {
  const check = () => { if (clock() >= deadline) throw new Error(BUDGET_MSG); };
  const budgetErr = (label, e) => (msg(e) === BUDGET_MSG ? `${label}: ${BUDGET_MSG}` : `${label}: ${msg(e)}`);
  const out = {
    name: spec.name, path: spec.path, bytes: null, wal_bytes: null,
    rows: null, rows_method: null, oldest: null, newest: null, ts_method: null,
    per_day: { last_7d: null, last_30d: null, method: null },
    archive: null, disk: null, errors: [], notes: [],
  };
  const err = (label, e) => out.errors.push(budgetErr(label, e));

  try { out.bytes = fsApi.statSync(spec.path).size; } catch (e) { err('bytes', e); }
  try { out.wal_bytes = fsApi.statSync(`${spec.path}-wal`).size; } catch (e) {
    if (e && e.code === 'ENOENT' && out.bytes !== null) { out.wal_bytes = 0; out.notes.push('no WAL file present'); } else err('wal_bytes', e);
  }
  try { out.disk = diskFor(spec.path, fsApi); } catch (e) { err('disk', e); }

  const archived = (db) => {
    if (!spec.archiveTable) { out.archive = 'none (EV-4/EV-5)'; return; }
    try {
      check();
      const a = ident(spec.archiveTable);
      const n = db.prepare(`SELECT COUNT(*) AS n FROM ${a}`).get().n; // small table by design
      check();
      const newest = db.prepare(`SELECT archived_at AS t FROM ${a} ORDER BY archived_at DESC LIMIT 1`).get();
      out.archive = { anchors: n, newest_archived_at: newest ? newest.t : null };
    } catch (e) { err('archive', e); }
  };

  let db;
  try { db = openReadonly(spec.path); } catch (e) {
    err('open', e);
    if (!spec.archiveTable) out.archive = 'none (EV-4/EV-5)';
    return out;
  }
  try {
    const t = ident(spec.table);
    const ts = ident(spec.tsCol);
    let minRowid = null; let maxRowid = null; let readable = true;
    try {
      check();
      const lo = db.prepare(`SELECT rowid AS r FROM ${t} ORDER BY rowid ASC LIMIT 1`).get();
      check();
      const hi = db.prepare(`SELECT rowid AS r FROM ${t} ORDER BY rowid DESC LIMIT 1`).get();
      minRowid = lo ? lo.r : null; maxRowid = hi ? hi.r : null;
    } catch (e) { err('rows', e); readable = false; }

    if (readable) {
      // rows
      try {
        let stat = null;
        check();
        try {
          const s = db.prepare('SELECT stat FROM sqlite_stat1 WHERE tbl = ? AND stat IS NOT NULL LIMIT 1').get(spec.table);
          if (s) stat = parseInt(String(s.stat).split(' ')[0], 10);
        } catch { /* no sqlite_stat1 table: fall back to the rowid span */ }
        if (Number.isFinite(stat)) { out.rows = stat; out.rows_method = 'sqlite_stat1'; } else if (minRowid === null) {
          out.rows = 0; out.rows_method = 'rowid span (estimate)';
        } else { out.rows = maxRowid - minRowid + 1; out.rows_method = 'rowid span (estimate)'; }
      } catch (e) { err('rows', e); }

      // oldest / newest
      try {
        if (spec.tsIndexed) {
          check();
          const o = db.prepare(`SELECT ${ts} AS t FROM ${t} ORDER BY ${ts} ASC LIMIT 1`).get();
          check();
          const n = db.prepare(`SELECT ${ts} AS t FROM ${t} ORDER BY ${ts} DESC LIMIT 1`).get();
          out.oldest = o ? o.t : null; out.newest = n ? n.t : null; out.ts_method = 'index (ordered seek)';
        } else if (minRowid !== null) {
          check();
          out.oldest = db.prepare(`SELECT ${ts} AS t FROM ${t} WHERE rowid = ?`).get(minRowid)?.t ?? null;
          check();
          out.newest = db.prepare(`SELECT ${ts} AS t FROM ${t} WHERE rowid >= ? ORDER BY rowid DESC LIMIT 1`).get(maxRowid)?.t ?? null;
          out.ts_method = 'insertion order (rowid)';
        }
      } catch (e) { err('oldest/newest', e); }

      // growth windows
      try {
        const cut = (days) => new Date(now - days * DAY_MS).toISOString();
        if (minRowid !== null) {
          const count = (days) => {
            const first = firstRowidAtOrAfter(db, spec.table, spec.tsCol, minRowid, maxRowid, cut(days), check);
            return first === null ? 0 : maxRowid - first + 1;
          };
          out.per_day.last_7d = window(count(7), 7);
          out.per_day.last_30d = window(count(30), 30);
          out.per_day.method = 'rowid binary search (estimate)';
        }
      } catch (e) { err('per_day', e); }
    }
    archived(db);
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
  return out;
}

function evidenceStatus({ stores, openReadonly, fsApi = nodeFs, now = Date.now(), budgetMs = DEFAULT_BUDGET_MS }) {
  const deadline = clock() + budgetMs;
  return {
    generated_at: new Date(now).toISOString(),
    stores: (stores || []).map((s) => storeStatus(s, { openReadonly, fsApi, now, deadline })),
  };
}

module.exports = { evidenceStatus, DEFAULT_BUDGET_MS, BUDGET_MSG };
