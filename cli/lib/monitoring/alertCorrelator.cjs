/**
 * Alert correlator (VIGIL, tier-b plan 2 "Incident correlation", P1). PURE: no DB, no network, no inbox.
 * Nothing in production calls this yet; P2 installs it behind the notify seams (see alertCorrelator.md).
 *
 * Input: a stream of alert events
 *   { source, source_ref, org_id, at, severity, state: 'down'|'up', infra: { ip, host, apex, cert, proxy, fleet_host, dns } }
 * (each infra value a string or an array of strings; state defaults to 'down').
 *
 * Grouping: a down event joins an OPEN outage of the SAME org when both hold:
 *   - it arrives within window W of that outage's last member (W-1s joins, W+1s does not)
 *   - it shares at least one infra key with the outage's members.
 * Inside the window with no shared key it opens its own outage, and both sides list each other as
 * `coincident` (shown, never merged).
 *
 * Notifications: the first member holds a settle window S, then ONE `notify` names every member that
 * joined. Later members update the outage only. ONE `resolved` when the last member recovers. An outage
 * that fully recovers inside the settle window sends nothing (status resolved, quiet). Severity is the
 * max of the members and only rises. Flapping is kept per monitor, with the same rule as kumaAlerts.js
 * (more than flapMax transitions inside flapWindowS): the flapping monitor gets ONE `flapping` notice,
 * stays a member of its outage, and the outage's `resolved` waits until it has settled.
 *
 * `before` counts what today's per-monitor alerting would send for the same events (one per down/up
 * transition, kumaAlerts' flap rule; diagnosis follow-ups not counted); `after` counts what this sends.
 *
 * The clock is injectable (`now`), so tests and `quox monitoring incidents simulate` replay history.
 */

'use strict';

const DEFAULTS = Object.freeze({ windowS: 300, settleS: 60, flapWindowS: 600, flapMax: 3 });

// Most specific first: the key named as a member's matched_key when it shares more than one.
const KEY_KINDS = ['ip', 'fleet_host', 'proxy', 'cert', 'host', 'dns', 'apex'];
const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'];
const SEVERITY_ALIAS = { normal: 'medium', warn: 'medium', warning: 'medium', fault: 'high', error: 'high', urgent: 'critical' };

function sevRank(s) {
  const v = String(s || '').trim().toLowerCase();
  const name = SEVERITY_ALIAS[v] || v;
  const i = SEVERITIES.indexOf(name);
  return i === -1 ? SEVERITIES.indexOf('high') : i;
}
const sevName = (r) => SEVERITIES[r];

/** infra object -> Set of `kind:value` keys (lowercased, trimmed, empties and unknown kinds dropped). */
function infraKeys(infra) {
  const out = new Set();
  if (!infra || typeof infra !== 'object') return out;
  for (const kind of KEY_KINDS) {
    const raw = infra[kind];
    const vals = Array.isArray(raw) ? raw : [raw];
    for (const v of vals) {
      if (v === null || v === undefined) continue;
      const s = String(v).trim().toLowerCase();
      if (s) out.add(`${kind}:${s}`);
    }
  }
  return out;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const isIp = (h) => IPV4.test(h) || h.includes(':');
// Two-label public suffixes, so a.example.co.uk has apex example.co.uk. Not the full PSL; enough for grouping.
const TWO_LABEL_SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'com.au', 'net.au', 'org.au',
  'co.nz', 'org.nz', 'co.jp', 'co.za', 'com.br', 'com.cn', 'com.mx', 'co.in', 'com.sg', 'com.tr']);

/** Registrable domain of a host name, or null for an IP or a single-label name. */
function apexOf(host) {
  const h = String(host || '').trim().toLowerCase().replace(/\.$/, '');
  if (!h || isIp(h)) return null;
  const labels = h.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const last2 = labels.slice(-2).join('.');
  if (TWO_LABEL_SUFFIXES.has(last2)) return labels.length >= 3 ? labels.slice(-3).join('.') : null;
  return last2;
}

function hostFromMonitor(monitor) {
  const m = monitor || {};
  const fromUrl = (u) => {
    try { return new URL(u).hostname; } catch { return ''; }
  };
  let host = '';
  if (m.url && /^[a-z][a-z0-9+.-]*:\/\//i.test(m.url)) host = fromUrl(m.url);
  if (!host && m.hostname) host = String(m.hostname);
  if (!host && m.target) {
    const t = String(m.target);
    host = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? fromUrl(t) : t.replace(/:\d+$/, '');
  }
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/**
 * Infra for a Kuma monitor (or a kuma_incidents row with `target`): host, apex, and the A records from the
 * INJECTED async resolver `resolveA(host) -> string[]` (no resolver, no ip). A failed lookup is recorded as
 * dns_error, never thrown. `cache` (a Map) memoises lookups per host. `inside_host` (kuma_diagnoses) becomes fleet_host.
 */
async function infraFromKumaMonitor(monitor, { resolveA, cache } = {}) {
  const host = hostFromMonitor(monitor);
  const out = {};
  if (!host) return out;
  out.host = host;
  if (isIp(host)) {
    out.ip = [host];
  } else {
    const apex = apexOf(host);
    if (apex) out.apex = apex;
    if (typeof resolveA === 'function') {
      let p = cache && cache.get(host);
      if (!p) {
        p = Promise.resolve().then(() => resolveA(host)).then(
          (ips) => ({ ip: [...new Set((Array.isArray(ips) ? ips : []).map((x) => String(x).trim()).filter(Boolean))].sort() }),
          (err) => ({ error: String((err && err.message) || err || 'lookup failed').slice(0, 120) }),
        );
        if (cache) cache.set(host, p);
      }
      const r = await p;
      if (r.error) out.dns_error = r.error;
      else if (r.ip.length) out.ip = r.ip;
    }
  }
  if (monitor && monitor.inside_host) out.fleet_host = String(monitor.inside_host);
  return out;
}

function toMs(at, fallback) {
  if (typeof at === 'number' && Number.isFinite(at)) return at;
  const t = Date.parse(at);
  return Number.isFinite(t) ? t : fallback;
}
const iso = (ms) => new Date(ms).toISOString();

/**
 * A stateful correlator. `now()` is the clock tick() reads; ingest() times an event by its own `at`
 * (falling back to now()). `onNotify(n)` receives each notification; they are also kept in `notifications`.
 */
function createCorrelator(opts = {}) {
  const windowMs = (opts.windowS ?? DEFAULTS.windowS) * 1000;
  const settleMs = (opts.settleS ?? DEFAULTS.settleS) * 1000;
  const flapWindowMs = (opts.flapWindowS ?? DEFAULTS.flapWindowS) * 1000;
  const flapMax = opts.flapMax ?? DEFAULTS.flapMax;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const onNotify = typeof opts.onNotify === 'function' ? opts.onNotify : null;

  const outages = []; // in open order
  const byMember = new Map(); // org \0 source \0 ref -> open outage
  const lastState = new Map(); // org \0 source \0 ref -> 'down'|'up'
  const flap = new Map(); // org \0 source \0 ref -> { times, flapping }
  const notifications = [];
  let seq = 0;
  let before = 0;
  let rejected = 0;

  const mkey = (ev) => `${ev.org_id}\u0000${ev.source}\u0000${ev.source_ref}`;

  function noteTransition(k, t) {
    const st = flap.get(k) || { times: [], flapping: false };
    st.times = st.times.filter((x) => t - x < flapWindowMs);
    st.times.push(t);
    const flappingNow = st.times.length > flapMax;
    const started = flappingNow && !st.flapping;
    st.flapping = flappingNow;
    flap.set(k, st);
    return { flapping: flappingNow, started };
  }
  // The instant monitor k stops flapping: when its (flapMax+1)th most recent transition leaves the window.
  function flapEndsAt(k) {
    const st = flap.get(k);
    if (!st || st.times.length <= flapMax) return -Infinity;
    return st.times[st.times.length - flapMax - 1] + flapWindowMs;
  }

  function memberView(m) {
    return {
      source: m.source, source_ref: m.source_ref, severity: sevName(m.sev), joined_at: iso(m.joined_at),
      recovered_at: m.recovered_at === null ? null : iso(m.recovered_at), matched_key: m.matched_key,
      flapping: m.flapping, infra_keys: [...m.keys],
    };
  }
  function sharedKeys(o) {
    return [...new Set(o.members.map((m) => m.matched_key).filter(Boolean))];
  }
  function titleOf(o, kind) {
    const n = o.members.length;
    const shared = sharedKeys(o)[0];
    const sharedTxt = shared ? `, shared ${shared.replace(':', ' ')}` : '';
    if (kind === 'resolved') return n === 1 ? `${o.members[0].source_ref} recovered` : `${n} alerts recovered${sharedTxt}`;
    return n === 1 ? `${o.members[0].source_ref} is down` : `${n} alerts down${sharedTxt}`;
  }
  function emit(kind, o, at, members) {
    const n = {
      kind, outage_id: o.id, org_id: o.org_id, at: iso(at), severity: sevName(o.sev),
      title: kind === 'flapping' ? `${members[0].source_ref} is flapping` : titleOf(o, kind),
      members: (members || o.members).map(memberView), shared_keys: sharedKeys(o),
    };
    notifications.push(n);
    if (onNotify) onNotify(n);
    return n;
  }
  function closeOutage(o, at, quiet) {
    o.status = 'resolved';
    o.resolved_at = at;
    o.quiet = quiet;
    for (const m of o.members) {
      const k = `${o.org_id}\u0000${m.source}\u0000${m.source_ref}`;
      if (byMember.get(k) === o) byMember.delete(k);
    }
  }
  // Resolved once every member has recovered and none is still flapping; stamped at the later of the last
  // recovery and the moment the last flapper settled (a replay ticks only on events, so this keeps the time exact).
  function maybeResolve(o, t) {
    if (o.status !== 'open') return;
    if (!o.members.every((m) => m.recovered_at !== null)) return;
    const settled = Math.max(...o.members.map((m) => flapEndsAt(`${o.org_id}\u0000${m.source}\u0000${m.source_ref}`)));
    if (t < settled) return;
    const at = Math.min(t, Math.max(settled, ...o.members.map((m) => m.recovered_at)));
    if (o.notified_at !== null) { closeOutage(o, at, false); emit('resolved', o, at); } else closeOutage(o, at, true);
  }

  function ingest(ev) {
    const e = ev || {};
    if (!e.org_id || !e.source || e.source_ref === undefined || e.source_ref === null || e.source_ref === '') {
      rejected += 1;
      return { action: 'rejected', reason: 'event needs org_id, source and source_ref' };
    }
    const t = toMs(e.at, now());
    const state = e.state === 'up' ? 'up' : 'down';
    const k = mkey(e);
    const prev = lastState.get(k);
    if (state === prev || (state === 'up' && prev === undefined)) return { action: 'repeat' };
    lastState.set(k, state);
    const fl = noteTransition(k, t);
    if (!fl.flapping || fl.started) before += 1;

    const sev = sevRank(e.severity);
    const keys = infraKeys(e.infra);
    const existing = byMember.get(k);

    if (state === 'up') {
      if (!existing) return { action: 'recovered', outage_id: null };
      const m = existing.members.find((x) => x.source === e.source && x.source_ref === e.source_ref);
      m.recovered_at = t;
      if (fl.flapping) m.flapping = true;
      if (fl.started) emit('flapping', existing, t, [m]);
      maybeResolve(existing, t);
      return { action: 'recovered', outage_id: existing.id };
    }

    if (existing && existing.status === 'open') {
      const m = existing.members.find((x) => x.source === e.source && x.source_ref === e.source_ref);
      m.recovered_at = null;
      if (fl.flapping) m.flapping = true;
      for (const key of keys) m.keys.add(key);
      existing.last_member_at = Math.max(existing.last_member_at, t);
      if (sev > existing.sev) existing.sev = sev;
      if (sev > m.sev) m.sev = sev;
      if (fl.started) emit('flapping', existing, t, [m]);
      return { action: 'rejoined', outage_id: existing.id };
    }

    const inWindow = outages.filter((o) => o.status === 'open' && o.org_id === e.org_id && t - o.last_member_at <= windowMs);
    let best = null; let bestKey = null;
    for (const o of inWindow) {
      const okeys = new Set(o.members.flatMap((m) => [...m.keys]));
      const shared = KEY_KINDS.flatMap((kind) => [...keys].filter((x) => x.startsWith(`${kind}:`) && okeys.has(x)));
      if (shared.length && (!best || o.last_member_at > best.last_member_at)) { best = o; bestKey = shared[0]; }
    }
    const member = { source: e.source, source_ref: e.source_ref, sev, joined_at: t, recovered_at: null, matched_key: bestKey, flapping: fl.flapping, keys: new Set(keys) };
    if (best) {
      best.members.push(member);
      best.last_member_at = Math.max(best.last_member_at, t);
      if (sev > best.sev) best.sev = sev;
      byMember.set(k, best);
      return { action: 'joined', outage_id: best.id, matched_key: bestKey };
    }
    seq += 1;
    const o = {
      id: `out_${seq}`, org_id: e.org_id, status: 'open', quiet: false, sev, opened_at: t, last_member_at: t,
      notify_due_at: t + settleMs, notified_at: null, resolved_at: null, members: [member], coincident: [],
    };
    for (const other of inWindow) { o.coincident.push(other.id); other.coincident.push(o.id); }
    outages.push(o);
    byMember.set(k, o);
    return { action: 'opened', outage_id: o.id, coincident: [...o.coincident] };
  }

  /** Emit what is due at now(): settled notifies, then resolutions that were waiting on a flapper. */
  function tick() {
    const t = now();
    for (const o of outages) {
      if (o.status === 'open' && o.notified_at === null && t >= o.notify_due_at) {
        o.notified_at = o.notify_due_at;
        emit('notify', o, o.notify_due_at);
      }
    }
    for (const o of outages) maybeResolve(o, t);
  }

  function snapshot(orgId) {
    return outages.filter((o) => !orgId || o.org_id === orgId).map((o) => ({
      id: o.id, org_id: o.org_id, status: o.status, quiet: o.quiet, severity: sevName(o.sev),
      opened_at: iso(o.opened_at), notified_at: o.notified_at === null ? null : iso(o.notified_at),
      resolved_at: o.resolved_at === null ? null : iso(o.resolved_at),
      members: o.members.map(memberView), shared_keys: sharedKeys(o), coincident: [...o.coincident],
    }));
  }

  return {
    ingest, tick, outages: snapshot, notifications,
    counts: () => ({ before, after: notifications.length, rejected }),
  };
}

/**
 * Replay events (any order; sorted by `at`, stable) through a fresh correlator on a simulated clock, then
 * run the clock past the last event by the settle and flap windows so every due notification fires.
 */
function simulate(events, opts = {}) {
  const list = (Array.isArray(events) ? events : []).map((e, i) => ({ e, i, t: toMs(e && e.at, NaN) }));
  const bad = list.filter((x) => !Number.isFinite(x.t)).length;
  const good = list.filter((x) => Number.isFinite(x.t)).sort((a, b) => a.t - b.t || a.i - b.i);
  let clock = good.length ? good[0].t : 0;
  const c = createCorrelator({ ...opts, now: () => clock });
  for (const { e, t } of good) {
    clock = t;
    c.tick();
    c.ingest(e);
    c.tick();
  }
  const settleS = opts.settleS ?? DEFAULTS.settleS;
  const flapWindowS = opts.flapWindowS ?? DEFAULTS.flapWindowS;
  clock += (Math.max(settleS, flapWindowS) + 1) * 1000;
  c.tick();
  const n = c.counts();
  return {
    events: list.length, window_s: opts.windowS ?? DEFAULTS.windowS, settle_s: settleS,
    incidents: c.outages(), notifications: [...c.notifications].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
    before: n.before, after: n.after, rejected: n.rejected + bad,
  };
}

module.exports = { DEFAULTS, KEY_KINDS, createCorrelator, simulate, infraKeys, apexOf, infraFromKumaMonitor };
