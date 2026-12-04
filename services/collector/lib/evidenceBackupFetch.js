'use strict';
/**
 * DEVFLEET EV-1: the "Last backup" line. The nightly 02:00 Daily Quick Backup is the in-app Keeper backup; its records
 * live in the AUTH service's backups table, served service-to-service (X-Service-Key, same client pattern as
 * qlusterBackupProxy.js):
 *   GET {auth}/api/internal/backups/summary           -> { newest_backup_ts, count }   (ALL orgs)
 *   GET {auth}/api/internal/backups/status?org_id=    -> { health, lastSuccess: { verify_state, ... }, ... }   (caller org)
 * Fails soft and never throws: timeout / non-2xx / unparseable body -> { last: null, error }. The status is checked
 * BEFORE the body is parsed, so an error body is never read as data.
 */
const STALE_HOURS = 26;
const SOURCE = 'auth backups (Keeper)';

function withTimeout(promise, ms, what) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function getJson(fetchImpl, url, key, timeoutMs, what) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  try {
    const r = await withTimeout(fetchImpl(url, { headers: { 'X-Service-Key': key }, signal: ctl ? ctl.signal : undefined }), timeoutMs, what);
    if (!r || r.status < 200 || r.status > 299) throw new Error(`${what} returned HTTP ${r ? r.status : 'no response'}`);
    try { return await withTimeout(r.json(), timeoutMs, what); } catch (e) {
      if (/timed out/.test(e.message)) throw e;
      throw new Error(`${what} returned an unparseable body`);
    }
  } finally { if (ctl) ctl.abort(); }
}

async function fetchBackupStatus({ orgId, fetchImpl = global.fetch, authBaseUrl, serviceKey, timeoutMs = 2000, now = Date.now() } = {}) {
  const base = (authBaseUrl || process.env.AUTH_SERVICE_URL || 'http://auth:3101').replace(/\/$/, '');
  const key = serviceKey || process.env.INTERNAL_SERVICE_KEY || '';
  const fail = (e) => ({ last: null, error: `${(e && e.message) || e}`, source: SOURCE });
  try {
    const statusP = orgId
      ? getJson(fetchImpl, `${base}/api/internal/backups/status?org_id=${encodeURIComponent(orgId)}`, key, timeoutMs, 'auth backups status')
          .then((v) => ({ v }), (e) => ({ e }))
      : Promise.resolve({ v: null });
    const [sum, st] = await Promise.all([getJson(fetchImpl, `${base}/api/internal/backups/summary`, key, timeoutMs, 'auth backups summary'), statusP]);
    if (!sum || typeof sum !== 'object') throw new Error('auth backups summary returned an unusable body');
    if (!sum.newest_backup_ts) return { last: null, error: 'auth has no backup records yet', source: SOURCE };
    const raw = String(sum.newest_backup_ts);
    const tsMs = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z');
    if (!Number.isFinite(tsMs)) throw new Error('auth backups summary returned an unusable newest_backup_ts');
    const s = st.v && typeof st.v === 'object' ? st.v : null;
    const ageHours = Math.round(((now - tsMs) / 3600000) * 10) / 10;
    const out = {
      last: {
        ts: new Date(tsMs).toISOString(),
        status: s && typeof s.health === 'string' ? s.health : null,
        verified: s && s.lastSuccess ? (s.lastSuccess.verify_state ?? null) : null,
        count: Number.isFinite(Number(sum.count)) ? Number(sum.count) : null,
      },
      age_hours: ageHours,
      stale: ageHours > STALE_HOURS,
      source: SOURCE,
      // HYPERION review: the summary (ts, count) spans every org, the health/verify state is the caller's org only.
      scope: { ts: 'all orgs', health: orgId ? 'your org' : null },
    };
    if (s && s.lastFailed) out.last.last_failed = { at: s.lastFailed.completedAt ?? null, error: s.lastFailed.error ?? null };
    if (st.e) out.verify_error = `backup verify state unavailable: ${st.e.message}`;
    return out;
  } catch (e) { return fail(e); }
}

module.exports = { fetchBackupStatus, STALE_HOURS };
