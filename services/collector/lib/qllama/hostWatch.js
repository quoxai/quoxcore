'use strict';
/**
 * QLLAMA-AWARE: the server-side watch of every org's Ollama hosts, and the LUCID feed `qllama`
 * (Quoxify dimension 21, AWARE). A collector loop, never a browser timer.
 *
 * Which orgs: those auth lists as holding at least one local inference host credential
 * (POST /api/setup/internal/inference-host-orgs), that have the local-inference plugin
 * (licenseGate.licenseVerdict), and whose service-side host listing returns at least one host.
 *
 * Which hosts: lib/inferenceHosts.js listForService (auth's org-scoped, metadata-only listing, each id
 * re-checked through the org-verified resolve-by-id; secret-free views). Probes go through
 * lib/qllama/status.js `watch` (version + ps): the same egress gate, redirect refusal, per-call time
 * limit and 1 MB answer cap as `quox llama status`. LM Studio and vLLM hosts are tracked as not_probed.
 *
 * Scheduler triad (house rule after the 2026-08-30 CPU incident):
 *   - failure accounting: unreachable, refused by the egress gate, vault read failures, licence checks
 *     that could not run and org listings that failed are each their own count, apart from a host that
 *     answered with no model loaded (up_empty);
 *   - backoff: a failing host is probed at the org interval, then doubling, capped at 15 minutes;
 *   - nothing retired silently: a host that stays unreachable stays reported and is still probed at the
 *     cap. A host removed from the vault is retracted from LUCID, never just forgotten.
 *
 * LUCID, on feed `qllama`, subject qllama:host:<credential id>:
 *   - a heartbeat per watched org (at most once a minute, ttl 3x the interval, never under 180 s); a
 *     vault or licence read failure rides on it as `error`, so the feed shows failing, not live;
 *   - an event only on a real transition. One failed probe is not one: a host is "unreachable" only after
 *     2 failures in a row. Down over 10 minutes is raised once more at medium salience; recovery is low;
 *   - the host's label, never its address (a label that is an address becomes "a local model host");
 *   - restart: state is in memory and re-derived from scratch. The first confirmed observation after boot
 *     is compared with what LUCID already shows: the same, nothing is written; different, it is corrected
 *     once. A host LUCID never showed is only raised once it has been down 10 minutes.
 * Summaries are constant per state (no volatile numbers); the changing values ride in state.
 *
 * Push-aware (QLLAMA P4): with deps.telemetry (lib/qllama/telemetry.js store), a host whose last pushed
 * snapshot in THIS org is younger than 2 x the org interval is not probed over HTTP: the push is the proof
 * it is up (counted as push_fresh) and it settles through the same path as a probe. A push that goes stale
 * means the next due tick probes again. A telemetry read that throws is counted (telemetry_failures) and the
 * host is probed as if no push existed. A host backed off after failures is checked for a fresh push every
 * tick, so a recovering host that pushes is seen at once.
 */

const { createQllamaStatus } = require('./status.js');

const FEED = 'qllama';
const PLUGIN_ID = 'local-inference';
const SETTING_KEY = 'QLLAMA_WATCH_INTERVAL_S';
const DEFAULT_INTERVAL_S = 60;
const INTERVAL_RANGE_S = [15, 3600];
const MAX_BACKOFF_MS = 15 * 60 * 1000;
const DOWN_AFTER_FAILURES = 2;
const LONG_DOWN_MS = 10 * 60 * 1000;
const TICK_MS = 15 * 1000;
const SETTLE_MS = 60 * 1000;
const ORG_REFRESH_MS = 5 * 60 * 1000;
const HOST_REFRESH_MS = 5 * 60 * 1000;
const HEARTBEAT_EVERY_MS = 60 * 1000;
const LIST_RETRY_MS = 60 * 1000;
const MIN_HEARTBEAT_TTL_S = 180;
const RESOLVE_CACHE_MS = 5 * 60 * 1000;
const GENERIC_LABEL = 'a local model host';
const PROBED_ENGINES = new Set(['ollama']);
const ACTOR = { type: 'system', id: 'qllama', name: 'QLLAMA host watch' };

/** The org's probe interval in seconds (setting QLLAMA_WATCH_INTERVAL_S, default 60). Never throws. */
function intervalFor(getSetting, orgId) {
  try {
    const r = getSetting(orgId, SETTING_KEY);
    const raw = r && r.value;
    if (raw == null || raw === '') return DEFAULT_INTERVAL_S;
    const n = Number(raw);
    return Number.isInteger(n) && n >= INTERVAL_RANGE_S[0] && n <= INTERVAL_RANGE_S[1] ? n : DEFAULT_INTERVAL_S;
  } catch { return DEFAULT_INTERVAL_S; }
}

/** Delay before the next probe after `failures` consecutive failures (0 = healthy). */
function nextDelayMs(intervalS, failures) {
  const base = intervalS * 1000;
  if (!failures || failures <= 1) return base;
  return Math.min(base * 2 ** (failures - 1), MAX_BACKOFF_MS);
}

/**
 * Wrap resolveCredentialById with a short in-memory TTL cache keyed on org + id, so a watch every
 * minute is not a vault decrypt (and a credential-release audit row) every minute per host. A miss is
 * never cached. Process memory only, like the resolve result itself.
 */
function createResolveCache(resolve, { ttlMs = RESOLVE_CACHE_MS, now = Date.now, max = 500 } = {}) {
  const cache = new Map();
  return async function cachedResolve(id, orgId) {
    const key = `${orgId}\u0000${id}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const value = await resolve(id, orgId);
    if (value) {
      if (cache.size >= max) cache.delete(cache.keys().next().value);
      cache.set(key, { at: now(), value });
    } else cache.delete(key);
    return value;
  };
}

const IPV4 = /\b\d{1,3}(\.\d{1,3}){3}\b/;
function safeLabel(name, origin) {
  const n = typeof name === 'string' ? name.trim().slice(0, 80) : '';
  if (!n) return GENERIC_LABEL;
  if (n.includes('://') || IPV4.test(n) || /^[0-9a-f:]+$/i.test(n) && n.includes(':') || /^\[.*\]/.test(n)) return GENERIC_LABEL;
  try {
    if (origin && new URL(origin).hostname.toLowerCase() === n.toLowerCase()) return GENERIC_LABEL;
  } catch { /* origin unparsable: keep the label */ }
  return n;
}

/** Plain words for why a probe failed. Never echoes the error text (it could carry an address). */
function reasonWords(row) {
  const first = (row && row.errors && (row.errors.version || row.errors.ps)) || (row && row.error && row.error.message) || '';
  if (/no answer within/.test(first)) return 'it did not answer in time';
  if (/ECONNREFUSED/.test(first)) return 'the connection was refused';
  if (/EHOSTUNREACH|ENETUNREACH/.test(first)) return 'the network could not reach it';
  if (/ENOTFOUND|EAI_AGAIN/.test(first)) return 'its name did not resolve';
  const http = /HTTP (\d{3})/.exec(first);
  if (http) return `it answered HTTP ${http[1]}`;
  if (/redirect/.test(first)) return 'it answered with a redirect';
  return 'it could not be reached';
}

/**
 * @param {object} deps
 * @param {{ listForService(orgId), getForOrg(id, orgId) }} deps.hosts  lib/inferenceHosts.js instance
 * @param {() => Promise<string[]>} deps.listOrgs  orgs that hold a host credential (service-side)
 * @param {(orgId, pluginId) => Promise<{licensed, unavailable}>} deps.licenseVerdict
 * @param {Function} [deps.fetchImpl]
 * @param {(ev) => object|null} deps.emit  lib/lucid/emit.js emit (never throws; null = not written)
 * @param {{ isReady(), getSubject(org, subject), declareExpected(org, feeds) }} deps.journal
 * @param {(orgId, key) => { value }} deps.getSetting  configResolver.getSetting
 * @param {() => number} [deps.now]
 * @param {number} [deps.timeoutMs]
 * @param {(msg) => void} [deps.log]
 * @param {{ latest(orgId, hostId) }} [deps.telemetry]  pushed telemetry; a fresh push replaces the HTTP probe
 */
function createHostWatch(deps = {}) {
  const { hosts, listOrgs, licenseVerdict, emit, journal, getSetting } = deps;
  if (!hosts || typeof hosts.listForService !== 'function' || typeof listOrgs !== 'function'
    || typeof licenseVerdict !== 'function' || typeof emit !== 'function') {
    throw new TypeError('createHostWatch needs hosts.listForService, listOrgs, licenseVerdict and emit');
  }
  const now = deps.now || Date.now;
  const log = deps.log || ((m) => console.warn(m));
  const settingOf = typeof getSetting === 'function' ? getSetting : () => ({ value: '' });
  const telemetry = deps.telemetry && typeof deps.telemetry.latest === 'function' ? deps.telemetry : null;

  const orgs = new Map(); // orgId -> { recs: Map<id, rec>, viewsAt, lastBeat, beatError, expected }
  let orgIds = [];
  let orgIdsAt = -Infinity;
  let running = false;
  const totals = { ticks: 0, probes: 0, up: 0, up_empty: 0, failures: 0, refused: 0, not_probed: 0, vault_failures: 0, license_failures: 0, org_list_failures: 0, events: 0, emit_failures: 0, push_fresh: 0, telemetry_failures: 0 };

  const status = createQllamaStatus({
    hosts: {
      // The watch's own view: the cached service listing for the org (no user session involved).
      listForOrg: async (orgId) => {
        const o = orgs.get(orgId);
        return o ? Array.from(o.recs.values()).map((r) => r.view) : [];
      },
      getForOrg: (id, orgId) => hosts.getForOrg(id, orgId),
    },
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
    now,
  });

  const subjectOf = (rec) => `qllama:host:${rec.id}`;

  function shownInLucid(orgId, rec) {
    try {
      if (!journal || typeof journal.getSubject !== 'function' || (journal.isReady && !journal.isReady())) return null;
      const s = journal.getSubject(orgId, subjectOf(rec));
      return s && !s.resolved_at ? s : null;
    } catch (err) {
      log(`[QLLAMA-AWARE] could not read the LUCID subject for a host: ${err && err.message}`);
      return null;
    }
  }

  function write(ev, st) {
    const r = emit(ev);
    if (r == null) { st.emit_failures += 1; return false; }
    if (ev.kind !== 'heartbeat') st.events += 1;
    return true;
  }

  function emitState(orgId, rec, st) {
    const long = rec.state === 'unreachable' && rec.escalated;
    const summary = rec.state === 'up' ? `${rec.label} is answering again`
      : rec.state === 'refused' ? `${rec.label} is not allowed by the network rules`
        : long ? `${rec.label} has not answered for over 10 minutes`
          : `${rec.label} stopped answering`;
    return write({
      org_id: orgId, ledger: 'vital', kind: 'state', subject: subjectOf(rec), source: { feed: FEED },
      summary,
      state: {
        status: rec.state, since: rec.since, label: rec.label, engine: rec.engine,
        consecutive_failures: rec.consecutive_failures, last_ok: rec.last_ok,
        ollama_version: rec.ollama_version, loaded_models: rec.loaded_models,
        ...(rec.state === 'up' ? {} : { reason: rec.reason }),
        down_long: long ? 'true' : 'false',
        salience: long ? 'medium' : 'low',
        actor: ACTOR,
      },
      salience: { needs: 'none', gates: [] },
    }, st);
  }

  /** A confirmed state change (or the first confirmed state after boot). */
  function settle(orgId, rec, next, st) {
    const prev = rec.state;
    if (prev === next && rec.baselined) return;
    rec.state = next;
    if (next === 'unreachable') rec.since = rec.firstFailureAt != null ? rec.firstFailureAt : now();
    else rec.since = now();
    rec.escalated = false;
    if (!rec.baselined) {
      rec.baselined = true;
      const shown = shownInLucid(orgId, rec);
      if (!shown) return; // never shown: say nothing now (an outage is raised at 10 minutes)
      if (shown.status === next) {
        // Re-derived after a restart: keep what LUCID already said, including when it began.
        if (Number.isFinite(shown.status_since)) rec.since = shown.status_since;
        rec.escalated = next === 'unreachable' && !!(shown.state && shown.state.down_long === 'true');
        return;
      }
      emitState(orgId, rec, st); // LUCID shows something else: correct it once
      return;
    }
    emitState(orgId, rec, st);
  }

  function newRec(view) {
    return {
      id: view.id, view, engine: view.engine, label: safeLabel(view.name, view.base_url),
      state: 'not_probed', since: null, consecutive_failures: 0, last_ok: null, ollama_version: null,
      loaded_models: null, reason: null, next_due: 0, baselined: false, escalated: false, firstFailureAt: null,
    };
  }

  async function refreshHosts(orgId, o, st) {
    let views;
    try {
      views = await hosts.listForService(orgId);
    } catch (err) {
      st.vault_failures += 1;
      o.beatError = 'could not read the local model hosts from the vault';
      // Retry the listing in a minute, not every 15 s tick; hosts already known keep being watched.
      o.viewsAt = now() - HOST_REFRESH_MS + LIST_RETRY_MS;
      log(`[QLLAMA-AWARE] host listing failed for an org (counted as a vault failure): ${err && err.message}`);
      return false;
    }
    o.viewsAt = now();
    o.beatError = null;
    const seen = new Set();
    for (const v of Array.isArray(views) ? views : []) {
      if (!v || !v.id) continue;
      seen.add(v.id);
      const rec = o.recs.get(v.id);
      if (rec) { rec.view = v; rec.label = safeLabel(v.name, v.base_url); rec.engine = v.engine; } else o.recs.set(v.id, newRec(v));
    }
    for (const [id, rec] of o.recs) {
      if (seen.has(id)) continue;
      o.recs.delete(id);
      // Removed from the vault: retract what LUCID shows, never leave a zombie "unreachable".
      if (shownInLucid(orgId, rec)) {
        write({ org_id: orgId, ledger: 'vital', kind: 'retract', subject: subjectOf(rec), source: { feed: FEED },
          state: { status: 'removed', outcome: 'removed', label: rec.label, actor: ACTOR } }, st);
      }
    }
    return true;
  }

  async function probe(orgId, rec, intervalS, st) {
    let row;
    try {
      const r = await status.watch(orgId, null, { hostId: rec.id });
      row = r && r.hosts && r.hosts[0];
    } catch (err) {
      row = null;
      log(`[QLLAMA-AWARE] probe could not run for a host (counted as a vault failure): ${err && err.message}`);
    }
    const t = now();
    if (!row || (row.error && row.error.code === 'host_unresolved')) {
      st.vault_failures += 1;
      rec.next_due = t + intervalS * 1000;
      return;
    }
    st.probes += 1;
    if (row.error && row.error.code === 'blocked_egress') {
      st.refused += 1;
      rec.consecutive_failures = 0;
      rec.firstFailureAt = null;
      rec.reason = 'the egress rules refuse its address';
      rec.next_due = t + intervalS * 1000;
      settle(orgId, rec, 'refused', st);
      return;
    }
    if (row.reachable) {
      const loaded = Array.isArray(row.loaded) ? row.loaded.length : null;
      st.up += 1;
      if (loaded === 0) st.up_empty += 1;
      rec.consecutive_failures = 0;
      rec.firstFailureAt = null;
      rec.last_ok = t;
      rec.reason = null;
      if (row.ollama_version) rec.ollama_version = row.ollama_version;
      rec.loaded_models = loaded;
      rec.next_due = t + intervalS * 1000;
      settle(orgId, rec, 'up', st);
      return;
    }
    st.failures += 1;
    rec.consecutive_failures += 1;
    if (rec.consecutive_failures === 1) rec.firstFailureAt = t;
    rec.reason = reasonWords(row);
    rec.next_due = t + nextDelayMs(intervalS, rec.consecutive_failures);
    if (rec.consecutive_failures >= DOWN_AFTER_FAILURES) settle(orgId, rec, 'unreachable', st);
  }

  /**
   * The host's last push in THIS org, when it is younger than 2 x the interval; else null. A read that
   * throws is counted apart (telemetry_failures) and answers null, so the host is probed instead.
   */
  function freshPush(orgId, rec, intervalS, st) {
    if (!telemetry) return null;
    let l;
    try { l = telemetry.latest(orgId, rec.id); } catch (err) {
      st.telemetry_failures += 1;
      log(`[QLLAMA-AWARE] telemetry read failed for a host (counted; probing instead): ${err && err.message}`);
      return null;
    }
    const at = l && Number(l.received_at);
    if (!Number.isFinite(at)) return null;
    const age = now() - at;
    return age >= 0 && age < 2 * intervalS * 1000 ? l : null;
  }

  /** A fresh push stands in for a successful probe: up, through the same settle path. */
  function pushUp(orgId, rec, push, intervalS, st) {
    const t = now();
    st.push_fresh += 1;
    rec.consecutive_failures = 0;
    rec.firstFailureAt = null;
    rec.last_ok = Number(push.received_at);
    rec.reason = null;
    const loaded = push.summary && typeof push.summary.loaded_models === 'number' ? push.summary.loaded_models : null;
    if (loaded !== null) rec.loaded_models = loaded;
    rec.next_due = t + intervalS * 1000;
    settle(orgId, rec, 'up', st);
  }

  function heartbeat(orgId, o, intervalS, st, force) {
    const t = now();
    const err = o.beatError || null;
    if (!force && o.lastBeat != null && t - o.lastBeat < HEARTBEAT_EVERY_MS && err === o.lastBeatError) return;
    o.lastBeat = t;
    o.lastBeatError = err;
    write({ org_id: orgId, kind: 'heartbeat', ttl_s: Math.max(MIN_HEARTBEAT_TTL_S, 3 * intervalS), source: { feed: FEED }, ...(err ? { error: err } : {}) }, st);
  }

  async function tickOrg(orgId, st) {
    let verdict;
    try { verdict = await licenseVerdict(orgId, PLUGIN_ID); } catch { verdict = { licensed: false, unavailable: true }; }
    const known = orgs.get(orgId);
    if (!verdict || !verdict.licensed) {
      if (verdict && verdict.unavailable) {
        st.license_failures += 1;
        if (known && known.expected) { known.beatError = 'could not check the local-inference licence'; heartbeat(orgId, known, intervalFor(settingOf, orgId), st); }
        return;
      }
      orgs.delete(orgId); // plugin off: not watched
      return;
    }
    const o = known || { recs: new Map(), viewsAt: -Infinity, lastBeat: null, lastBeatError: null, beatError: null, expected: false };
    if (!known) orgs.set(orgId, o);
    if (o.beatError === 'could not check the local-inference licence') o.beatError = null;
    const intervalS = intervalFor(settingOf, orgId);
    if (now() - o.viewsAt >= HOST_REFRESH_MS || (!o.recs.size && now() - o.viewsAt >= LIST_RETRY_MS)) {
      const ok = await refreshHosts(orgId, o, st);
      if (!ok && !o.recs.size) { heartbeat(orgId, o, intervalS, st); return; }
    }
    if (!o.recs.size) return; // plugin on, no hosts: nothing to watch (listing retried once a minute)
    st.orgs += 1;
    if (!o.expected) {
      try { if (journal && typeof journal.declareExpected === 'function') journal.declareExpected(orgId, [FEED]); o.expected = true; }
      catch (err) { log(`[QLLAMA-AWARE] could not declare the qllama feed expected: ${err && err.message}`); }
    }

    const due = [];
    for (const rec of o.recs.values()) {
      if (!PROBED_ENGINES.has(rec.engine)) { st.not_probed += 1; continue; }
      const isDue = rec.next_due <= now();
      // A backed-off failing host is checked for a fresh push every tick, not only when its probe is due.
      if (telemetry && (isDue || rec.consecutive_failures > 0)) {
        const push = freshPush(orgId, rec, intervalS, st);
        if (push) { pushUp(orgId, rec, push, intervalS, st); continue; }
      }
      if (isDue) due.push(rec);
    }
    await Promise.all(due.map((rec) => probe(orgId, rec, intervalS, st)));

    // Down for over 10 minutes: raise it once more, as soon as the time has passed (not at the next
    // backed-off probe).
    const t = now();
    for (const rec of o.recs.values()) {
      if (rec.state === 'unreachable' && !rec.escalated && rec.since != null && t - rec.since >= LONG_DOWN_MS) {
        rec.escalated = true;
        emitState(orgId, rec, st);
      }
    }
    heartbeat(orgId, o, intervalS, st);
  }

  async function tick() {
    const st = { orgs: 0, probes: 0, up: 0, up_empty: 0, failures: 0, refused: 0, not_probed: 0, vault_failures: 0, license_failures: 0, org_list_failures: 0, events: 0, emit_failures: 0, push_fresh: 0, telemetry_failures: 0 };
    if (running) return { ...st, skipped: true };
    running = true;
    try {
      if (now() - orgIdsAt >= ORG_REFRESH_MS) {
        try {
          const ids = await listOrgs();
          orgIds = Array.isArray(ids) ? [...new Set(ids.filter(Boolean).map(String))] : [];
          orgIdsAt = now();
          for (const id of [...orgs.keys()]) if (!orgIds.includes(id)) orgs.delete(id);
        } catch (err) {
          st.org_list_failures += 1;
          log(`[QLLAMA-AWARE] org listing failed (counted; keeping the last known orgs): ${err && err.message}`);
        }
      }
      for (const orgId of orgIds) {
        try { await tickOrg(orgId, st); } catch (err) {
          st.vault_failures += 1;
          log(`[QLLAMA-AWARE] tick failed for an org (counted): ${err && err.message}`);
        }
      }
    } finally {
      running = false;
    }
    totals.ticks += 1;
    for (const k of Object.keys(st)) if (k !== 'orgs' && k in totals) totals[k] += st[k];
    const bad = st.failures + st.vault_failures + st.license_failures + st.org_list_failures + st.emit_failures;
    if (bad) log(`[QLLAMA-AWARE] tick: ${st.probes} probed, ${st.up} up (${st.up_empty} with nothing loaded), ${st.failures} unreachable, ${st.refused} refused, ${st.vault_failures} vault, ${st.license_failures} licence, ${st.org_list_failures} org-list, ${st.emit_failures} LUCID write failures`);
    return st;
  }

  /** Secret-free per-host state for one org (no address, no credential). */
  function snapshot(orgId) {
    const o = orgs.get(orgId);
    if (!o) return [];
    return Array.from(o.recs.values()).map((r) => ({
      id: r.id, label: r.label, engine: r.engine, state: r.state, since: r.since,
      consecutive_failures: r.consecutive_failures, last_ok: r.last_ok, ollama_version: r.ollama_version,
      loaded_models: r.loaded_models, next_due: r.next_due,
    }));
  }

  /** Start the loop: first tick after a settle, then one tick at a time (never overlapping), unref'd. */
  function start({ settleMs = SETTLE_MS, tickMs = TICK_MS, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout } = {}) {
    let timer = null;
    let stopped = false;
    const loop = async () => {
      if (stopped) return;
      try { await tick(); } catch (err) { log(`[QLLAMA-AWARE] tick threw (counted as a failure): ${err && err.message}`); totals.vault_failures += 1; }
      if (stopped) return;
      timer = setTimeoutFn(loop, tickMs);
      if (timer && timer.unref) timer.unref();
    };
    timer = setTimeoutFn(loop, settleMs);
    if (timer && timer.unref) timer.unref();
    return { stop() { stopped = true; if (timer) clearTimeoutFn(timer); } };
  }

  return { tick, snapshot, start, totals };
}

module.exports = {
  createHostWatch, createResolveCache, nextDelayMs, intervalFor, safeLabel, reasonWords,
  FEED, PLUGIN_ID, SETTING_KEY, DEFAULT_INTERVAL_S, LONG_DOWN_MS, MAX_BACKOFF_MS, DOWN_AFTER_FAILURES,
  HEARTBEAT_EVERY_MS, MIN_HEARTBEAT_TTL_S,
};
