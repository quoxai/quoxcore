/**
 * The reads behind the dragon jobs (lib/dragon/jobs.js). Each is the same call a `quox` verb already makes, read-only,
 * bounded, retries off. The CLI client throws on a non-2xx, so a throw is the failure and a returned body is checked for the
 * error shapes some routes use with a 200 (success:false). Nothing here turns an error into a count.
 */
import { resolveEndpoint } from '../api/endpoints.js';
import { healthOf } from './objects/fleet.js';

const TIMEOUT = 5000;
const STATE = { 1: 'up', 0: 'down', 2: 'pending', 3: 'maintenance' };
const kumaState = (m) => (m && typeof m.state === 'string' ? m.state : m && Object.hasOwn(STATE, m.status) ? STATE[m.status] : 'unknown'); // same mapping as `quox kuma`
const whyOf = (e) => (e?.status ? `HTTP ${e.status}` : /timed out/i.test(e?.message || '') ? 'timed out' : e?.message || 'failed');

export function createDragonReads({ client }) {
  const get = (name, params, query) => { const ep = resolveEndpoint(name, params); return client.get(ep.path, { service: ep.service, query, retries: 0, timeout: TIMEOUT }); };
  return {
    /** WARD inclusion receipt of one envelope (POST /ward/verify-receipt, the route /proof uses). -> { ok, result } | { ok:false, error } */
    async verifyReceipt(envelopeId) {
      try {
        const d = await client.post('/ward/verify-receipt', { service: 'collector', body: { source_id: envelopeId, source_kind: 'AEE' }, retries: 0, timeout: TIMEOUT });
        return { ok: true, result: d?.result || d };
      } catch (e) { return { ok: false, error: whyOf(e) }; }
    },
    /** `quox kuma` live read -> { up, down, total, avgPing, downNames, ageSeconds } */
    async routes() {
      const d = await get('mon.kuma.live.get');
      if (d?.success === false) throw new Error(`kuma returned an error body: ${d.error || 'no detail'}`);
      if (!Array.isArray(d?.monitors)) throw new Error('kuma answered with no monitors list');
      const ms = d.monitors;
      const up = ms.filter(m => kumaState(m) === 'up'), down = ms.filter(m => kumaState(m) === 'down');
      const pings = up.filter(m => m.ping != null).map(m => Number(m.ping)).filter(Number.isFinite); // a null ping is no measurement, not 0 ms
      return { up: up.length, down: down.length, total: ms.length, avgPing: pings.length ? pings.reduce((a, b) => a + b, 0) / pings.length : null, downNames: down.map(m => m.name || `monitor ${m.id}`), ageSeconds: Number.isFinite(d.ageSeconds) ? d.ageSeconds : null };
    },
    /** `quox plan focus` -> { id, done, total } of the first focus stream; null when nothing is in focus or there is no roadmap. */
    async plan() {
      const rms = (await get('quoxplan.roadmaps.list'))?.roadmaps;
      if (!Array.isArray(rms)) throw new Error('quoxplan answered with no roadmaps list');
      if (!rms.length) return null;
      const streams = (await get('quoxplan.roadmap.streams.list', { roadmapId: rms[0].id }, { lens: 'focus' }))?.streams;
      if (!Array.isArray(streams)) throw new Error('quoxplan answered with no streams list');
      if (!streams.length) return null;
      // The first few focus streams, in the server's order: the first one that has phases gives "x of y". A stream with none (a meta
      // stream) or whose phases could not be read is only named, never given a made-up count.
      const top = streams.slice(0, 3);
      const details = await Promise.allSettled(top.map(t => get('quoxplan.stream.get', { id: t.id })));
      const rows = top.map((t, i) => {
        const phases = details[i].status === 'fulfilled' && Array.isArray(details[i].value?.phases) ? details[i].value.phases : null;
        return phases ? { id: t.id, done: phases.filter(p => p.done_at || /^(done|complete)/i.test(String(p.status || ''))).length, total: phases.length } : { id: t.id, done: null, total: null };
      });
      return rows.find(r => r.total > 0) || rows[0];
    },
    /** `quox fleet hosts` rows bucketed by health. */
    async fleet() {
      const d = await get('v1.fleet.hosts.list');
      const hosts = Array.isArray(d) ? d : d?.hosts;
      if (!Array.isArray(hosts)) throw new Error('unexpected fleet response');
      const c = { total: hosts.length, healthy: 0, degraded: 0, unhealthy: 0, offline: 0, unknown: 0 };
      for (const h of hosts) c[healthOf(h)]++;
      return c;
    },
    /** The org's open security findings (engagement store). */
    async findings() {
      const d = await get('engagement.findings.open', {});
      if (!Array.isArray(d?.findings)) throw new Error('unexpected findings response');
      return { open: d.findings.length, severe: d.findings.filter(f => /^(critical|high)$/i.test(String(f.severity || ''))).length };
    },
  };
}
