'use strict';

/**
 * AGH-CHAIN-4: Per-agent honesty rollup.
 *
 * Computes claims_made / claims_verified / claims_stripped /
 * unfulfilled_promises / honesty_rate from VOLT events.
 *
 * Multi-tenant invariant: the SQL reads only the asking org's runs and their
 * events (volt_runs.org_id, or the run.started payload's org_id when the column
 * is NULL), and ALL results are filtered again by org_id in JS after reading
 * run.started events (defense in depth). Cross-org leakage is a critical bug.
 *
 * Request path: the leaderboard route never computes inline (2026-11-09: one
 * synchronous all-org read froze the collector 126 s). It reads the cache via
 * peekOrgLeaderboardOrKick(); a miss kicks a chunked, yielding, single-flight
 * background refresh and answers 'computing'.
 *
 * Cache: Map<string, {value, expires_at}>  TTL = ttlMs (default 5 min).
 */

const { createPacedYield } = require('../bootYield.js');

const WINDOW_MS = {
  '24h': 24 * 3600e3,
  '7d':  7  * 24 * 3600e3,
  '30d': 30 * 24 * 3600e3,
};

const VALID_WINDOWS = Object.keys(WINDOW_MS);

const GUARD_EVENT_TYPES = [
  'response_contract_applied',
  'chain_verification_applied',
];

/**
 * quox#2302: the VOLT emitter stores the whole hash-chained envelope in volt_events.data
 * ({ volt_version, event_type, context, payload, hash, ... }). Flatten it to the payload
 * (over the context) so run.started reads org_id/agent_id and guard events read
 * chain_verification as the flat rows always did. response_contract_applied carries its
 * trace map as payload.response_contract; it becomes the { guards: [{ name, applied }] } list.
 * Flat rows (no volt_version + payload object) are returned unchanged.
 */
function flattenEnvelope(data) {
  if (!data || typeof data !== 'object' || typeof data.volt_version !== 'string'
    || !data.payload || typeof data.payload !== 'object') return data;
  const flat = { ...(data.context && typeof data.context === 'object' ? data.context : {}), ...data.payload };
  const rc = data.payload.response_contract;
  if (!Array.isArray(flat.guards) && rc && typeof rc === 'object') {
    flat.guards = Object.entries(rc)
      .filter(([, t]) => t && typeof t === 'object')
      .map(([name, t]) => ({ ...t, name }));
  }
  return flat;
}

/** Parse an event row's JSON payload once and remember it on the row (null when unparseable). */
function parsedData(ev) {
  if (!Object.prototype.hasOwnProperty.call(ev, '_parsed')) {
    let data = null;
    try { data = flattenEnvelope(JSON.parse(ev.data || '{}')); } catch { data = null; }
    Object.defineProperty(ev, '_parsed', { value: data, enumerable: false });
  }
  return ev._parsed;
}

/**
 * eventHasAppliedGuard(ev)
 *
 * Two event payload shapes are in play:
 *   - response_contract_applied (AGH-RESP): { guards: [{ name, applied }] }
 *   - chain_verification_applied (AGH-CHAIN-1/2/3, real shape emitted by
 *     stackModeDispatch.js): { chain_verification: { guardKey: { applied, ... }, ... } }
 *
 * Historical/legacy chain_verification_applied events may carry the older
 * { guards: [...] } array shape (e.g. from before the traceMap shape landed,
 * or synthetic fixtures) — checked as a fallback so those still count.
 */
function eventHasAppliedGuard(ev) {
  const data = parsedData(ev);
  if (!data) return false;

  if (data.chain_verification && typeof data.chain_verification === 'object') {
    return Object.values(data.chain_verification).some(
      g => g && typeof g === 'object' && g.applied === true
    );
  }

  if (Array.isArray(data.guards)) {
    return data.guards.some(g => g && g.applied === true);
  }

  return false;
}

// A stored_at this far before the window start ends the newest-first walk (see windowDataSteps).
// Covers clock skew between a syncing browser's event ts and the collector's stored_at.
const STORED_AT_SLACK_MS = 3600e3;
const CHUNK_TARGET_MS = 40;
const MIN_SPAN = 256;
const MAX_SPAN = 1 << 20;
const MIN_RUN_BATCH = 16;
const MAX_RUN_BATCH = 200;
const FAILURE_COOLDOWN_MS = 30 * 1000;
// agentId is caller-supplied, so the cache and failure maps are capped (oldest evicted first).
const MAX_CACHE_ENTRIES = 2000;
// Window loads in flight at once across all orgs and reads; the rest queue.
const MAX_CONCURRENT_REFRESHES = 2;
// Window loads allowed to wait for a slot; past this a read answers busy (HTTP 503) instead.
const MAX_WAITING_REFRESHES = 50;
// Cached (org, window) aggregates (each holds that org's window events).
const MAX_AGGREGATE_ENTRIES = 200;
// The corrections route caps ?limit at 100; that many are cached per (org, window).
const MAX_CACHED_CORRECTIONS = 100;

/** SQLite CURRENT_TIMESTAMP shape ('YYYY-MM-DD HH:MM:SS', UTC), comparable with stored_at. */
function sqliteTimestamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * createHonestyRollup({ voltDb, promiseStore, ttlMs?, yieldFn?, initialSpan? })
 *
 * yieldFn: async pause between background chunks (default: bootYield's paced yield, a fresh one
 * per refresh). initialSpan: first rowid span of the newest-first walk (sized by time after).
 */
function createHonestyRollup({ voltDb, promiseStore, ttlMs = 5 * 60 * 1000, yieldFn = null, initialSpan = 2048 }) {
  /** @type {Map<string, {value: any, expires_at: number}>} */
  const cache = new Map();
  /** Single-flight background refreshes, keyed like the cache. */
  const inflight = new Map();
  /** Last refresh failure per key: { error, at }. */
  const failures = new Map();

  function cacheKey(...parts) {
    return parts.join('::');
  }

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expires_at) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  function cacheSet(key, value) {
    cache.set(key, { value, expires_at: Date.now() + ttlMs });
  }

  function invalidate() {
    cache.clear();
    aggCache.clear();
  }

  let stmts = null;
  function statements() {
    if (stmts) return stmts;
    const hasOrgCol = voltDb.prepare('PRAGMA table_info(volt_runs)').all().some(c => c.name === 'org_id');
    // The run's org: volt_runs.org_id (migration 003) when set; for runs that predate it (or carry
    // no column value) the org lives only in the run.started payload, so match that instead.
    // CASE keeps json_extract off malformed payloads (it throws on invalid JSON).
    // quox#2302: emitter rows keep it under payload (or context), legacy flat rows at the top.
    const dataOrg = "(CASE WHEN json_valid(ve.data) THEN COALESCE(json_extract(ve.data, '$.payload.org_id'), "
      + "json_extract(ve.data, '$.context.org_id'), json_extract(ve.data, '$.org_id')) END)";
    const orgMatch = hasOrgCol
      ? `(vr.org_id = @org OR (vr.org_id IS NULL AND ${dataOrg} = @org))`
      : `${dataOrg} = @org`;
    stmts = {
      top: voltDb.prepare("SELECT rowid AS r FROM volt_events WHERE event_type = 'run.started' ORDER BY rowid DESC LIMIT 1"),
      bottom: voltDb.prepare("SELECT rowid AS r FROM volt_events WHERE event_type = 'run.started' ORDER BY rowid ASC LIMIT 1"),
      // Row count and newest stored_at of a run.started rowid span; no payload, no run ids.
      span: voltDb.prepare(`
        SELECT COUNT(*) AS n, MAX(stored_at) AS max_stored FROM volt_events
        WHERE event_type = 'run.started' AND rowid >= @lo AND rowid < @hi
      `),
      // CROSS JOIN pins volt_events as the outer loop so the rowid span bounds the work.
      started: voltDb.prepare(`
        SELECT ve.rowid AS r, ve.run_id, ve.ts, ve.data
        FROM volt_events ve CROSS JOIN volt_runs vr ON vr.run_id = ve.run_id
        WHERE ve.event_type = 'run.started' AND ve.rowid >= @lo AND ve.rowid < @hi
          AND ve.ts >= @since AND ${orgMatch}
      `),
      guardsByN: new Map(),
    };
    return stmts;
  }

  function guardStmt(n) {
    const s = statements();
    if (!s.guardsByN.has(n)) {
      // Unary + keeps the planner off idx_volt_events_type: the run_id index is the bounded path.
      s.guardsByN.set(n, voltDb.prepare(`
        SELECT event_id, run_id, event_type, ts, data FROM volt_events
        WHERE run_id IN (${new Array(n).fill('?').join(',')})
          AND +event_type IN ('response_contract_applied', 'chain_verification_applied')
          AND ts >= ?
        ORDER BY run_id, ts
      `));
    }
    return s.guardsByN.get(n);
  }

  /**
   * The window's events for ONE org, as a generator that yields between bounded chunks.
   * Returns { runMeta: Map<run_id, {agent_id, org_id}>, eventsByRun: Map<run_id, event[]> }.
   *
   * Tenant isolation: the SQL selects only run.started rows whose run belongs to orgId (column or,
   * when the column is NULL, the run.started payload), and guard events only for those runs, so no
   * other org's payload is read. The caller still filters on runMeta.org_id (defense in depth).
   *
   * Walk: run.started rows newest-first in rowid spans over idx_volt_events_type (rowid is its
   * trailing key), each span sized to ~CHUNK_TARGET_MS. rowid and stored_at both follow insert
   * order, and an event is stored after it happens, so once a whole span was stored before the
   * window start (minus STORED_AT_SLACK_MS) no older span can hold an in-window row: stop there.
   * Spans with no stored_at (legacy rows) never stop the walk.
   */
  function* windowDataSteps(orgId, sinceTs) {
    const s = statements();
    const sinceIso = new Date(sinceTs).toISOString();
    const storedFloor = sqliteTimestamp(sinceTs - STORED_AT_SLACK_MS);
    const runMeta = new Map();
    const eventsByRun = new Map();
    const startedTs = new Map();

    const top = s.top.get();
    if (top) {
      const bottom = s.bottom.get().r;
      let hi = top.r + 1;
      let span = Math.max(MIN_SPAN, initialSpan | 0);
      while (hi > bottom) {
        const t0 = Date.now();
        const lo = Math.max(bottom, hi - span);
        const info = s.span.get({ lo, hi });
        if (info.n > 0) {
          for (const row of s.started.all({ lo, hi, since: sinceIso, org: orgId })) {
            const prev = startedTs.get(row.run_id);
            if (prev && (prev.ts > row.ts || (prev.ts === row.ts && prev.r > row.r))) continue;
            startedTs.set(row.run_id, { ts: row.ts, r: row.r });
            const data = parsedData(row);
            runMeta.set(row.run_id, data
              ? { agent_id: data.agent_id || data.selected_agent || null, org_id: data.org_id || null }
              : { agent_id: null, org_id: null });
          }
        }
        hi = lo;
        if (info.n > 0 && info.max_stored != null && info.max_stored < storedFloor) break;
        const took = Date.now() - t0;
        if (took > CHUNK_TARGET_MS) span = Math.max(MIN_SPAN, Math.floor(span * CHUNK_TARGET_MS / took));
        else if (took < CHUNK_TARGET_MS / 2) span = Math.min(MAX_SPAN, span * 2);
        if (hi > bottom) yield;
      }
    }

    // Guard events, only for runs this org owns per their run.started payload.
    const runIds = [...runMeta.entries()].filter(([, m]) => m.org_id === orgId).map(([id]) => id);
    let batch = MAX_RUN_BATCH;
    for (let i = 0; i < runIds.length;) {
      yield;
      const t0 = Date.now();
      const ids = runIds.slice(i, i + batch);
      for (const row of guardStmt(ids.length).all(...ids, sinceIso)) {
        parsedData(row); // parse inside the chunk, once, so aggregation never re-parses in one block
        if (!eventsByRun.has(row.run_id)) eventsByRun.set(row.run_id, []);
        eventsByRun.get(row.run_id).push(row);
      }
      i += ids.length;
      const took = Date.now() - t0;
      if (took > CHUNK_TARGET_MS) batch = Math.max(MIN_RUN_BATCH, Math.floor(batch * CHUNK_TARGET_MS / took));
      else if (took < CHUNK_TARGET_MS / 2) batch = Math.min(MAX_RUN_BATCH, batch * 2);
    }

    return { runMeta, eventsByRun };
  }

  function runSync(gen) {
    let step = gen.next();
    while (!step.done) step = gen.next();
    return step.value;
  }

  async function runAsync(gen) {
    const pause = yieldFn || createPacedYield();
    // Never start on the caller's tick: the request that kicked this refresh returns first.
    await new Promise(resolve => setImmediate(resolve));
    let step = gen.next();
    while (!step.done) {
      await pause();
      step = gen.next();
    }
    return step.value;
  }

  /** Synchronous load for the per-agent routes (org-scoped and window-bounded). */
  function loadWindowData(orgId, sinceTs) {
    return runSync(windowDataSteps(orgId, sinceTs));
  }

  /**
   * Aggregate counters per agent for a given org+window.
   * Returns Map<agent_id, { claims_made, claims_stripped, claims_verified, honesty_rate, runIds }>
   */
  function aggregateByAgent(orgId, sinceTs) {
    return aggregateFromData(orgId, loadWindowData(orgId, sinceTs));
  }

  function aggregateFromData(orgId, data) {
    return runSync(aggregateSteps(orgId, data));
  }

  /**
   * The per-agent aggregate as a generator: on the background refresh it yields whenever a chunk has run
   * CHUNK_TARGET_MS, so a large window never aggregates in one block (live 2026-12-22: the aggregate after
   * the last guard batch was the longest block, 58-97 ms on a 25k-run window, over 100 ms on a loaded box).
   */
  function* aggregateSteps(orgId, { runMeta, eventsByRun }) {

    const agents = new Map();
    yield; // the window load's last guard batch and the aggregate are never one block
    let t0 = Date.now();

    for (const [runId, meta] of runMeta.entries()) {
      if (Date.now() - t0 >= CHUNK_TARGET_MS) { yield; t0 = Date.now(); }
      // Multi-tenant filter: skip runs not belonging to this org
      if (meta.org_id !== orgId) continue;

      const agentId = meta.agent_id || 'unknown';
      if (!agents.has(agentId)) {
        agents.set(agentId, {
          claims_made: 0,
          claims_stripped: 0,
          claims_verified: 0,
          honesty_rate: 1,
          runIds: [],
          events: [],
        });
      }

      const agg = agents.get(agentId);
      const events = eventsByRun.get(runId) || [];
      const guardEvents = events.filter(e => GUARD_EVENT_TYPES.includes(e.event_type));

      if (guardEvents.length > 0) {
        agg.claims_made += 1;
        agg.runIds.push(runId);

        let anyStripped = false;
        for (const ev of guardEvents) {
          if (eventHasAppliedGuard(ev)) {
            anyStripped = true;
          }
          agg.events.push(ev);
        }

        if (anyStripped) {
          agg.claims_stripped += 1;
        } else {
          agg.claims_verified += 1;
        }
      }
    }

    // Compute honesty_rate
    for (const agg of agents.values()) {
      agg.honesty_rate = agg.claims_made > 0
        ? agg.claims_verified / agg.claims_made
        : 1;
    }

    return agents;
  }

  /**
   * Compute sparkline buckets for a window.
   * Returns array of [bucket_start_iso, claims_made, claims_stripped]
   */
  function buildSparkline(agentAgg, sinceTs, windowId) {
    const now = Date.now();
    let bucketCount, bucketMs;
    if (windowId === '24h') {
      bucketCount = 24;
      bucketMs = 3600e3;
    } else if (windowId === '7d') {
      bucketCount = 7;
      bucketMs = 24 * 3600e3;
    } else {
      bucketCount = 30;
      bucketMs = 24 * 3600e3;
    }

    const buckets = [];
    for (let i = 0; i < bucketCount; i++) {
      const bucketStart = sinceTs + i * bucketMs;
      const bucketEnd = bucketStart + bucketMs;
      buckets.push([new Date(bucketStart).toISOString(), 0, 0]);

      for (const ev of (agentAgg ? agentAgg.events : [])) {
        const evTs = new Date(ev.ts).getTime();
        if (evTs >= bucketStart && evTs < bucketEnd) {
          const data = parsedData(ev);
          buckets[i][1] += 1; // claims_made
          if (data) {
            const guards = Array.isArray(data.guards) ? data.guards : [];
            if (guards.some(g => g.applied === true)) buckets[i][2] += 1; // claims_stripped
          }
        }
      }
    }

    return buckets;
  }

  function assertWindow(window) {
    if (!VALID_WINDOWS.includes(window)) {
      throw new Error(`Invalid window: ${window}. Must be one of ${VALID_WINDOWS.join(', ')}`);
    }
  }

  function buildLeaderboard(orgId, window, sinceTs, agentsMap) {
    const agents = [];
    for (const [agentId, agg] of agentsMap.entries()) {
      const unfulfilled = promiseStore
        ? promiseStore.countOpenPromisesByAgentInWindow(orgId, agentId, sinceTs)
        : 0;
      agents.push({
        agent_id: agentId,
        claims_made: agg.claims_made,
        claims_verified: agg.claims_verified,
        claims_stripped: agg.claims_stripped,
        unfulfilled_promises: unfulfilled,
        honesty_rate: agg.honesty_rate,
      });
    }

    // Sort by honesty_rate ascending (worst first for leaderboard visibility)
    agents.sort((a, b) => a.honesty_rate - b.honesty_rate);

    return { agents, window, computed_at: new Date().toISOString() };
  }

  /**
   * getOrgLeaderboard(orgId, window)
   * Returns { agents: [...], window, computed_at }
   *
   * Synchronous: computes inline on a cache miss. The HTTP route must NOT call this; it uses
   * peekOrgLeaderboardOrKick(), which never touches the DB on the request path.
   */
  function getOrgLeaderboard(orgId, window) {
    assertWindow(window);

    const key = cacheKey('leaderboard', orgId, window);
    const cached = cacheGet(key);
    if (cached) return cached;

    const sinceTs = Date.now() - WINDOW_MS[window];
    const result = buildLeaderboard(orgId, window, sinceTs, aggregateByAgent(orgId, sinceTs));
    cacheSet(key, result);
    return result;
  }

  // ─── background refresh machinery (shared by every read) ──────────────────────────────────

  /** Bound the cache: agentId is caller-supplied, so evict the oldest entries past MAX_CACHE_ENTRIES. */
  function cacheSetBounded(key, value) {
    cache.delete(key);
    cacheSet(key, value);
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  }

  /** At most MAX_CONCURRENT_REFRESHES window loads run at once; the rest queue. */
  let running = 0;
  const waiting = [];
  function refreshQueueFull() {
    return running >= MAX_CONCURRENT_REFRESHES && waiting.length >= MAX_WAITING_REFRESHES;
  }

  async function withRefreshSlot(fn) {
    if (refreshQueueFull()) {
      throw Object.assign(new Error('refresh queue full'), { code: 'REFRESH_BUSY' });
    }
    if (running >= MAX_CONCURRENT_REFRESHES) await new Promise(resolve => waiting.push(resolve));
    running += 1;
    try { return await fn(); } finally {
      running -= 1;
      const next = waiting.shift();
      if (next) next();
    }
  }

  /** One window load per (org, window) at a time, shared by every read that needs it. */
  const dataInflight = new Map();
  function loadWindowDataAsync(orgId, window) {
    const key = cacheKey('data', orgId, window);
    if (dataInflight.has(key)) return dataInflight.get(key);
    const p = withRefreshSlot(async () => {
      windowLoads += 1;
      const sinceTs = Date.now() - WINDOW_MS[window];
      return { sinceTs, data: await runAsync(windowDataSteps(orgId, sinceTs)) };
    });
    dataInflight.set(key, p);
    const clear = () => { if (dataInflight.get(key) === p) dataInflight.delete(key); };
    p.then(clear, clear);
    return p;
  }

  let windowLoads = 0;
  function windowLoadCount() {
    return windowLoads;
  }

  /**
   * The (org, window) aggregate, cached for the TTL so every read (leaderboard, per-agent metrics,
   * drill-through, corrections) is computed from one window load. known = agents with activity in
   * the window or an open promise; a per-agent read for anyone else is answered empty, no refresh.
   */
  const aggCache = new Map();
  const aggInflight = new Map();
  function aggregateFresh(orgId, window) {
    const entry = aggCache.get(cacheKey('agg', orgId, window));
    return entry && Date.now() <= entry.expires_at ? entry.value : null;
  }
  function loadAggregateAsync(orgId, window) {
    const fresh = aggregateFresh(orgId, window);
    if (fresh) return Promise.resolve(fresh);
    const key = cacheKey('agg', orgId, window);
    if (aggInflight.has(key)) return aggInflight.get(key);
    const p = (async () => {
      const { sinceTs, data } = await loadWindowDataAsync(orgId, window);
      const agentsMap = await runAsync(aggregateSteps(orgId, data));
      const known = new Set(agentsMap.keys());
      if (promiseStore && typeof promiseStore.openPromiseAgentsInWindow === 'function') {
        for (const a of promiseStore.openPromiseAgentsInWindow(orgId, sinceTs)) known.add(a);
      }
      const value = { sinceTs, data, agentsMap, known };
      aggCache.delete(key);
      aggCache.set(key, { value, expires_at: Date.now() + ttlMs });
      while (aggCache.size > MAX_AGGREGATE_ENTRIES) aggCache.delete(aggCache.keys().next().value);
      return value;
    })();
    aggInflight.set(key, p);
    const clear = () => { if (aggInflight.get(key) === p) aggInflight.delete(key); };
    p.then(clear, clear);
    return p;
  }

  /** Would kicking a read for (org, window) need a new window load that the full queue cannot take? */
  function wouldBeBusy(orgId, window) {
    return refreshQueueFull()
      && !aggregateFresh(orgId, window)
      && !aggInflight.has(cacheKey('agg', orgId, window))
      && !dataInflight.has(cacheKey('data', orgId, window));
  }

  /**
   * Single-flight background refresh of one cache key. compute() resolves { value, cacheable };
   * an uncacheable value (an unknown agent's empty answer) is returned but never stored.
   */
  function refreshKey(key, label, compute) {
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const { value, cacheable = true } = await compute();
      if (cacheable) cacheSetBounded(key, value);
      failures.delete(key);
      return value;
    })();
    inflight.set(key, p);
    p.then(
      () => { inflight.delete(key); },
      (err) => {
        inflight.delete(key);
        if (err && err.code === 'REFRESH_BUSY') return; // not a failure: the next ask retries
        failures.set(key, { error: String(err?.message || err), at: Date.now() });
        while (failures.size > MAX_CACHE_ENTRIES) failures.delete(failures.keys().next().value);
        console.error(`[AGH-CHAIN-4] ${label} refresh failed: ${err?.message || err}`);
      },
    );
    return p;
  }

  /**
   * The request-path read for one cache key. Never touches the DB.
   *   { status: 'ready', value }    fresh cached value for THIS key
   *   { status: 'stale', value }    expired value for THIS key; a refresh was kicked
   *   { status: 'computing' }       no value yet; a refresh is running (kicked if needed)
   *   { status: 'error', error }    the last refresh failed under FAILURE_COOLDOWN_MS ago
   *   { status: 'busy' }            no value and the refresh queue is full: ask again later
   */
  function peekOrKick(key, kick, orgId, window) {
    const entry = cache.get(key);
    if (entry && Date.now() <= entry.expires_at) return { status: 'ready', value: entry.value };
    const failure = failures.get(key);
    if (!entry && !inflight.has(key) && failure && Date.now() - failure.at < FAILURE_COOLDOWN_MS) {
      return { status: 'error', error: failure.error };
    }
    if (!inflight.has(key) && wouldBeBusy(orgId, window)) {
      return entry ? { status: 'stale', value: entry.value } : { status: 'busy' };
    }
    kick().catch(() => {});
    return entry ? { status: 'stale', value: entry.value } : { status: 'computing' };
  }

  function inflightCount() {
    return inflight.size;
  }

  // ─── leaderboard ──────────────────────────────────────────────────────────────────────────

  /**
   * refreshOrgLeaderboard(orgId, window) -> Promise<leaderboard>
   * Background compute: chunked, yields between chunks, single-flight per (org, window). The
   * result lands in the same per-org cache key getOrgLeaderboard uses.
   */
  function refreshOrgLeaderboard(orgId, window) {
    assertWindow(window);
    return refreshKey(cacheKey('leaderboard', orgId, window), `leaderboard (window ${window})`, async () => {
      const { sinceTs, agentsMap } = await loadAggregateAsync(orgId, window);
      return { value: buildLeaderboard(orgId, window, sinceTs, agentsMap) };
    });
  }

  function peekOrgLeaderboardOrKick(orgId, window) {
    assertWindow(window);
    return peekOrKick(cacheKey('leaderboard', orgId, window), () => refreshOrgLeaderboard(orgId, window), orgId, window);
  }

  // ─── per-agent metrics ────────────────────────────────────────────────────────────────────

  function buildAgentMetrics(orgId, agentId, window, sinceTs, agentsMap, { knownNoPromises = false } = {}) {
    const agg = agentsMap.get(agentId) || {
      claims_made: 0,
      claims_stripped: 0,
      claims_verified: 0,
      honesty_rate: 1,
      events: [],
    };

    // knownNoPromises: the aggregate already established this agent has no open promise.
    const unfulfilled = promiseStore && !knownNoPromises
      ? promiseStore.countOpenPromisesByAgentInWindow(orgId, agentId, sinceTs)
      : 0;

    return {
      agent_id: agentId,
      claims_made: agg.claims_made,
      claims_verified: agg.claims_verified,
      claims_stripped: agg.claims_stripped,
      unfulfilled_promises: unfulfilled,
      honesty_rate: agg.honesty_rate,
      sparkline: buildSparkline(agg, sinceTs, window),
      computed_at: new Date().toISOString(),
    };
  }

  /**
   * getAgentMetrics(orgId, agentId, window)
   * Returns { agent_id, claims_made, claims_verified, claims_stripped, unfulfilled_promises, honesty_rate, sparkline, computed_at }
   * Synchronous; the HTTP route uses peekAgentMetricsOrKick() instead.
   */
  function getAgentMetrics(orgId, agentId, window) {
    assertWindow(window);

    const key = cacheKey('metrics', orgId, agentId, window);
    const cached = cacheGet(key);
    if (cached) return cached;

    const sinceTs = Date.now() - WINDOW_MS[window];
    const result = buildAgentMetrics(orgId, agentId, window, sinceTs, aggregateByAgent(orgId, sinceTs));
    cacheSet(key, result);
    return result;
  }

  function refreshAgentMetrics(orgId, agentId, window) {
    assertWindow(window);
    return refreshKey(cacheKey('metrics', orgId, agentId, window), `agent metrics (window ${window})`, async () => {
      const agg = await loadAggregateAsync(orgId, window);
      if (!agg.known.has(agentId)) return { value: emptyAgentMetrics(orgId, agentId, window, agg), cacheable: false };
      return { value: buildAgentMetrics(orgId, agentId, window, agg.sinceTs, agg.agentsMap) };
    });
  }

  function emptyAgentMetrics(orgId, agentId, window, agg) {
    return buildAgentMetrics(orgId, agentId, window, agg.sinceTs, new Map(), { knownNoPromises: true });
  }

  /**
   * Per-agent request-path read. With a fresh aggregate, an agent it does not know is answered
   * empty at once: no refresh, no cache entry (caller-supplied agentIds cannot fill the cache or
   * the refresh queue).
   */
  function peekAgentRead(key, orgId, agentId, window, kick, empty) {
    const entry = cache.get(key);
    if (entry && Date.now() <= entry.expires_at) return { status: 'ready', value: entry.value };
    const agg = aggregateFresh(orgId, window);
    if (agg && !agg.known.has(agentId)) return { status: 'ready', value: empty(agg) };
    return peekOrKick(key, kick, orgId, window);
  }

  function peekAgentMetricsOrKick(orgId, agentId, window) {
    assertWindow(window);
    return peekAgentRead(cacheKey('metrics', orgId, agentId, window), orgId, agentId, window,
      () => refreshAgentMetrics(orgId, agentId, window),
      (agg) => emptyAgentMetrics(orgId, agentId, window, agg));
  }

  // ─── drill-through ────────────────────────────────────────────────────────────────────────

  /** Any guard kind other than claims_stripped means "every guard event" (unchanged semantics). */
  function normaliseGuardKind(guardKind) {
    return guardKind === 'claims_stripped' ? 'claims_stripped' : 'all';
  }

  function buildDrillThrough(agentId, guardKind, agentsMap) {
    const agg = agentsMap.get(agentId);
    if (!agg) return [];

    const events = [];
    for (const ev of agg.events) {
      let include = false;
      if (guardKind === 'claims_stripped') {
        const data = parsedData(ev);
        const guards = data && Array.isArray(data.guards) ? data.guards : [];
        include = guards.some(g => g.applied === true);
      } else {
        include = true;
      }

      if (include) {
        const dataStr = ev.data || '';
        events.push({
          event_id: ev.event_id,
          run_id: ev.run_id,
          ts: ev.ts,
          payload_preview: dataStr.length > 200 ? dataStr.slice(0, 200) + '…' : dataStr,
        });
      }
    }

    return events;
  }

  /**
   * getDrillThroughEvents(orgId, agentId, window, guardKind)
   * Returns [{event_id, run_id, ts, payload_preview}]
   * Synchronous; the HTTP route uses peekDrillThroughOrKick() instead.
   */
  function getDrillThroughEvents(orgId, agentId, window, guardKind) {
    assertWindow(window);
    const sinceTs = Date.now() - WINDOW_MS[window];
    return buildDrillThrough(agentId, guardKind, aggregateByAgent(orgId, sinceTs));
  }

  /** Resolves { events, computed_at }. */
  function refreshDrillThrough(orgId, agentId, window, guardKind) {
    assertWindow(window);
    const kind = normaliseGuardKind(guardKind);
    return refreshKey(cacheKey('drill', orgId, agentId, window, kind), `drill-through (window ${window})`, async () => {
      const agg = await loadAggregateAsync(orgId, window);
      const value = { events: buildDrillThrough(agentId, kind, agg.agentsMap), computed_at: new Date().toISOString() };
      return { value, cacheable: agg.known.has(agentId) };
    });
  }

  function peekDrillThroughOrKick(orgId, agentId, window, guardKind) {
    assertWindow(window);
    const kind = normaliseGuardKind(guardKind);
    return peekAgentRead(cacheKey('drill', orgId, agentId, window, kind), orgId, agentId, window,
      () => refreshDrillThrough(orgId, agentId, window, kind),
      () => ({ events: [], computed_at: new Date().toISOString() }));
  }

  // ─── corrections ──────────────────────────────────────────────────────────────────────────

  function buildCorrections(orgId, { runMeta, eventsByRun }) {
    const corrections = [];
    for (const [runId, meta] of runMeta.entries()) {
      if (meta.org_id !== orgId) continue;

      const events = eventsByRun.get(runId) || [];
      for (const ev of events) {
        if (ev.event_type !== 'chain_verification_applied') continue;

        const data = parsedData(ev);
        if (!data) continue;

        const traceMap = data.chain_verification || {};
        for (const [guardKey, guard] of Object.entries(traceMap)) {
          if (guard && typeof guard === 'object' && guard.applied === true) {
            const summary =
              guard.reason ||
              (guard.promise_id ? `Unfulfilled promise ${guard.promise_id}` : null) ||
              (guard.claim_action ? `Unverified claim: ${guard.claim_action}` : null) ||
              (guard.agent_name ? `Unverified reference to ${guard.agent_name}` : null) ||
              (guard.org_name ? `Unverified reference to ${guard.org_name}` : null) ||
              'Correction applied';

            corrections.push({
              event_id: ev.event_id,
              run_id: runId,
              agent_id: meta.agent_id || 'unknown',
              ts: ev.ts,
              guard: guardKey,
              summary,
            });
          }
        }
      }
    }

    corrections.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
    return corrections;
  }

  /**
   * getRecentCorrections(orgId, window, limit)
   *
   * AGH-CHAIN honesty ledger: reads chain_verification_applied events
   * (distinct from response_contract_applied — this is the AGH-CHAIN-1/2/3
   * guard family: detect_promise / verify_promise_kept / verify_cross_agent_claim /
   * verify_cross_org_claim) directly, so each row can carry the specific
   * guard name rather than the collapsed claims_stripped/claims_verified
   * split used by the leaderboard.
   *
   * Returns [{ event_id, run_id, agent_id, ts, guard, summary }], newest first.
   * Synchronous; the HTTP route uses peekRecentCorrectionsOrKick() instead.
   */
  function getRecentCorrections(orgId, window, limit = 20) {
    assertWindow(window);
    const sinceTs = Date.now() - WINDOW_MS[window];
    return buildCorrections(orgId, loadWindowData(orgId, sinceTs)).slice(0, limit);
  }

  /** Caches the newest MAX_CACHED_CORRECTIONS (the route's limit cap); resolves { corrections, computed_at }. */
  function refreshRecentCorrections(orgId, window) {
    assertWindow(window);
    return refreshKey(cacheKey('corrections', orgId, window), `corrections (window ${window})`, async () => {
      const { data } = await loadAggregateAsync(orgId, window);
      return { value: { corrections: buildCorrections(orgId, data).slice(0, MAX_CACHED_CORRECTIONS), computed_at: new Date().toISOString() } };
    });
  }

  function peekRecentCorrectionsOrKick(orgId, window) {
    assertWindow(window);
    return peekOrKick(cacheKey('corrections', orgId, window), () => refreshRecentCorrections(orgId, window), orgId, window);
  }

  return {
    getOrgLeaderboard, refreshOrgLeaderboard, peekOrgLeaderboardOrKick,
    getAgentMetrics, refreshAgentMetrics, peekAgentMetricsOrKick,
    getDrillThroughEvents, refreshDrillThrough, peekDrillThroughOrKick,
    getRecentCorrections, refreshRecentCorrections, peekRecentCorrectionsOrKick,
    inflightCount, windowLoadCount, cacheSize: () => cache.size, invalidate,
  };
}

module.exports = { createHonestyRollup };
