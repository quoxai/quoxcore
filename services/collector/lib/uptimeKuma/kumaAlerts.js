/**
 * Kuma alerts become Quox incidents (NQ-KUMA P4).
 *
 * Uptime Kuma's "Webhook" notification POSTs JSON to a per-org hook URL:
 *   POST /api/v1/kuma/hooks/:hookId   header X-Quox-Kuma-Secret: <secret>
 *   { heartbeat:{monitorID,status(0 down,1 up,2 pending,3 maintenance),msg,...}|null,
 *     monitor:{id,name,url,hostname,port,type,...}|null, msg }
 *
 * Tables (collector SQLite, org_id first):
 *   kuma_hooks      one row per hook; only a sha256 HASH of the secret is stored
 *   kuma_incidents  one row per outage: DOWN opens (or updates), UP closes with a duration
 *
 * Every transition (down, up) emits an AEE envelope (quox.kuma.alert.down / .up), a LUCID state
 * event and ONE notification through the collector's inbox mint (the existing alert fan-out).
 * A monitor that transitions more than FLAP_MAX times inside FLAP_WINDOW_MS posts a single
 * "flapping" notice instead of one per transition; the envelope + incident row still record each.
 *
 * Nothing here ever returns, logs or emits the secret or the raw request body.
 */

'use strict';

const crypto = require('crypto');

const FLAP_WINDOW_MS = 10 * 60 * 1000;
const FLAP_MAX = 3;
const SECRET_HEADER = 'x-quox-kuma-secret';
const MAX_INCIDENT_LIMIT = 200;
const DEFAULT_INCIDENT_LIMIT = 50;
const HOOK_RATE_PER_MIN = 120;
const BAD_AUTH_PER_MIN = 20;

let _db = null;
let _audit = () => {};
let _notify = null;
let _lucid = null;
let _now = () => Date.now();
let _diagnoser = null; // NQ-KUMA P5: async (orgId, incidentId) => void; wired by server.js, absent in unit tests
const _pending = new Set();
let _wazuhContexter = null; // WAZ P7: async (orgId, incidentRow) => Wazuh picture (lib/wazuhContext.js); wired by server.js

function setDiagnoser(fn) { _diagnoser = typeof fn === 'function' ? fn : null; }
/** WAZ P7: attach the Wazuh picture for the host when an outage opens. Best effort, background, never blocks Kuma. */
function setWazuhContexter(fn) { _wazuhContexter = typeof fn === 'function' ? fn : null; }
/** Test hook: resolves when every scheduled background diagnosis has settled. */
async function _drainDiagnoses() { while (_pending.size) await Promise.allSettled([..._pending]); }

function setDb(db) { _db = db; }
function setAuditFn(fn) { if (typeof fn === 'function') _audit = fn; }
function setNotifyFn(fn) { _notify = typeof fn === 'function' ? fn : null; }
function setLucid(l) { _lucid = l || null; }
function setClock(fn) { _now = typeof fn === 'function' ? fn : () => Date.now(); }

function initKumaAlertsStore(db) {
  _db = db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS kuma_hooks (
      org_id TEXT NOT NULL,
      hook_id TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL,
      label TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_kuma_hooks_org ON kuma_hooks(org_id);

    CREATE TABLE IF NOT EXISTS kuma_incidents (
      org_id TEXT NOT NULL,
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL,
      monitor_name TEXT,
      target TEXT,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      last_status INTEGER NOT NULL,
      last_msg TEXT,
      events INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_kuma_incidents_org ON kuma_incidents(org_id, opened_at DESC);
    CREATE INDEX IF NOT EXISTS idx_kuma_incidents_open ON kuma_incidents(org_id, monitor_id, closed_at);

    CREATE TABLE IF NOT EXISTS kuma_diagnoses (
      org_id TEXT NOT NULL,
      incident_id TEXT NOT NULL,
      verdict TEXT NOT NULL,
      summary TEXT NOT NULL,
      checks_json TEXT NOT NULL,
      inside_status TEXT,
      inside_host TEXT,
      trigger TEXT,
      runs INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      PRIMARY KEY (org_id, incident_id)
    );
  `);
  // NQ-KUMA P5: what kind of monitor it was (and its keyword) so a diagnosis can check the right thing.
  const cols = db.prepare('PRAGMA table_info(kuma_incidents)').all().map((c) => c.name);
  if (!cols.includes('monitor_type')) db.exec('ALTER TABLE kuma_incidents ADD COLUMN monitor_type TEXT');
  if (!cols.includes('keyword')) db.exec('ALTER TABLE kuma_incidents ADD COLUMN keyword TEXT');
  // Why a closed incident closed. NULL = recovered (UP heartbeat); 'monitor_deleted' = its monitor was removed from Kuma.
  if (!cols.includes('close_reason')) db.exec('ALTER TABLE kuma_incidents ADD COLUMN close_reason TEXT');
  // WAZ P7: the Wazuh picture for the monitor's host, attached when the outage opened (JSON; NULL = not checked).
  if (!cols.includes('wazuh_context')) db.exec('ALTER TABLE kuma_incidents ADD COLUMN wazuh_context TEXT');
}

function requireDb() {
  if (!_db) { const e = new Error('kuma alerts store not initialised'); e.code = 'store_unavailable'; throw e; }
  return _db;
}

const clip = (v, n) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n));
const hashSecret = (secret) => crypto.createHash('sha256').update(String(secret), 'utf8').digest('hex');

// ---------------------------------------------------------------------------
// Hook management
// ---------------------------------------------------------------------------

function createHook(orgId, { label, createdBy } = {}) {
  const db = requireDb();
  if (!orgId) throw new Error('orgId required');
  const hookId = `kh_${crypto.randomBytes(8).toString('hex')}`;
  const secret = `kks_${crypto.randomBytes(24).toString('base64url')}`;
  const createdAt = new Date(_now()).toISOString();
  db.prepare('INSERT INTO kuma_hooks (org_id, hook_id, secret_hash, label, created_by, created_at) VALUES (?,?,?,?,?,?)')
    .run(orgId, hookId, hashSecret(secret), clip(label, 80) || null, clip(createdBy, 120) || null, createdAt);
  // The secret leaves this function exactly once, to the caller that shows it to the human.
  return { hookId, secret, path: `/api/v1/kuma/hooks/${hookId}`, created_at: createdAt, label: clip(label, 80) || null };
}

function listHooks(orgId) {
  const rows = requireDb().prepare('SELECT hook_id, label, created_by, created_at, last_used_at FROM kuma_hooks WHERE org_id = ? ORDER BY created_at DESC').all(orgId);
  return rows.map((r) => ({ hookId: r.hook_id, label: r.label, created_by: r.created_by, created_at: r.created_at, last_used_at: r.last_used_at, path: `/api/v1/kuma/hooks/${r.hook_id}` }));
}

function deleteHook(orgId, hookId) {
  const r = requireDb().prepare('DELETE FROM kuma_hooks WHERE org_id = ? AND hook_id = ?').run(orgId, String(hookId || ''));
  return r.changes > 0;
}

/**
 * NQ-KUMA-4 (quox#2217): a new secret for an existing hook of this org, plus an undo that puts the previous hash
 * back. Only the hash is stored, so `quox kuma hooks connect` rotates JUST IN TIME (after a human approved) and
 * hands the new secret straight to Kuma. null if the hook is not this org's.
 */
function rotateHookSecretWithUndo(orgId, hookId) {
  const db = requireDb();
  const prev = db.prepare('SELECT secret_hash FROM kuma_hooks WHERE org_id = ? AND hook_id = ?').get(orgId, String(hookId || ''));
  if (!prev) return null;
  const secret = `kks_${crypto.randomBytes(24).toString('base64url')}`;
  const r = db.prepare('UPDATE kuma_hooks SET secret_hash = ? WHERE org_id = ? AND hook_id = ?').run(hashSecret(secret), orgId, String(hookId));
  if (!r.changes) return null;
  const undo = () => { db.prepare('UPDATE kuma_hooks SET secret_hash = ? WHERE org_id = ? AND hook_id = ?').run(prev.secret_hash, orgId, String(hookId)); };
  return { hookId: String(hookId), secret, undo };
}

/** Timing-safe check of a presented secret against the stored hash. Returns { orgId } or null. */
function verifyHook(hookId, presented) {
  const db = requireDb();
  const row = typeof hookId === 'string' && hookId.length <= 64
    ? db.prepare('SELECT org_id, secret_hash FROM kuma_hooks WHERE hook_id = ?').get(hookId)
    : null;
  // Always hash + compare so an unknown hook costs the same as a wrong secret.
  const presentedHash = Buffer.from(hashSecret(typeof presented === 'string' ? presented : ''), 'hex');
  const stored = Buffer.from(row ? row.secret_hash : '0'.repeat(64), 'hex');
  const equal = presentedHash.length === stored.length && crypto.timingSafeEqual(presentedHash, stored);
  if (!row || !equal || typeof presented !== 'string' || !presented) return null;
  try { db.prepare('UPDATE kuma_hooks SET last_used_at = ? WHERE hook_id = ?').run(new Date(_now()).toISOString(), hookId); } catch { /* bookkeeping only */ }
  return { orgId: row.org_id };
}

// ---------------------------------------------------------------------------
// Payload shape
// ---------------------------------------------------------------------------

/**
 * Returns { ok:true, test:true } for Kuma's "Test" button (no heartbeat/monitor),
 * { ok:true, event } for a real heartbeat, { ok:false } for anything else.
 */
function parsePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false };
  const { heartbeat, monitor } = body;
  const hbNull = heartbeat === null || heartbeat === undefined;
  const monNull = monitor === null || monitor === undefined;
  // Kuma's Test button sends heartbeat:null, monitor:null explicitly; a body with neither key is junk.
  if (hbNull && monNull) return heartbeat === null && monitor === null && typeof body.msg === 'string' ? { ok: true, test: true } : { ok: false };
  if (hbNull || monNull) return { ok: false };
  if (typeof heartbeat !== 'object' || Array.isArray(heartbeat) || typeof monitor !== 'object' || Array.isArray(monitor)) return { ok: false };
  const status = heartbeat.status;
  if (!Number.isInteger(status) || status < 0 || status > 3) return { ok: false };
  const rawId = heartbeat.monitorID != null ? heartbeat.monitorID : monitor.id;
  if (!(Number.isInteger(rawId) && rawId >= 0) && !(typeof rawId === 'string' && /^\d{1,12}$/.test(rawId))) return { ok: false };
  const host = clip(monitor.hostname, 120);
  const target = clip(monitor.url, 200) || (host ? `${host}${monitor.port ? `:${Number(monitor.port) || ''}` : ''}` : '');
  return {
    ok: true,
    event: {
      status,
      monitorId: String(rawId),
      monitorName: clip(monitor.name, 120) || `monitor ${rawId}`,
      target: target.replace(/\/\/[^/@\s]*@/, '//'), // never keep userinfo from a URL
      msg: clip(heartbeat.msg || body.msg, 300),
      monitorType: clip(monitor.type, 20),
      keyword: clip(monitor.keyword, 200),
    },
  };
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

const flapState = new Map(); // `${org}:${monitor}` -> { times:[ms], flapping:boolean }

function noteTransition(orgId, monitorId) {
  const key = `${orgId}:${monitorId}`;
  const now = _now();
  const st = flapState.get(key) || { times: [], flapping: false };
  st.times = st.times.filter((t) => now - t < FLAP_WINDOW_MS);
  st.times.push(now);
  const flappingNow = st.times.length > FLAP_MAX;
  const startedFlapping = flappingNow && !st.flapping;
  st.flapping = flappingNow;
  flapState.set(key, st);
  if (flapState.size > 5000) { for (const k of flapState.keys()) { flapState.delete(k); break; } }
  return { flapping: flappingNow, startedFlapping, count: st.times.length };
}

function emitEnvelope(orgId, hookId, kind, inc, extra = {}) {
  try {
    _audit({
      v: '1',
      ts: new Date(_now()).toISOString(),
      type: 'event',
      from: `hook.kuma.${hookId}`,
      to: 'audit.kuma',
      intent: `quox.kuma.alert.${kind}`,
      corr: `KUMA_ALERT_${kind.toUpperCase()}_${inc.id}_${_now()}`,
      reply_to: null,
      payload: {
        org_id: orgId,
        incident_id: inc.id,
        monitor_id: inc.monitor_id,
        monitor_name: inc.monitor_name,
        target: inc.target,
        msg: inc.last_msg,
        ...extra,
      },
      priority: kind === 'down' ? 'high' : 'normal',
      org_id: orgId,
    });
  } catch (err) {
    console.error('[kuma-alerts] envelope emit failed:', err && err.message);
  }
}

function emitLucid(orgId, phase, inc, extra = {}) {
  try {
    const l = _lucid || require('../lucid/emit.js');
    l.kumaAlertEvent(orgId, { phase, incidentId: inc.id, monitorName: inc.monitor_name, target: inc.target, msg: inc.last_msg, ...extra });
  } catch (err) {
    console.error('[kuma-alerts] LUCID emit failed:', err && err.message);
  }
}

async function notify(orgId, kind, inc, extra = {}) {
  const fn = _notify || require('../inboxMint.js').mintInboxItem;
  const who = inc.monitor_name;
  let title; let body;
  if (kind === 'down') {
    title = `${who} is down${inc.last_msg ? `: ${inc.last_msg}` : ''}`;
    body = `Uptime Kuma reports **${who}** is down${inc.target ? ` (${inc.target})` : ''}.${inc.last_msg ? `\n\n> ${inc.last_msg}` : ''}`;
  } else if (kind === 'diagnosis') {
    title = `${extra.summary}`;
    body = `VIGIL looked into **${who}**${inc.target ? ` (${inc.target})` : ''}.\n\n**${extra.summary}**\n\nVerdict: \`${extra.verdict}\`. Checks run: ${extra.checkNames.join(', ')}.${extra.insideNote ? `\n\n${extra.insideNote}` : ''}\n\nFull detail: \`quox kuma diagnose ${inc.id}\``;
  } else if (kind === 'up') {
    title = `${who} is back up after ${extra.duration}`;
    body = `Uptime Kuma reports **${who}** recovered after ${extra.duration}.`;
  } else {
    title = `${who} is flapping`;
    body = `**${who}** has changed state ${extra.count} times in the last 10 minutes. Individual up/down alerts for it are paused until it settles; the incident log still records every change (\`quox kuma incidents\`).`;
  }
  try {
    const r = await fn({
      orgId, title, bodyMd: body, kind: 'incident', priority: kind === 'up' ? 'normal' : 'high',
      aeeCorrelationId: inc.id,
      payload: { type: `kuma_alert_${kind}`, incident_id: inc.id, monitor_id: inc.monitor_id, monitor_name: inc.monitor_name },
    });
    if (r && r.ok === false) console.warn('[kuma-alerts] notification failed (incident still recorded):', r.error);
    return r;
  } catch (err) {
    console.warn('[kuma-alerts] notification threw (incident still recorded):', err && err.message);
    return { ok: false, error: err && err.message };
  }
}

/**
 * Apply one verified heartbeat for `orgId`. Returns { transition: 'down'|'up'|null, flapping, incident? }.
 */
async function applyEvent(orgId, hookId, ev) {
  const db = requireDb();
  const nowIso = new Date(_now()).toISOString();
  const open = db.prepare('SELECT * FROM kuma_incidents WHERE org_id = ? AND monitor_id = ? AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1').get(orgId, ev.monitorId);

  if (ev.status === 0) {
    if (open) {
      db.prepare('UPDATE kuma_incidents SET last_status = 0, last_msg = ?, events = events + 1, monitor_name = ?, target = ?, monitor_type = ?, keyword = ? WHERE org_id = ? AND id = ?')
        .run(ev.msg, ev.monitorName, ev.target, ev.monitorType || null, ev.keyword || null, orgId, open.id);
      return { transition: null, incident: open.id };
    }
    const id = `KINC_${_now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    db.prepare('INSERT INTO kuma_incidents (org_id, id, monitor_id, monitor_name, target, opened_at, closed_at, last_status, last_msg, events, monitor_type, keyword) VALUES (?,?,?,?,?,?,NULL,0,?,1,?,?)')
      .run(orgId, id, ev.monitorId, ev.monitorName, ev.target, nowIso, ev.msg, ev.monitorType || null, ev.keyword || null);
    const inc = { id, monitor_id: ev.monitorId, monitor_name: ev.monitorName, target: ev.target, last_msg: ev.msg };
    const flap = noteTransition(orgId, ev.monitorId);
    emitEnvelope(orgId, hookId, 'down', inc, { flapping: flap.flapping });
    emitLucid(orgId, flap.flapping ? 'flapping' : 'down', inc, { count: flap.count });
    if (!flap.flapping) await notify(orgId, 'down', inc);
    else if (flap.startedFlapping) await notify(orgId, 'flapping', inc, { count: flap.count });
    if (!flap.flapping) scheduleDiagnosis(orgId, id);
    scheduleWazuhContext(orgId, id);
    return { transition: 'down', flapping: flap.flapping, incident: id };
  }

  if (ev.status === 1) {
    if (!open) return { transition: null, incident: null };
    const durMs = Math.max(0, _now() - Date.parse(open.opened_at));
    db.prepare('UPDATE kuma_incidents SET closed_at = ?, last_status = 1, last_msg = ?, events = events + 1 WHERE org_id = ? AND id = ?')
      .run(nowIso, ev.msg, orgId, open.id);
    const inc = { id: open.id, monitor_id: open.monitor_id, monitor_name: ev.monitorName || open.monitor_name, target: ev.target || open.target, last_msg: ev.msg };
    const duration = fmtDuration(durMs);
    const flap = noteTransition(orgId, ev.monitorId);
    emitEnvelope(orgId, hookId, 'up', inc, { duration_s: Math.round(durMs / 1000), flapping: flap.flapping });
    emitLucid(orgId, flap.flapping ? 'flapping' : 'up', inc, { duration, count: flap.count });
    if (!flap.flapping) await notify(orgId, 'up', inc, { duration });
    else if (flap.startedFlapping) await notify(orgId, 'flapping', inc, { count: flap.count });
    return { transition: 'up', flapping: flap.flapping, incident: open.id, duration_s: Math.round(durMs / 1000) };
  }

  // pending / maintenance: only update an existing open incident's last_status.
  if (open) {
    db.prepare('UPDATE kuma_incidents SET last_status = ?, last_msg = ?, events = events + 1 WHERE org_id = ? AND id = ?').run(ev.status, ev.msg, orgId, open.id);
  }
  return { transition: null, incident: open ? open.id : null };
}

/** NQ-KUMA P5: fire-and-forget; the hook response never waits on a diagnosis, and a failure is logged, never thrown. */
function scheduleDiagnosis(orgId, incidentId) {
  if (!_diagnoser) return;
  const p = Promise.resolve().then(() => _diagnoser(orgId, incidentId)).catch((err) => {
    console.error('[kuma-alerts] auto diagnosis failed:', err && err.message);
  }).finally(() => { _pending.delete(p); });
  _pending.add(p);
}

/**
 * WAZ P7: fire-and-forget like the diagnosis. The contexter's answer (or `unavailable` when it throws) is stored on
 * the incident and witnessed as quox.kuma.alert.wazuh_context (status + counts only). Never throws into the Kuma path.
 */
function scheduleWazuhContext(orgId, incidentId) {
  if (!_wazuhContexter) return;
  const p = Promise.resolve().then(async () => {
    const row = getIncident(orgId, incidentId);
    if (!row) return;
    let pic;
    try {
      pic = await _wazuhContexter(orgId, row);
      if (!pic || typeof pic !== 'object') pic = { status: 'unavailable', reason: 'no answer', summary: 'Wazuh: unavailable (no answer)' };
    } catch (err) {
      pic = { status: 'unavailable', reason: clip(err && err.message, 160), summary: `Wazuh: unavailable (${clip(err && err.message, 120)})` };
    }
    recordWazuhContext(orgId, incidentId, pic);
  }).catch((err) => {
    console.error('[kuma-alerts] Wazuh context failed:', err && err.message);
  }).finally(() => { _pending.delete(p); });
  _pending.add(p);
}

function recordWazuhContext(orgId, incidentId, pic) {
  const json = JSON.stringify(pic).slice(0, 6000);
  let stored = pic;
  try { JSON.parse(json); } catch { stored = { status: pic.status, summary: clip(pic.summary, 400) }; }
  requireDb().prepare('UPDATE kuma_incidents SET wazuh_context = ? WHERE org_id = ? AND id = ?').run(JSON.stringify(stored), orgId, String(incidentId));
  try {
    const inc = pic.incidents && pic.incidents.status === 'ok' ? pic.incidents : null;
    _audit({
      v: '1', ts: new Date(_now()).toISOString(), type: 'event', from: 'agent.beacon', to: 'audit.kuma', intent: 'quox.kuma.alert.wazuh_context',
      corr: `KUMA_WAZUH_CTX_${incidentId}_${_now()}`, reply_to: null,
      payload: { org_id: orgId, incident_id: incidentId, status: pic.status || null, agent_status: pic.agent && pic.agent.match ? pic.agent.match.status : null, open_wazuh_incidents: inc ? (inc.total ?? (inc.open || []).length) : null },
      priority: 'normal', org_id: orgId,
    });
  } catch (err) { console.error('[kuma-alerts] Wazuh context envelope failed:', err && err.message); }
}

function parseWazuhContext(s) {
  if (!s) return null;
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

function getIncident(orgId, incidentId) {
  const r = requireDb().prepare('SELECT * FROM kuma_incidents WHERE org_id = ? AND id = ?').get(orgId, String(incidentId || ''));
  return r || null;
}

/** Newest open incident for a monitor, else the newest of any state. */
function findIncidentForMonitor(orgId, monitorId) {
  const db = requireDb();
  const id = String(monitorId == null ? '' : monitorId);
  return db.prepare('SELECT * FROM kuma_incidents WHERE org_id = ? AND monitor_id = ? ORDER BY (closed_at IS NULL) DESC, opened_at DESC LIMIT 1').get(orgId, id) || null;
}

function shapeDiagnosis(r) {
  if (!r) return null;
  let checks = [];
  try { checks = JSON.parse(r.checks_json); } catch { checks = []; }
  return { verdict: r.verdict, summary: r.summary, checks, inside: { status: r.inside_status, host: r.inside_host }, trigger: r.trigger, runs: r.runs, created_at: r.created_at };
}

function getDiagnosis(orgId, incidentId) {
  return shapeDiagnosis(requireDb().prepare('SELECT * FROM kuma_diagnoses WHERE org_id = ? AND incident_id = ?').get(orgId, String(incidentId || '')));
}

/**
 * Store a diagnosis and fan it out: AEE envelope quox.kuma.diagnose (verdict + check NAMES only, never raw
 * output), a LUCID update on the incident's subject, and, for the automatic run only, ONE follow-up
 * notification carrying the plain summary. A manual run answers the caller and does not re-notify.
 */
async function recordDiagnosis(orgId, incidentId, diag, { trigger = 'manual' } = {}) {
  const db = requireDb();
  const inc = getIncident(orgId, incidentId);
  if (!inc) { const e = new Error('incident not found'); e.code = 'not_found'; throw e; }
  const nowIso = new Date(_now()).toISOString();
  db.prepare(`INSERT INTO kuma_diagnoses (org_id, incident_id, verdict, summary, checks_json, inside_status, inside_host, trigger, runs, created_at)
    VALUES (?,?,?,?,?,?,?,?,1,?)
    ON CONFLICT(org_id, incident_id) DO UPDATE SET verdict = excluded.verdict, summary = excluded.summary, checks_json = excluded.checks_json,
      inside_status = excluded.inside_status, inside_host = excluded.inside_host, trigger = excluded.trigger, runs = runs + 1, created_at = excluded.created_at`)
    .run(orgId, inc.id, diag.verdict, diag.summary, JSON.stringify(diag.checks), diag.inside.status, diag.inside.host || null, trigger, nowIso);
  const shaped = { id: inc.id, monitor_id: inc.monitor_id, monitor_name: inc.monitor_name, target: inc.target, last_msg: inc.last_msg };
  const checkNames = diag.checks.map((c) => c.name);
  try {
    _audit({
      v: '1', ts: nowIso, type: 'event', from: 'agent.beacon', to: 'audit.kuma', intent: 'quox.kuma.diagnose',
      corr: `KUMA_DIAGNOSE_${inc.id}_${_now()}`, reply_to: null,
      payload: { org_id: orgId, incident_id: inc.id, monitor_id: inc.monitor_id, verdict: diag.verdict, checks: checkNames, inside: diag.inside.status, trigger },
      priority: 'normal', org_id: orgId,
    });
  } catch (err) { console.error('[kuma-alerts] diagnose envelope failed:', err && err.message); }
  if (!inc.closed_at) emitLucid(orgId, 'diagnosed', shaped, { diagnosis: diag.summary, verdict: diag.verdict });
  if (trigger === 'auto') {
    const insideNote = diag.inside.status === 'needs_approval' ? 'Inside checks on the host need a human approval, so this is an outside-in diagnosis only.' : '';
    await notify(orgId, 'diagnosis', shaped, { summary: diag.summary, verdict: diag.verdict, checkNames, insideNote });
  }
  return { incident_id: inc.id, ...getDiagnosis(orgId, inc.id) };
}

const CLOSE_MONITOR_DELETED = 'monitor_deleted';

/**
 * Close every open incident of a monitor that no longer exists. No recovery is claimed: closed_at is set,
 * close_reason is 'monitor_deleted', and duration_s stays null. One AEE envelope quox.kuma.alert.closed per incident.
 * @returns {number} incidents closed
 */
function closeIncidentsForDeletedMonitor(orgId, monitorId, { reason = CLOSE_MONITOR_DELETED } = {}) {
  const db = requireDb();
  const rows = db.prepare('SELECT * FROM kuma_incidents WHERE org_id = ? AND monitor_id = ? AND closed_at IS NULL').all(orgId, String(monitorId));
  const nowIso = new Date(_now()).toISOString();
  for (const r of rows) {
    db.prepare('UPDATE kuma_incidents SET closed_at = ?, close_reason = ? WHERE org_id = ? AND id = ? AND closed_at IS NULL').run(nowIso, reason, orgId, r.id);
    emitEnvelope(orgId, 'system', 'closed', { id: r.id, monitor_id: r.monitor_id, monitor_name: r.monitor_name, target: r.target, last_msg: r.last_msg }, { reason });
  }
  return rows.length;
}

/**
 * Close open incidents whose monitor is gone from Kuma. Needs the org's vault credential; asks Kuma through the
 * live-status read (30s cached, so a burst of list calls costs one Kuma session). Any error or a non-vault answer
 * closes nothing: an unreachable Kuma must never look like "all monitors deleted".
 * @returns {Promise<number>} incidents closed
 */
async function reconcileOrphanIncidents(orgId, deps = {}) {
  try {
    const db = requireDb();
    const open = db.prepare('SELECT DISTINCT monitor_id FROM kuma_incidents WHERE org_id = ? AND closed_at IS NULL').all(orgId);
    if (!open.length) return 0;
    const live = await require('./kumaLiveStatus').getOrgKumaStatus({ orgId }, { deps });
    if (!live || live.success === false || live.source !== 'vault' || !Array.isArray(live.monitors)) return 0;
    const existing = new Set(live.monitors.map((m) => String(m.id)));
    let closed = 0;
    for (const { monitor_id: mid } of open) {
      if (!existing.has(String(mid))) closed += closeIncidentsForDeletedMonitor(orgId, mid);
    }
    return closed;
  } catch (err) {
    console.warn('[kuma-alerts] orphan incident reconcile failed (nothing closed):', err && err.message);
    return 0;
  }
}

function listIncidents(orgId, { open, limit } = {}) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_INCIDENT_LIMIT, 1), MAX_INCIDENT_LIMIT);
  const where = open ? 'org_id = ? AND closed_at IS NULL' : 'org_id = ?';
  const rows = requireDb().prepare(`SELECT * FROM kuma_incidents WHERE ${where} ORDER BY opened_at DESC LIMIT ?`).all(orgId, lim);
  return rows.map((r) => ({
    id: r.id, monitor_id: r.monitor_id, monitor_name: r.monitor_name, target: r.target,
    opened_at: r.opened_at, closed_at: r.closed_at, open: !r.closed_at,
    close_reason: r.close_reason || null,
    duration_s: r.closed_at && !r.close_reason ? Math.round((Date.parse(r.closed_at) - Date.parse(r.opened_at)) / 1000) : null,
    last_status: r.last_status, last_msg: r.last_msg, events: r.events,
    monitor_type: r.monitor_type || null, keyword: r.keyword || null,
    diagnosis: (() => { const d = getDiagnosis(orgId, r.id); return d ? { verdict: d.verdict, summary: d.summary, created_at: d.created_at, inside: d.inside.status } : null; })(),
    wazuh: parseWazuhContext(r.wazuh_context),
  }));
}

// ---------------------------------------------------------------------------
// Inbound receiver (unauthenticated route, self-authenticates)
// ---------------------------------------------------------------------------

function makeWindowLimiter(max, windowMs = 60000) {
  const hits = new Map();
  return function hit(key) {
    const now = _now();
    const rec = hits.get(key);
    if (!rec || now - rec.start >= windowMs) {
      hits.set(key, { start: now, n: 1 });
      if (hits.size > 5000) { for (const k of hits.keys()) { hits.delete(k); break; } }
      return true;
    }
    rec.n += 1;
    return rec.n <= max;
  };
}

/** Express handler for POST /api/v1/kuma/hooks/:hookId. Never echoes the body or the secret. */
function createHookReceiver() {
  const perHook = makeWindowLimiter(HOOK_RATE_PER_MIN);
  const badAuth = makeWindowLimiter(BAD_AUTH_PER_MIN);
  return async function kumaHookReceiver(req, res) {
    const hookId = req.params.hookId;
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    if (!perHook(`h:${hookId}`)) return res.status(429).json({ error: 'rate limited' });
    const presented = req.headers[SECRET_HEADER];
    let who = null;
    try { who = verifyHook(hookId, Array.isArray(presented) ? presented[0] : presented); } catch (err) {
      console.error('[kuma-alerts] hook verify failed:', err && err.message);
      return res.status(503).json({ error: 'unavailable' });
    }
    if (!who) {
      if (!badAuth(`i:${ip}`)) return res.status(429).json({ error: 'rate limited' });
      return res.status(401).json({ error: 'unauthorized' });
    }
    const parsed = parsePayload(req.body);
    if (!parsed.ok) return res.status(400).json({ error: 'unrecognised payload' });
    if (parsed.test) return res.status(200).json({ ok: true, test: true });
    try {
      const out = await applyEvent(who.orgId, hookId, parsed.event);
      return res.status(200).json({ ok: true, transition: out.transition, ...(out.flapping ? { flapping: true } : {}) });
    } catch (err) {
      console.error('[kuma-alerts] apply failed:', err && err.message);
      return res.status(500).json({ error: 'could not record event' });
    }
  };
}

/** Body parser for the receiver: small limit, 400 on malformed JSON, 413 on oversize. Mount BEFORE the global parser. */
function hookBodyParser(express) {
  const json = express.json({ limit: '16kb' });
  return function kumaHookBody(req, res, next) {
    json(req, res, (err) => {
      if (!err) return next();
      const status = err.status === 413 || err.type === 'entity.too.large' ? 413 : 400;
      return res.status(status).json({ error: status === 413 ? 'payload too large' : 'unrecognised payload' });
    });
  };
}

function _resetForTests() { flapState.clear(); }

module.exports = {
  initKumaAlertsStore, setDb, setAuditFn, setNotifyFn, setLucid, setClock,
  createHook, listHooks, deleteHook, verifyHook, hashSecret, rotateHookSecretWithUndo,
  parsePayload, applyEvent, listIncidents, closeIncidentsForDeletedMonitor, reconcileOrphanIncidents, CLOSE_MONITOR_DELETED, fmtDuration,
  setDiagnoser, getIncident, findIncidentForMonitor, getDiagnosis, recordDiagnosis, _drainDiagnoses,
  setWazuhContexter, recordWazuhContext,
  createHookReceiver, hookBodyParser,
  FLAP_WINDOW_MS, FLAP_MAX, SECRET_HEADER, _resetForTests,
};
