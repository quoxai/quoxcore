'use strict';
/**
 * QLLAMA P7 (slice 1): deterministic admission control for local Ollama hosts.
 *
 * One lane semaphore per (org, host, pool):
 *   - pool 'generate' (chat turns): slots = the host's NUM_PARALLEL when the pushed P4 telemetry shows it (the largest
 *     slot count of any loaded model, as lib/qllama/why.js reads it), else 1. Re-read at most every SLOTS_REFRESH_MS.
 *   - pool 'embed': a fixed EMBED_SLOTS, the bounded embed concurrency lib/ollamaEmbed.js always had.
 * Lanes, highest first: 'interactive' (a person's chat turn) > 'agent' (agent or workflow initiated) > 'background'
 * (bulk embeds, backfill). FIFO within a lane. Anti-starvation: a lower-lane waiter that has waited more than half its
 * timeout is granted ahead of higher lanes (the oldest such waiter first), so background work still progresses.
 *
 * acquire() resolves to a release fn, or null when the wait passed timeoutMs (counted as a timeout, never silently);
 * a full queue (QUEUE_CAP waiters) is refused at once with an AdmissionError, code 'queue_full' (counted as a
 * rejection). acquireDetailed() never throws: { release, outcome: 'granted'|'timeout'|'rejected', reason, waitMs }.
 * A release fn is idempotent; callers run it in finally. Pure in-process: the only timers are the per-waiter timeout
 * timers, each cleared on grant, so nothing is left running when the queue is empty.
 *
 * Background deferral (P7 slice 4): background work yields to chat. A BACKGROUND-lane acquire on an (org, host) 'embed'
 * pool is held, even with embed slots free, while that same (org, host) 'generate' pool has interactive or agent work in
 * flight or waiting (same host id, or same origin when there is no host id; another org's or another host's chat never
 * holds it). It proceeds when that chat work releases, or by the aging rule once past half its timeout (an age timer
 * re-checks then), so background never starves; a wait past its timeout is counted as a timeout as always. Each held
 * acquire counts once in `deferrals` (every pool's snapshot carries it). Interactive and agent embeds are never held.
 * There are no localjobs in the collector yet, so only embeds defer.
 *
 * Org isolation: a pool belongs to one org; an org's waiters only ever queue on its own pools and snapshot(orgId)
 * returns that org's pools only. A call with no org (instance-level embeds) gets its own pools that no org can read.
 */

const LANES = ['interactive', 'agent', 'background'];
const POOLS = ['generate', 'embed'];
const EMBED_SLOTS = 4;
const DEFAULT_SLOTS = 1;
const MAX_SLOTS = 64;
const QUEUE_CAP = 64;
const DEFAULT_TIMEOUT_MS = 60000;
const SLOTS_REFRESH_MS = 30000;

class AdmissionError extends Error {
  constructor(code, message) { super(message); this.name = 'AdmissionError'; this.code = code; }
}

/**
 * The core: a counting semaphore with priority lanes.
 * @param {number} max  slots (may be changed later with setMax)
 * @param {{ now?: () => number, lanes?: string[], maxQueue?: number }} [o]  lanes highest first; an unknown lane is the
 *   first one; maxQueue Infinity = never refuse
 */
function createLaneSemaphore(max, { now = Date.now, lanes = LANES, maxQueue = QUEUE_CAP, hold = null, onChange = null } = {}) {
  let slots = Math.max(1, Number(max) || 1);
  let active = 0;
  let timers = 0;
  const queues = Object.fromEntries(lanes.map((l) => [l, []]));
  const activeByLane = Object.fromEntries(lanes.map((l) => [l, 0]));
  const counters = { granted: 0, timeouts: 0, rejections: 0, deferrals: 0 };
  // hold(lane) -> true while that lane must wait even with free slots (background deferral); a throw never holds.
  const held = (lane) => { if (typeof hold !== 'function') return false; try { return hold(lane) === true; } catch { return false; } };
  const changed = () => { if (typeof onChange === 'function') { try { onChange(); } catch { /* never reaches a caller */ } } };
  const queuedTotal = () => lanes.reduce((n, l) => n + queues[l].length, 0);
  const laneOf = (lane) => (lanes.includes(lane) ? lane : lanes[0]);

  function pickNext() {
    // Starvation guard: among lower-lane heads past half their timeout, the one waiting longest goes first.
    let aged = null;
    for (const l of lanes.slice(1)) {
      const w = queues[l][0];
      if (w && (w.ageDue || now() - w.enqueuedAt > w.timeoutMs / 2) && (!aged || w.enqueuedAt < aged.enqueuedAt)) aged = w;
    }
    if (aged) return queues[aged.lane].shift();
    for (const l of lanes) if (queues[l].length && !held(l)) return queues[l].shift();
    return null;
  }

  function drain() {
    while (active < slots) {
      const next = pickNext();
      if (!next) return;
      next.grant();
    }
  }

  function makeRelease(lane) {
    let done = false;
    activeByLane[lane]++;
    return function release() {
      if (done) return;
      done = true;
      active--;
      activeByLane[lane]--;
      drain();
      changed();
    };
  }

  function acquireDetailed(timeoutMs = DEFAULT_TIMEOUT_MS, lane = lanes[0]) {
    const l = laneOf(lane);
    const t = Number(timeoutMs);
    const ms = Number.isFinite(t) && t >= 0 ? t : DEFAULT_TIMEOUT_MS;
    const isHeld = held(l);
    if (active < slots && queuedTotal() === 0 && !isHeld) {
      active++; counters.granted++;
      return Promise.resolve({ release: makeRelease(l), outcome: 'granted', reason: null, waitMs: 0 });
    }
    if (queuedTotal() >= maxQueue) {
      counters.rejections++;
      return Promise.resolve({ release: null, outcome: 'rejected', reason: 'queue_full', waitMs: 0 });
    }
    return new Promise((resolve) => {
      const waiter = { lane: l, enqueuedAt: now(), timeoutMs: ms, timer: null, ageTimer: null };
      const clear = () => {
        if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; timers--; }
        if (waiter.ageTimer) { clearTimeout(waiter.ageTimer); waiter.ageTimer = null; timers--; }
      };
      waiter.grant = () => {
        clear();
        active++; counters.granted++;
        resolve({ release: makeRelease(l), outcome: 'granted', reason: null, waitMs: Math.max(0, now() - waiter.enqueuedAt) });
      };
      queues[l].push(waiter);
      waiter.timer = setTimeout(() => {
        waiter.timer = null; timers--;
        const i = queues[l].indexOf(waiter);
        if (i === -1) return;
        queues[l].splice(i, 1);
        clear();
        counters.timeouts++;
        resolve({ release: null, outcome: 'timeout', reason: 'queue_timeout', waitMs: Math.max(0, now() - waiter.enqueuedAt) });
        changed();
      }, ms);
      timers++;
      if (waiter.timer.unref) waiter.timer.unref();
      if (isHeld) {
        // Deferred: nothing in this pool may release to wake it, so re-check once it has aged past half its wait.
        counters.deferrals++;
        // The timer itself marks it aged: a timer can fire a hair before the clock shows half the wait, and nothing else
        // would wake it again before its timeout (a deferred embed timed out instead of aging in, under load).
        waiter.ageTimer = setTimeout(() => { waiter.ageTimer = null; timers--; waiter.ageDue = true; drain(); }, Math.floor(ms / 2) + 1);
        timers++;
        if (waiter.ageTimer.unref) waiter.ageTimer.unref();
      }
      drain(); // slots may be free while only held waiters queue: a grantable newcomer goes now
    });
  }

  /** -> release fn | null (timeout). A full queue resolves null too; use acquireDetailed for the reason. */
  async function acquire(timeoutMs, lane) {
    const r = await acquireDetailed(timeoutMs, lane);
    return r.release;
  }

  function setMax(n) {
    const v = Math.max(1, Math.min(MAX_SLOTS, Number(n) || 1));
    if (v === slots) return;
    slots = v;
    drain();
  }

  function snapshot() {
    let oldest = null;
    for (const l of lanes) for (const w of queues[l]) if (oldest === null || w.enqueuedAt < oldest) oldest = w.enqueuedAt;
    return {
      slots, in_use: active,
      waiting: Object.fromEntries(lanes.map((l) => [l, queues[l].length])),
      oldest_wait_ms: oldest === null ? null : Math.max(0, now() - oldest),
      granted: counters.granted, timeouts: counters.timeouts, rejections: counters.rejections,
    };
  }

  /** True while any of these lanes has work in flight or waiting. */
  function busyIn(ls) {
    return ls.some((l) => (activeByLane[l] || 0) > 0 || (queues[l] ? queues[l].length > 0 : false));
  }

  return {
    acquire, acquireDetailed, setMax, snapshot, busyIn,
    poke: drain,
    deferrals: () => counters.deferrals,
    stats: () => ({ active, queued: queuedTotal(), max: slots }),
    laneStats: () => ({ active, queued: queuedTotal(), max: slots, queued_by_lane: Object.fromEntries(lanes.map((l) => [l, queues[l].length])) }),
    timersPending: () => timers,
  };
}

/** NUM_PARALLEL from a P4 telemetry latest row: the largest slot count of any loaded model; null when not shown. */
function numParallelFromTelemetry(latest) {
  const s = latest && latest.snapshot && typeof latest.snapshot === 'object' ? latest.snapshot : null;
  const models = s && Array.isArray(s.models) ? s.models : [];
  const counts = models.map((m) => (m && Array.isArray(m.slots) ? m.slots.length : 0)).filter((n) => n > 0);
  return counts.length ? Math.max(...counts) : null;
}

/**
 * The registry of pools.
 * @param {{ now?: () => number, telemetry?: { latest(orgId, hostId) }, queueCap?: number, embedSlots?: number }} [o]
 */
function createAdmission({ now = Date.now, telemetry = null, queueCap = QUEUE_CAP, embedSlots = EMBED_SLOTS } = {}) {
  let tele = telemetry;
  const pools = new Map(); // key -> { orgId, hostId, originKey, pool, sem, slotsSource, slotsReadAt }

  // Same (org, host): host ids when both carry one, else the same origin.
  const sameHost = (g, e) => g.orgId === e.orgId && (g.hostId && e.hostId ? g.hostId === e.hostId : !!(g.originKey && g.originKey === e.originKey));
  function chatBusyFor(e) {
    for (const g of pools.values()) if (g.pool === 'generate' && sameHost(g, e) && g.sem.busyIn(['interactive', 'agent'])) return true;
    return false;
  }
  function pokeEmbedsFor(g) {
    for (const e of pools.values()) if (e.pool === 'embed' && sameHost(g, e)) e.sem.poke();
  }

  function slotsFor(orgId, hostId) {
    if (!tele || !orgId || !hostId || typeof tele.latest !== 'function') return { n: DEFAULT_SLOTS, source: 'default' };
    let l = null;
    try { l = tele.latest(orgId, hostId); } catch { l = null; }
    const n = numParallelFromTelemetry(l);
    return n ? { n: Math.min(MAX_SLOTS, n), source: 'telemetry' } : { n: DEFAULT_SLOTS, source: 'default' };
  }

  function poolFor({ orgId, hostId, origin, pool }) {
    const p = POOLS.includes(pool) ? pool : 'generate';
    const key = JSON.stringify([orgId || '', String(hostId || ''), String(origin || ''), p]);
    let e = pools.get(key);
    if (!e) {
      const originKey = origin ? originOf(origin) : null;
      if (p === 'embed') {
        e = { orgId: orgId || null, hostId: hostId || null, originKey, pool: p, slotsSource: 'fixed', slotsReadAt: now() };
        const self = e;
        e.sem = createLaneSemaphore(embedSlots, { now, maxQueue: Infinity, hold: (lane) => lane === 'background' && chatBusyFor(self) });
      } else {
        const s = slotsFor(orgId, hostId);
        e = { orgId: orgId || null, hostId: hostId || null, originKey, pool: p, slotsSource: s.source, slotsReadAt: now() };
        const self = e;
        e.sem = createLaneSemaphore(s.n, { now, maxQueue: queueCap, onChange: () => pokeEmbedsFor(self) });
      }
      pools.set(key, e);
    } else if (e.pool === 'generate' && now() - e.slotsReadAt > SLOTS_REFRESH_MS) {
      const s = slotsFor(orgId, hostId);
      e.slotsSource = s.source; e.slotsReadAt = now();
      e.sem.setMax(s.n);
    }
    return e;
  }

  /** Never throws. -> { release, outcome, reason, waitMs } */
  function acquireDetailed({ orgId = null, hostId = null, origin = null, lane = 'interactive', timeoutMs = DEFAULT_TIMEOUT_MS, pool = 'generate' } = {}) {
    if (!hostId && !origin) return Promise.resolve({ release: null, outcome: 'rejected', reason: 'host_required', waitMs: 0 });
    return poolFor({ orgId, hostId, origin, pool }).sem.acquireDetailed(timeoutMs, lane);
  }

  /** -> release fn | null on timeout; throws AdmissionError('queue_full' | 'host_required') when refused. */
  async function acquire(opts) {
    const r = await acquireDetailed(opts);
    if (r.outcome === 'rejected') {
      throw new AdmissionError(r.reason, r.reason === 'queue_full'
        ? `local inference queue is full (${queueCap} waiting) for host ${(opts && opts.hostId) || '(unknown)'}`
        : 'admission needs a host id');
    }
    return r.release;
  }

  /** The embed path's limiter for one (org, host): the old createEmbedLimiter shape, acquire(maxQueueMs, lane). */
  function embedLimiter({ orgId = null, hostId = null, origin = null } = {}) {
    const e = poolFor({ orgId, hostId, origin, pool: 'embed' });
    return { acquire: (maxQueueMs, lane) => e.sem.acquire(maxQueueMs, lane), stats: e.sem.stats, laneStats: e.sem.laneStats };
  }

  /** The caller org's pools only. -> { hosts: [{ host_id, pool, slots, slots_source, in_use, waiting, oldest_wait_ms, ... }] } */
  function snapshot(orgId, { hostId = null } = {}) {
    if (!orgId) return { hosts: [] };
    const hosts = [];
    for (const e of pools.values()) {
      if (e.orgId !== orgId) continue;
      if (hostId && e.hostId !== hostId) continue;
      hosts.push({ host_id: e.hostId, pool: e.pool, slots_source: e.slotsSource, ...e.sem.snapshot(), deferrals: e.sem.deferrals() });
    }
    hosts.sort((a, b) => String(a.host_id).localeCompare(String(b.host_id)) || a.pool.localeCompare(b.pool));
    return { hosts };
  }

  /** Every embed pool's lane stats (the old ollamaEmbedLimiterStats shape), keyed by host id or origin. */
  function embedStats() {
    const out = {};
    for (const e of pools.values()) if (e.pool === 'embed') out[e.hostId || '(no host id)'] = e.sem.laneStats();
    return out;
  }

  return {
    acquire, acquireDetailed, embedLimiter, snapshot, embedStats,
    configure: (deps) => { if (deps && 'telemetry' in deps) tele = deps.telemetry; },
    timersPending: () => [...pools.values()].reduce((n, e) => n + e.sem.timersPending(), 0),
    _reset: () => pools.clear(),
  };
}

/** Lane of a local chat turn: agent or workflow initiated (delegation hop, system actor, workflow id) = 'agent'. */
function laneForTurn(req, rec) {
  const r = rec || {};
  if (LANES.includes(r.lane)) return r.lane;
  const b = (req && req.body) || {};
  if (Number(b._delegation_depth) > 0 || b._system_actor || r.workflowId) return 'agent';
  return 'interactive';
}

function originOf(url) {
  try { return new URL(String(url)).origin; } catch { return null; }
}

// The process-wide registry the collector uses (server.js wires telemetry at boot).
const shared = createAdmission();

/**
 * One local chat turn's admission (lib/openaiInvokeDispatcher.js): admitRound() waits for a slot on the turn's
 * (org, host) generate pool before each model call and resolves to its release fn; a timeout or a full queue
 * throws an Error with code 'queue_timeout' | 'queue_full' (recorded as such by lib/qllama/localTurnRecord.js).
 * queueWaitMs() is the wait summed over the turn's rounds.
 */
function createTurnAdmission(req, opts, registry) {
  const reg = registry || shared;
  const rec = (opts && opts.inferenceRecord) || {};
  const lane = laneForTurn(req, rec);
  const hostId = rec.hostId || null;
  const origin = originOf(rec.hostOrigin || (opts && opts.apiUrl));
  const t = Number(rec.admissionTimeoutMs);
  const timeoutMs = Number.isFinite(t) && t > 0 ? t : DEFAULT_TIMEOUT_MS;
  let waited = 0;
  async function admitRound() {
    const r = await reg.acquireDetailed({ orgId: (opts && opts.orgId) || null, hostId, origin, lane, timeoutMs });
    waited += Number(r.waitMs) || 0;
    if (r.release) return r.release;
    const code = r.reason === 'queue_timeout' ? 'queue_timeout' : 'queue_full';
    const msg = code === 'queue_timeout'
      ? `Local model host ${hostId || origin || ''} stayed busy: no free slot within ${Math.round(timeoutMs / 1000)} s (lane ${lane})`
      : `Local model host ${hostId || origin || ''} has a full queue (${r.reason}); try again shortly`;
    const err = new Error(msg);
    err.code = code;
    throw err;
  }
  return { lane, admitRound, queueWaitMs: () => waited };
}

module.exports = {
  LANES, POOLS, EMBED_SLOTS, DEFAULT_SLOTS, QUEUE_CAP, DEFAULT_TIMEOUT_MS, SLOTS_REFRESH_MS,
  AdmissionError, createLaneSemaphore, createAdmission, createTurnAdmission, numParallelFromTelemetry, laneForTurn,
  admission: shared,
  configureAdmission: (deps) => shared.configure(deps),
};
