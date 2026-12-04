/**
 * Dragon jobs: each companion dragon has ONE truthful job, and its caption comes from a real read.
 *   sentinel  WARD state of the last answer's envelope (POST /ward/verify-receipt, the route /proof uses)
 *   cipher    route health: kuma monitors up/down (the `quox kuma` read)
 *   seer      the plan: QuoxPlan focus stream and x of y phases
 *   hyperion  fleet: hosts up of total (the Bastion host read)
 *   drago     open security findings (the engagement store)
 *   lucid     recovery: the last failure this session saw, and whether a later turn completed (no network read)
 * Rules: every read is bounded (timeoutMs); a failed or silent read says "Couldn't check <thing> (<why>)" and never a number;
 * results (failures too) are cached for JOB_TTL_MS so a dragon that appears often does not hammer the server; nothing here
 * polls, run() is only called when the dragon is about to be shown; read-only. Pure apart from the injected reads.
 * A result is { caption, mood } where mood is 'ok' | 'concerned' | null (null = unknown or neutral). The host may pick a
 * concerned scene for 'concerned'; it never celebrates on null.
 */
export const JOB_FOR = Object.freeze({ sentinel: 'ward', cipher: 'routes', seer: 'plan', hyperion: 'fleet', drago: 'findings', lucid: 'recovery' });
export const JOB_TTL_MS = 30000;
export const JOB_TIMEOUT_MS = 6000;
const LABEL = { ward: 'WARD', routes: 'routes', plan: 'plan', fleet: 'fleet', findings: 'findings' };
const READ_FOR = { ward: 'verifyReceipt', routes: 'routes', plan: 'plan', fleet: 'fleet', findings: 'findings' };

const why = (e) => (e?.status ? `HTTP ${e.status}` : /timed out/i.test(e?.message || '') ? 'timed out' : String(e?.message || 'failed').slice(0, 60));
const ago = (ms) => { const m = Math.floor(ms / 60000); return m < 1 ? 'under a minute ago' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`; };
const failed = (job, reason) => ({ caption: `Couldn't check ${LABEL[job]} (${reason}).`, mood: null });

/** Pure: a read's data -> { caption, mood }. */
export function captionFor(job, d) {
  if (job === 'ward') {
    const r = d?.result || {}, seq = r.entry?.seq;
    if (r.status === 'WITNESSED') return { caption: `Last answer witnessed by WARD (seq ${seq}, signed tip).`, mood: 'ok' };
    if (r.status === 'UNTIPPED') return { caption: `Last answer recorded (seq ${seq}) but no signed tip yet.`, mood: null };
    if (r.status === 'NOT_WITNESSED') return { caption: 'Last answer not witnessed yet.', mood: null };
    if (r.status) return { caption: `WARD check failed: ${r.status}${r.reason ? ` ${r.reason}` : ''}.`, mood: 'concerned' };
    return failed('ward', 'no status in the answer');
  }
  if (job === 'routes') {
    if (!d.total) return { caption: 'No monitors to read.', mood: null };
    const stale = d.ageSeconds > 600 ? ` (snapshot ${Math.round(d.ageSeconds / 60)} min old)` : '';
    if (d.down > 0) return { caption: `Routes: ${d.up} of ${d.total} up. Down: ${d.downNames.slice(0, 3).join(', ')}${d.downNames.length > 3 ? ` and ${d.downNames.length - 3} more` : ''}.`, mood: 'concerned' };
    if (d.up < d.total) return { caption: `Routes: ${d.up} of ${d.total} up${stale}.`, mood: null }; // pending, maintenance, unknown: not counted up
    const ping = Number.isFinite(d.avgPing) && !stale ? `, average ${Math.round(d.avgPing)} ms` : '';
    return { caption: `Routes: ${d.up} of ${d.total} up${stale || ping}.`, mood: stale ? null : 'ok' };
  }
  if (job === 'plan') {
    if (!d) return { caption: 'Nothing in focus on the plan.', mood: null };
    if (d.total === 0) return { caption: `Plan: ${d.id} (no phases listed).`, mood: null };
    return { caption: Number.isFinite(d.total) ? `Plan: ${d.id}, ${d.done} of ${d.total} phases.` : `Plan: ${d.id} (phases not read).`, mood: null };
  }
  if (job === 'fleet') {
    if (!d.total) return { caption: 'No hosts to read.', mood: null };
    const bits = ['degraded', 'unhealthy', 'offline', 'unknown'].filter(k => d[k]).map(k => `${d[k]} ${k}`);
    return { caption: `Fleet: ${d.healthy} of ${d.total} hosts up${bits.length ? ` (${bits.join(', ')})` : ''}.`, mood: d.healthy === d.total ? 'ok' : 'concerned' };
  }
  if (job === 'findings') {
    if (!d.open) return { caption: 'No open security findings recorded.', mood: 'ok' };
    return { caption: `Open findings: ${d.open}${d.severe ? ` (${d.severe} critical or high)` : ''}.`, mood: d.severe ? 'concerned' : null };
  }
  return null;
}

/**
 * reads: { verifyReceipt(envelopeId), routes(), plan(), fleet(), findings() }, each resolving to data or throwing (verifyReceipt may
 * resolve { ok:false, error }). context(): { envelopeId } of the last answer. observe(event): the session's own events (lucid).
 */
export function createDragonJobs({ reads = {}, context = () => ({}), now = Date.now, ttlMs = JOB_TTL_MS, timeoutMs = JOB_TIMEOUT_MS } = {}) {
  const cache = new Map(), inflight = new Map();
  let lastFailure = null, recoveredAt = null;
  const keyOf = (job) => (job === 'ward' ? `ward:${context()?.envelopeId || ''}` : job);

  function recovery() {
    if (!lastFailure) return { caption: 'No failures seen in this session.', mood: null };
    const when = ago(now() - lastFailure.at);
    return recoveredAt != null
      ? { caption: `Recovered: ${lastFailure.what} ${when}, a later turn completed.`, mood: 'ok' }
      : { caption: `Last failure: ${lastFailure.what} ${when}, not recovered yet.`, mood: 'concerned' };
  }
  async function fetchOne(job) {
    const read = reads[READ_FOR[job]];
    if (typeof read !== 'function') return null;
    let timer;
    try {
      const arg = job === 'ward' ? context()?.envelopeId : undefined;
      const data = await Promise.race([
        Promise.resolve().then(() => read(arg)),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timed out')), timeoutMs); timer.unref?.(); }),
      ]);
      if (job === 'ward' && data && data.ok === false) return failed(job, data.error || 'failed');
      return captionFor(job, data);
    } catch (e) { return failed(job, why(e)); }
    finally { clearTimeout(timer); }
  }

  return {
    /** Feed the session's events (turn.finished, error): the only input lucid's job has. */
    observe(ev) {
      if (!ev) return;
      if (ev.type === 'error') { lastFailure = { at: now(), what: 'stream error' }; recoveredAt = null; }
      else if (ev.type === 'turn.finished') {
        if (ev.status === 'failed' || ev.status === 'unconfirmed') { lastFailure = { at: now(), what: `turn ${ev.status}` }; recoveredAt = null; }
        else if (ev.status === 'completed' && lastFailure && recoveredAt == null) recoveredAt = now();
      }
    },
    peek(dragonId) {
      const job = JOB_FOR[dragonId];
      if (!job) return null;
      if (job === 'recovery') return recovery();
      const hit = cache.get(keyOf(job));
      return hit && now() - hit.at < ttlMs ? hit.value : null;
    },
    /** The dragon's job result, from cache (30 s) or one bounded read. null = this dragon has no job here. */
    async run(dragonId) {
      const job = JOB_FOR[dragonId];
      if (!job) return null;
      if (job === 'recovery') return recovery();
      if (job === 'ward' && !context()?.envelopeId) return { caption: 'No receipt to check yet: nothing from this session is witnessed.', mood: null };
      const key = keyOf(job), hit = cache.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      if (inflight.has(key)) return inflight.get(key);
      const p = fetchOne(job).then((value) => { if (value) cache.set(key, { at: now(), value }); return value; }).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
