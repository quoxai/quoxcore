'use strict';
/**
 * QLLAMA P2: handlers for the read-only /api/v1/llama/* routes (wired in server.js behind
 * requireServiceOrUserAuth() and requirePluginEntitlement('local-inference')).
 *
 *   GET /api/v1/llama/hosts               the org's local inference hosts (no probe)
 *   GET /api/v1/llama/status[?host=<id>]  version + loaded + installed per host
 *   GET /api/v1/llama/models[?host=<id>]  installed models per host
 *   GET /api/v1/llama/ps[?host=<id>]      loaded models per host
 *   GET /api/v1/llama/fit?host=<id>&model=<name>  QLLAMA P6: would it fit and is it allowed (lib/qllama/lifecycle.js
 *                                         fitReport; GETs /api/ps and /api/tags on the host, nothing is loaded)
 *   GET /api/v1/llama/why[?host=<id>]     QLLAMA P5: "why is it slow?" for one host (lib/qllama/why.js explainHost over one
 *                                         status probe + the pushed telemetry, latest and the last 60 min); no host = the
 *                                         org's first host
 *   GET /api/v1/llama/history[?agent&model&host&kind&since&limit]  QLLAMA P3: the flight recorder's calls, newest first
 *                                         (lib/qllama/inferenceCalls.js listCalls); since = ISO or 1h/24h/7d, limit
 *                                         default 50, capped at 500
 *   GET /api/v1/llama/queue[?host=<id>]   QLLAMA P7: admission queues per host and pool (lib/qllama/admission.js snapshot):
 *                                         slots, in use, waiting per lane, oldest wait, timeouts and rejections
 *   GET /api/v1/llama/top[?since&by]      QLLAMA P3: calls, tokens, errors and latency per model|agent|host since (default
 *                                         24h; lib/qllama/inferenceCalls.js summary)
 *   POST /api/v1/llama/bench              QLLAMA P8: propose a bench {host_id, model, workload}: handed to the governed
 *                                         llama_bench tool (deps.proposeBench, server.js executeTool as agent qllama), so the
 *                                         fit and policy check and the approval card are exactly the tool's; held = 202
 *   GET /api/v1/llama/benches[?host&model&limit]  QLLAMA P8: the org's kept benches, newest first (lib/qllama/benchStore.js;
 *                                         limit default 20, at most 200); no host address is stored or returned
 *   GET /api/v1/llama/benches/:id         QLLAMA P8: one bench of the caller org (another org's id is 404)
 *
 * The org is req.user.org_id, nothing else: an org in the query or body is ignored. Hosts
 * are listed through the vault with the caller's own session, so a service-key caller
 * (no user session) is refused with 403 rather than given another path in.
 */

const { InferenceHostError } = require('../inferenceHosts.js');
const { explainHost } = require('./why.js');

const HOST_ID_MAX = 128;
const MODEL_MAX = 200;
// lib/qllama/lifecycle.js refusal codes -> HTTP status for the fit read.
const FIT_STATUS = { host_not_found: 404, org_context_required: 400, host_id_required: 400, invalid_model: 400, invalid_action: 400,
  engine_not_supported: 400, blocked_egress: 403, host_unreachable: 502 };
// QLLAMA P5: the why read hands the explainer the last hour of the 24 h history, no more.
const WHY_HISTORY_MS = 60 * 60 * 1000;
// QLLAMA P3: the flight recorder reads.
const HISTORY_DEFAULT_LIMIT = 50;
const HISTORY_MAX_LIMIT = 500;
const TOP_DEFAULT_SINCE = '24h';
const TOP_BY = ['model', 'agent', 'host'];
const CALL_KINDS = ['chat', 'embed', 'bench_generate', 'bench_embed'];
const FILTER_MAX = 200;
const RELATIVE_UNIT_MS = { m: 60000, h: 3600000, d: 86400000, w: 7 * 86400000 };
const RELATIVE_RE = /^(\d{1,6})([mhdw])$/;
// QLLAMA P4: energy estimate per call from the pushed telemetry history (package_w: one point per minute per host).
const MINUTE_MS = 60000;
const ENERGY_POINT_WINDOW_MS = 2 * MINUTE_MS;
const TELEMETRY_KEEP_MS = 24 * 60 * 60 * 1000; // lib/qllama/telemetry.js HISTORY_KEEP_MS: no point is older than this
const ENERGY_TIMING_SLACK_MS = 60 * MINUTE_MS; // calls recorded at their end; a start minute's calls can end this much later
const ENERGY_NOTE = 'energy_j_est is an estimate: host power at that minute x call time, shared between calls in that minute; not a meter reading';
const round1 = (n) => Math.round(n * 10) / 10;
const startOf = (row) => Number(row.ts) - (Number.isFinite(Number(row.latency_ms)) && row.latency_ms != null ? Number(row.latency_ms) : 0);
const minuteOf = (ms) => Math.floor(ms / MINUTE_MS) * MINUTE_MS;
// QLLAMA P8: the bench reads and the propose refusals.
const BENCH_DEFAULT_LIMIT = 20;
const BENCH_MAX_LIMIT = 200;
const BENCH_ID_MAX = 64;
const WORKLOAD_MAX = 16;
const BENCH_STATUS = { ...FIT_STATUS, model_does_not_fit: 409, bench_in_progress: 409, cloud_model_refused: 403, model_not_allowlisted: 403,
  policy_unavailable: 503, model_not_installed: 404, invalid_workload: 400, invalid_keep_alive: 400, model_required: 400,
  qllama_lifecycle_unavailable: 503,
  // Watch-only hosts (lib/qllama/lifecycle.js writeGuard): refused by policy 403, the list or a name check unavailable 503.
  host_watch_only: 403, host_protected: 403, protected_list_unavailable: 503, protected_host_unresolvable: 503 };

/**
 * since as ms: a relative window ('30m', '1h', '24h', '7d', '2w') back from now, or an ISO time. -> number, null when
 * absent, or undefined when it is not a valid since.
 */
function parseSince(v, nowMs) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  const rel = RELATIVE_RE.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    return n > 0 ? nowMs - n * RELATIVE_UNIT_MS[rel[2]] : undefined;
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

function send(res, err) {
  if (err instanceof InferenceHostError) return res.status(err.status).json({ error: err.code, message: err.message });
  console.error('[QLLAMA] status read failed:', err && err.message);
  return res.status(500).json({ error: 'qllama_status_failed' });
}

/**
 * @param {object} deps
 * @param {{ listHosts, status, models, ps }} deps.status  lib/qllama/status.js instance
 * @param {(req) => string} deps.tokenOf  the caller's session token (server.js localInferenceCallerToken)
 * @param {{ fitReport }} [deps.lifecycle]  QLLAMA P6 lib/qllama/lifecycle.js instance (fit answers 503 without it)
 * @param {{ latest, history }} [deps.telemetry]  QLLAMA P4 lib/qllama/telemetry.js store (why reports telemetry as unknown without it)
 * @param {{ listCalls, summary, windowSummary }} [deps.calls]  QLLAMA P3 lib/qllama/inferenceCalls.js (history and top answer
 *                                         503 without it; why reports the per call checks as unknown without it)
 * @param {{ snapshot(orgId, o) }} [deps.admission]  QLLAMA P7 lib/qllama/admission.js registry (queue answers 503 without it)
 * @param {() => number} [deps.now]
 */
function createQllamaRouteHandlers({ status, tokenOf, lifecycle = null, telemetry = null, calls = null, benches = null, proposeBench = null, admission = null, now = Date.now } = {}) {
  if (!status || typeof tokenOf !== 'function') throw new TypeError('createQllamaRouteHandlers needs status and tokenOf');

  function caller(req, res) {
    if (req.service || !req.user) {
      res.status(403).json({ error: 'user_session_required', message: 'Local inference hosts are read from the vault with a signed-in user session' });
      return null;
    }
    const orgId = req.user.org_id;
    if (!orgId) {
      res.status(400).json({ error: 'org_id_required', message: 'Could not resolve the caller org' });
      return null;
    }
    return { orgId, token: tokenOf(req) };
  }

  function hostFilter(req, res) {
    const h = req.query ? req.query.host : undefined;
    if (h === undefined || h === '') return { ok: true, opts: {} };
    if (typeof h !== 'string' || h.length > HOST_ID_MAX) {
      res.status(400).json({ error: 'invalid_host', message: `host must be one host id (at most ${HOST_ID_MAX} characters)` });
      return { ok: false };
    }
    return { ok: true, opts: { hostId: h } };
  }

  const reportVerb = (fn) => async (req, res) => {
    const c = caller(req, res);
    if (!c) return undefined;
    const f = hostFilter(req, res);
    if (!f.ok) return undefined;
    try {
      return res.json(await status[fn](c.orgId, c.token, f.opts));
    } catch (err) {
      return send(res, err);
    }
  };

  function bad(res, error, message) {
    res.status(400).json({ error, message });
    return null;
  }

  /** since from the query (or the default) -> ms, or null after a 400 was sent. */
  function sinceOf(req, res, fallback) {
    const raw = req.query && req.query.since !== undefined && req.query.since !== '' ? req.query.since : fallback;
    const ms = parseSince(raw, now());
    if (ms === undefined) return bad(res, 'invalid_since', 'since must be a relative window like 30m, 1h, 24h or 7d, or an ISO time like 2026-11-19T08:00:00Z');
    return { ms };
  }

  function recorderFailed(res, err) {
    const msg = (err && err.message) || '';
    if (/not configured/.test(msg)) return res.status(503).json({ error: 'qllama_recorder_unavailable', message: 'The local inference call recorder is not available on this collector' });
    console.error('[QLLAMA] inference_calls read failed:', msg);
    return res.status(500).json({ error: 'qllama_recorder_read_failed' });
  }

  const recorder = (fn) => calls && typeof calls[fn] === 'function';

  /**
   * QLLAMA P4: energy_j_est for each target row (by id) = package_w at the call's start minute (nearest point within
   * 2 minutes, this org's telemetry only) x latency_ms / 1000 / (this host's calls that started in that minute, min 1),
   * rounded to 0.1 J; null when there is no point, no latency, no host, or the telemetry/timing read failed.
   * The start is ts - latency_ms (a call is recorded when it ends). One history() per host present in the rows.
   * `timings` are this org's calls on those hosts (to count the shared minute over ALL calls, not only filtered rows).
   */
  function estimateEnergy(orgId, rows, timings) {
    const out = new Map();
    for (const r of rows) out.set(r.id, null);
    if (!telemetry || typeof telemetry.history !== 'function') return out;
    const hostIds = [...new Set(rows.filter((r) => r.host_id && r.latency_ms != null).map((r) => r.host_id))];
    const power = new Map(); // host -> Map(minute -> package_w)
    for (const hostId of hostIds) {
      try {
        const m = new Map();
        for (const p of telemetry.history(orgId, hostId) || []) {
          if (p && Number.isFinite(Number(p.minute)) && typeof p.package_w === 'number' && Number.isFinite(p.package_w)) m.set(Number(p.minute), p.package_w);
        }
        power.set(hostId, m);
      } catch (err) {
        console.error('[QLLAMA] telemetry history read failed for the energy estimate:', (err && err.message) || '');
      }
    }
    const shared = new Map(); // `${host}|${minute}` -> calls that started then
    for (const t of timings) {
      if (!t || !t.host_id) continue;
      const k = `${t.host_id}|${minuteOf(startOf(t))}`;
      shared.set(k, (shared.get(k) || 0) + 1);
    }
    for (const r of rows) {
      if (!r.host_id || r.latency_ms == null || !Number.isFinite(Number(r.latency_ms))) continue;
      const m = power.get(r.host_id);
      if (!m || !m.size) continue;
      const minute = minuteOf(startOf(r));
      let watts = null;
      for (let d = 0; d <= ENERGY_POINT_WINDOW_MS && watts === null; d += MINUTE_MS) {
        if (m.has(minute - d)) watts = m.get(minute - d);
        else if (m.has(minute + d)) watts = m.get(minute + d);
      }
      if (watts === null) continue;
      const n = Math.max(1, shared.get(`${r.host_id}|${minute}`) || 0);
      out.set(r.id, round1((watts * Number(r.latency_ms)) / 1000 / n));
    }
    return out;
  }

  /** This org's call timings on hostIds (null = every host) from `since` (null on any failure: estimates are then null). */
  function timingsFor(orgId, hostIds, since) {
    if (!telemetry || !recorder('callTimings') || (Array.isArray(hostIds) && !hostIds.length)) return null;
    try {
      return calls.callTimings(orgId, { since, hostIds });
    } catch (err) {
      console.error('[QLLAMA] inference_calls timing read failed for the energy estimate:', (err && err.message) || '');
      return null;
    }
  }

  /** host_origin never leaves the collector; the store has no such column, this is the belt and braces. */
  const noOrigin = ({ host_origin: _origin, ...b }) => b;

  return {
    async benchPropose(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const host = typeof b.host_id === 'string' ? b.host_id.trim() : (typeof b.host === 'string' ? b.host.trim() : '');
      const model = typeof b.model === 'string' ? b.model.trim() : '';
      if (!host || host.length > HOST_ID_MAX || !model || model.length > MODEL_MAX) {
        return res.status(400).json({ error: 'host_and_model_required', message: `host_id (one host id, at most ${HOST_ID_MAX} characters) and model are both required` });
      }
      if (b.workload !== undefined && (typeof b.workload !== 'string' || b.workload.length > WORKLOAD_MAX)) {
        return res.status(400).json({ error: 'invalid_workload', message: 'workload must be generate or embed' });
      }
      if (typeof proposeBench !== 'function') return res.status(503).json({ error: 'qllama_lifecycle_unavailable' });
      // Only these three fields go on: an org, an approval id or anything else in the body is dropped here.
      const input = { host_id: host, model, ...(b.workload ? { workload: b.workload.trim() } : {}) };
      try {
        const r = await proposeBench(req, input);
        if (r && r.pending) {
          return res.status(202).json({ pending: true, approval_id: r.approvalId || r.approval_id || (r._approval && r._approval.id) || null,
            inbox_item_id: r.inbox_item_id || null, message: 'Nothing is sent to the host until a person approves the card.' });
        }
        if (!r || r.success === false) {
          const code = (r && r.error) || 'qllama_bench_failed';
          return res.status(BENCH_STATUS[code] || 500).json({ error: code, message: (r && r.message) || 'bench proposal failed' });
        }
        return res.json(noOrigin(r));
      } catch (err) {
        return send(res, err);
      }
    },
    async benches(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const q = req.query || {};
      const filters = {};
      for (const [param, key] of [['host', 'hostId'], ['model', 'model']]) {
        const v = q[param];
        if (v === undefined || v === '') continue;
        if (typeof v !== 'string' || !v.trim() || v.length > FILTER_MAX) return bad(res, `invalid_${param}`, `${param} must be one value (at most ${FILTER_MAX} characters)`);
        filters[key] = v.trim();
      }
      let limit = BENCH_DEFAULT_LIMIT;
      if (q.limit !== undefined && q.limit !== '') {
        if (typeof q.limit !== 'string' || !/^\d{1,9}$/.test(q.limit.trim()) || Number(q.limit) < 1) return bad(res, 'invalid_limit', `limit must be a whole number from 1 (at most ${BENCH_MAX_LIMIT} benches are returned)`);
        limit = Math.min(Number(q.limit), BENCH_MAX_LIMIT);
      }
      if (!benches || typeof benches.list !== 'function') return res.status(503).json({ error: 'qllama_benches_unavailable', message: 'The bench store is not available on this collector' });
      try {
        return res.json({ limit, benches: benches.list(c.orgId, { ...filters, limit }).map(noOrigin) });
      } catch (err) {
        console.error('[QLLAMA] llama_benches read failed:', (err && err.message) || '');
        return res.status(500).json({ error: 'qllama_benches_read_failed' });
      }
    },
    async benchShow(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const id = req.params && typeof req.params.id === 'string' ? req.params.id.trim() : '';
      if (!id || id.length > BENCH_ID_MAX) return bad(res, 'invalid_bench_id', 'Name the bench by its id from quox llama benches');
      if (!benches || typeof benches.get !== 'function') return res.status(503).json({ error: 'qllama_benches_unavailable', message: 'The bench store is not available on this collector' });
      try {
        const b = benches.get(c.orgId, id);
        if (!b) return res.status(404).json({ error: 'bench_not_found', message: 'No bench with that id in this org' });
        return res.json(noOrigin(b));
      } catch (err) {
        console.error('[QLLAMA] llama_benches read failed:', (err && err.message) || '');
        return res.status(500).json({ error: 'qllama_benches_read_failed' });
      }
    },
    // QLLAMA P7: the admission queues of the caller org's local Ollama hosts (lib/qllama/admission.js snapshot), live and
    // in-process: slots, in use, waiting per lane, oldest wait, timeouts and rejections since the collector started.
    async queue(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const hf = hostFilter(req, res);
      if (!hf.ok) return undefined;
      if (!admission || typeof admission.snapshot !== 'function') {
        return res.status(503).json({ error: 'qllama_admission_unavailable', message: 'Local inference admission control is not available on this collector' });
      }
      const snap = admission.snapshot(c.orgId, hf.opts.hostId ? { hostId: hf.opts.hostId } : {});
      return res.json({ hosts: snap.hosts, lanes: ['interactive', 'agent', 'background'], at: new Date(now()).toISOString() });
    },
    async history(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const q = req.query || {};
      const filters = {};
      for (const [param, key] of [['agent', 'agentId'], ['model', 'model'], ['host', 'hostId'], ['kind', 'kind']]) {
        const v = q[param];
        if (v === undefined || v === '') continue;
        if (typeof v !== 'string' || !v.trim() || v.length > FILTER_MAX) return bad(res, `invalid_${param}`, `${param} must be one value (at most ${FILTER_MAX} characters)`);
        filters[key] = v.trim();
      }
      if (filters.kind && !CALL_KINDS.includes(filters.kind)) return bad(res, 'invalid_kind', `kind must be one of ${CALL_KINDS.join(', ')}`);
      let limit = HISTORY_DEFAULT_LIMIT;
      if (q.limit !== undefined && q.limit !== '') {
        if (typeof q.limit !== 'string' || !/^\d{1,9}$/.test(q.limit.trim()) || Number(q.limit) < 1) return bad(res, 'invalid_limit', `limit must be a whole number from 1 (at most ${HISTORY_MAX_LIMIT} rows are returned)`);
        limit = Math.min(Number(q.limit), HISTORY_MAX_LIMIT);
      }
      const since = sinceOf(req, res, null);
      if (!since) return undefined;
      if (!recorder('listCalls')) return res.status(503).json({ error: 'qllama_recorder_unavailable', message: 'The local inference call recorder is not available on this collector' });
      try {
        // host_origin is the host's base URL (often a LAN address): never sent to a caller or into chat; host_id names the host.
        const rows = calls.listCalls(c.orgId, { ...filters, since: since.ms, limit }).map(({ host_origin: _origin, ...row }) => row);
        // QLLAMA P4: energy estimate per row (labelled: energy_note). Only calls within the telemetry window can have one.
        const floor = now() - TELEMETRY_KEEP_MS - ENERGY_POINT_WINDOW_MS;
        const eligible = rows.filter((r) => r.host_id && r.latency_ms != null && startOf(r) >= floor);
        const earliest = eligible.length ? Math.min(...eligible.map((r) => minuteOf(startOf(r)))) : null;
        const timings = earliest === null ? null : timingsFor(c.orgId, [...new Set(eligible.map((r) => r.host_id))], earliest);
        const energy = timings ? estimateEnergy(c.orgId, eligible, timings) : new Map();
        const out = rows.map((r) => ({ ...r, energy_j_est: energy.has(r.id) ? energy.get(r.id) : null }));
        return res.json({ since: since.ms === null ? null : new Date(since.ms).toISOString(), limit, calls: out, energy_note: ENERGY_NOTE });
      } catch (err) {
        return recorderFailed(res, err);
      }
    },
    async top(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const q = req.query || {};
      const by = q.by === undefined || q.by === '' ? 'model' : q.by;
      if (typeof by !== 'string' || !TOP_BY.includes(by)) return bad(res, 'invalid_by', `by must be one of ${TOP_BY.join(', ')}`);
      const since = sinceOf(req, res, TOP_DEFAULT_SINCE);
      if (!since) return undefined;
      if (!recorder('summary')) return res.status(503).json({ error: 'qllama_recorder_unavailable', message: 'The local inference call recorder is not available on this collector' });
      try {
        const s = calls.summary(c.orgId, { since: since.ms, groupBy: by });
        // QLLAMA P4: summed energy estimates per group (labelled: energy_note); calls without one are not in energy_calls.
        const sums = new Map();
        let totalJ = 0; let totalN = 0;
        const all = telemetry && recorder('callTimings')
          ? timingsFor(c.orgId, null, Math.max(since.ms, now() - TELEMETRY_KEEP_MS - ENERGY_POINT_WINDOW_MS) - ENERGY_TIMING_SLACK_MS) : null;
        if (all) {
          const inWindow = all.filter((r) => Number(r.ts) >= since.ms);
          const energy = estimateEnergy(c.orgId, inWindow, all);
          const keyCol = by === 'agent' ? 'agent_id' : by === 'host' ? 'host_id' : 'model';
          for (const r of inWindow) {
            const j = energy.get(r.id);
            if (j == null) continue;
            const k = r[keyCol] == null ? null : r[keyCol];
            const g = sums.get(k) || { j: 0, n: 0 };
            g.j += j; g.n += 1;
            sums.set(k, g);
            totalJ += j; totalN += 1;
          }
        }
        const rows = s.groups.map((g) => {
          const e = sums.get(g.key == null ? null : g.key);
          return { ...g, energy_j_est: e ? round1(e.j) : 0, energy_calls: e ? e.n : 0 };
        });
        const total = { ...s.total, energy_j_est: round1(totalJ), energy_calls: totalN };
        return res.json({ since: new Date(since.ms).toISOString(), by, rows, total, energy_note: ENERGY_NOTE });
      } catch (err) {
        return recorderFailed(res, err);
      }
    },
    async hosts(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      try {
        return res.json(await status.listHosts(c.orgId, c.token));
      } catch (err) {
        return send(res, err);
      }
    },
    status: reportVerb('status'),
    models: reportVerb('models'),
    ps: reportVerb('ps'),
    async fit(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const q = req.query || {};
      const host = typeof q.host === 'string' ? q.host.trim() : '';
      const model = typeof q.model === 'string' ? q.model.trim() : '';
      if (!host || host.length > HOST_ID_MAX || !model || model.length > MODEL_MAX) {
        return res.status(400).json({ error: 'host_and_model_required', message: `host (one host id, at most ${HOST_ID_MAX} characters) and model are both required` });
      }
      if (!lifecycle || typeof lifecycle.fitReport !== 'function') return res.status(503).json({ error: 'qllama_lifecycle_unavailable' });
      try {
        const r = await lifecycle.fitReport(c.orgId, host, model);
        if (!r || r.success === false) {
          const code = (r && r.error) || 'qllama_fit_failed';
          return res.status(FIT_STATUS[code] || 500).json({ error: code, message: (r && r.message) || 'fit check failed' });
        }
        return res.json(r);
      } catch (err) {
        return send(res, err);
      }
    },
    async why(req, res) {
      const c = caller(req, res);
      if (!c) return undefined;
      const f = hostFilter(req, res);
      if (!f.ok) return undefined;
      try {
        let hostId = f.opts.hostId;
        if (!hostId) {
          const list = await status.listHosts(c.orgId, c.token);
          const first = list && Array.isArray(list.hosts) ? list.hosts[0] : null;
          if (!first) return res.status(404).json({ error: 'no_hosts', message: 'This org has no local model hosts yet (add one with quox provider connect ollama <url>)' });
          hostId = first.id;
        }
        // One probe of this host; another org's host id throws host_not_found (404) inside the status lib.
        const report = await status.status(c.orgId, c.token, { hostId });
        const row = report && Array.isArray(report.hosts) ? report.hosts[0] || null : null;
        if (!row) return res.status(404).json({ error: 'host_not_found', message: 'No local inference host with that id in this org' });
        const t = now();
        let latest = null;
        let history = [];
        if (telemetry && typeof telemetry.latest === 'function') {
          latest = telemetry.latest(c.orgId, hostId);
          history = (telemetry.history(c.orgId, hostId) || []).filter((p) => p && p.minute >= t - WHY_HISTORY_MS);
        }
        // num_parallel: no org setting exists for it; the explainer reads the slot count from the pushed snapshot.
        const settings = {};
        // The flight recorder's last hour for this host (null when there were no calls, or the recorder is absent or failed:
        // the explainer then reports the per call checks as unknowns, which is the truth).
        let callSummary = null;
        if (recorder('windowSummary')) {
          try {
            callSummary = calls.windowSummary(c.orgId, { hostId, since: t - WHY_HISTORY_MS }) || null;
          } catch (err) {
            console.error('[QLLAMA] inference_calls read failed:', (err && err.message) || '');
          }
        }
        const out = explainHost({ status: row, telemetryLatest: latest, telemetryHistory: history, callSummary, settings, now: t });
        return res.json({
          host: { id: row.id, name: row.name || null, label: row.name || row.id, engine: row.engine, reachable: row.reachable ?? null },
          ...out,
          telemetry: {
            pushed: Boolean(latest),
            age_s: latest ? Math.max(0, Math.round((t - latest.received_at) / 1000)) : null,
            history_points: history.length,
          },
          call_summary: callSummary,
          measured_at: new Date(t).toISOString(),
        });
      } catch (err) {
        return send(res, err);
      }
    },
  };
}

module.exports = { createQllamaRouteHandlers };
