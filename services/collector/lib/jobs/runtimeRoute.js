'use strict';
/**
 * COLLECTOR-RES P0c: GET /api/v1/collector/runtime, the read behind `quox collector status` and `quox collector jobs`.
 *
 * Who sees what (mounted behind requireServiceOrUserAuth(), the collector's existing auth):
 *   operator   the instance operator org or an instance admin (instanceOperatorVerdict, the predicate the fleet
 *              doors use), or an internal service call with no X-Org-Id (the instance itself): everything, i.e. the
 *              loop numbers, persisted blocks with their suspect/in-flight/job lists, every job run, the jobs
 *              snapshot, the catch-up queue and recent boots.
 *   org admin  (isAdminUser) the global loop numbers, boot state and block COUNTS, plus ONLY its own org's job runs.
 *              No block suspect or in-flight route lists (they can name another tenant's routes), no jobs snapshot,
 *              no other org's run, and a running job bound to another org is shown without its name or org.
 *   member     403.
 * An operator check that cannot be confirmed (auth down) is treated as not operator: fail closed to the narrower view.
 * A service call carrying X-Org-Id that is not the operator gets 403: the org-admin view is a signed-in person's.
 *
 * Store reads (lib/jobs/runtimeStore.js, VULCAN P0b review): recentRunsAllOrgs and recentBlocksAllOrgs are called on
 * the operator path ONLY. The org-admin path calls recentRuns(limit, req.user.org_id) (fails closed on a missing org)
 * and countBlocksSince (a number, no record), and nothing else that reads runs or blocks.
 */

const HOUR_MS = 3600000;

function clampLimit(v, dflt = 50, max = 200) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) return dflt;
  return Math.min(n, max);
}

// One shape for persisted (store) and in-memory (runner history) runs.
function normRun(r) {
  return {
    name: r.name,
    org_id: r.org_id !== undefined ? r.org_id : (r.org ?? null),
    cls: r.cls ?? null,
    started_at: r.started_at,
    ms: r.ms,
    outcome: r.outcome,
    error: r.error ?? null,
    boot_id: r.boot_id ?? null,
  };
}

// Who is calling (shared by every /api/v1/collector/* route): { view: 'operator'|'org_admin', orgId } or { error }.
async function resolveCollectorView(req, { operatorVerdict, isAdminUser }) {
  if (req.user) {
    const orgId = req.user.org_id || req.user.orgId || null;
    if (!orgId) return { error: [403, 'no_org', 'The calling organisation could not be established, so nothing was read.'] };
    let v = null, unconfirmed = false;
    try { v = await operatorVerdict({ orgId, userId: req.user.id }); } catch { v = null; unconfirmed = true; }
    if (v && v.verdict === 'operator') return { view: 'operator', orgId };
    if (v && v.verdict === 'unconfirmed') unconfirmed = true;
    // The org-admin view is always the signed-in person's own org, req.user.org_id (fails closed when absent).
    if (isAdminUser(req)) return { view: 'org_admin', orgId: req.user.org_id };
    // Not knowing is not a refusal (2026-11-28: the resident got 403 for ~3 min after boot while auth was not answering).
    if (unconfirmed) return { error: [503, 'operator_unconfirmed', 'The instance operator could not be confirmed yet (auth did not answer); retry shortly.'] };
    return { error: [403, 'org_admin_required', 'Collector runtime is readable by an org admin or the instance operator.'] };
  }
  if (req.service === true) {
    const hdr = req.headers && req.headers['x-org-id'];
    if (!hdr) return { view: 'operator', orgId: null };
    const orgId = String(hdr);
    let v = null, unconfirmed = false;
    try { v = await operatorVerdict({ orgId }); } catch { v = null; unconfirmed = true; }
    if (v && v.verdict === 'operator') return { view: 'operator', orgId };
    if (unconfirmed || (v && v.verdict === 'unconfirmed')) return { error: [503, 'operator_unconfirmed', 'The instance operator could not be confirmed yet (auth did not answer); retry shortly.'] };
    return { error: [403, 'not_operator', 'A service call acting for an organisation reads the collector runtime only for the instance operator.'] };
  }
  return { error: [401, 'unauthenticated', 'Authentication required.'] };
}

function createCollectorRuntimeHandler({
  bootState,
  jobs,
  store = null, // runtimeStore, may be null (then the runner's in-memory history is the source)
  watchdog,
  operatorVerdict,
  isAdminUser,
  noOrgServiceWrites = null, // () => counts of service writes that landed with no org (FND_01M87HH77 follow-up); operator view only
  now = () => Date.now(),
  readModel = null, // COLLECTOR-RES P3b: { mode(), orgStates(), orgState(orgId), drainStatus() }
  feedScheduler = null, // COLLECTOR-RES 2026-12-01: () => feed scheduler gate counters (gated skips, forced runs); operator view only
}) {
  const resolveView = (req) => resolveCollectorView(req, { operatorVerdict, isAdminUser });

  const memRuns = () => ((jobs.snapshot() || {}).recent_runs || []).map(normRun);

  // OPERATOR path only.
  function allOrgRuns(limit) {
    if (store && typeof store.recentRunsAllOrgs === 'function') {
      try { return store.recentRunsAllOrgs(limit).map(normRun); } catch { /* fall back to memory */ }
    }
    return memRuns().slice(0, limit);
  }

  // Org-admin path: one org, fails closed on anything that is not a non-empty string.
  function ownOrgRuns(limit, orgId) {
    if (typeof orgId !== 'string' || orgId === '') return [];
    if (store && typeof store.recentRuns === 'function') {
      try { return store.recentRuns(limit, orgId).map(normRun); } catch { /* fall back to memory */ }
    }
    return memRuns().filter((r) => r.org_id === orgId).slice(0, limit);
  }

  // OPERATOR path only: block records carry route suspects and job names with orgs.
  function allOrgBlocks() {
    if (!store || typeof store.recentBlocksAllOrgs !== 'function') return null;
    try { return store.recentBlocksAllOrgs(500); } catch { return null; }
  }

  function blocksLastHour(t) {
    if (!store || typeof store.countBlocksSince !== 'function') return null;
    try { return store.countBlocksSince(t - HOUR_MS, 1000); } catch { return null; }
  }

  return async function collectorRuntimeHandler(req, res) {
    const who = await resolveView(req);
    if (who.error) {
      const [status, code, msg] = who.error;
      return res.status(status).json({ success: false, error_code: code, error: msg });
    }
    const t = now();
    const limit = clampLimit(req.query && req.query.limit);
    const boot = bootState.snapshot();
    const wd = (watchdog && typeof watchdog.snapshot === 'function' && watchdog.snapshot()) || {};
    const lastHour = blocksLastHour(t);
    const current = jobs.current();
    const base = {
      success: true,
      generated_at: t,
      // COLLECTOR-RES P1a: which process role answered (all, api or worker; lib/jobs/collectorRole.js).
      role: (jobs.snapshot() || {}).role || 'all',
      state: boot.state,
      loop: { ...boot.loop, watchdog_p99_ms: wd.p99_lag_ms ?? null, watchdog_max_ms: wd.max_lag_ms ?? null },
      boot: boot.boot,
      thresholds: boot.thresholds,
    };

    if (who.view === 'operator') {
      const persisted = allOrgBlocks();
      const snap = jobs.snapshot() || {};
      const list = snap.jobs || [];
      return res.json({
        ...base,
        view: 'operator',
        no_org_service_writes: typeof noOrgServiceWrites === 'function' ? (noOrgServiceWrites() || null) : null,
        blocks: { last_hour: lastHour, total_since_boot: wd.total_blocks ?? null, warn_ms: wd.warn_ms ?? null, recent: persisted ? persisted.slice(0, 50) : [] },
        requests: { in_flight: wd.in_flight ?? null, waiting_long_poll: wd.waiting_long_poll ?? null, top_in_flight: wd.top_in_flight || [], block_routes: wd.routes || [] },
        running_job: current,
        running: snap.running || [],
        catchup: jobs.catchupStatus(),
        jobs: {
          all: list,
          failing: list.filter((j) => j.consecutive_failures > 0 || j.retired),
          backing_off: list.filter((j) => !j.retired && j.next_allowed_at > t),
          retired: list.filter((j) => j.retired),
        },
        runs: allOrgRuns(limit),
        boots: store && typeof store.boots === 'function' ? (() => { try { return store.boots(10); } catch { return []; } })() : [],
        degraded_reasons: boot.degraded_reasons || [],
        ...(readModel ? { read_model: operatorReadModel() } : {}),
        ...(typeof feedScheduler === 'function' ? { feed_scheduler: (() => { try { return feedScheduler() || null; } catch { return null; } })() } : {}),
        // COLLECTOR-RES 2026-12-11: where collector-runtime.db's WAL checkpoint runs (worker thread or the main
        // connection) and the last one reported. Operator view only (it describes the instance's disk, not an org).
        ...(store && typeof store.checkpointing === 'function' ? { runtime_store: (() => { try { return store.checkpointing() || null; } catch { return null; } })() } : {}),
      });
    }

    // org admin: global numbers, own org's runs only, counts instead of route lists.
    let running = null;
    if (current) {
      running = current.org == null || current.org === who.orgId
        ? { name: current.name, org: current.org ?? null, age_ms: current.age_ms }
        : { name: null, other_org: true, age_ms: current.age_ms };
    }
    return res.json({
      ...base,
      view: 'org_admin',
      org_id: who.orgId,
      blocks: { last_hour: lastHour, total_since_boot: wd.total_blocks ?? null },
      requests: { in_flight: wd.in_flight ?? null, waiting_long_poll: wd.waiting_long_poll ?? null },
      running_job: running,
      catchup: { pending: (jobs.catchupStatus() || {}).pending || 0 },
      runs: ownOrgRuns(limit, who.orgId),
      ...(readModel ? { read_model: orgReadModel(who.orgId) } : {}),
    });
  };

  // OPERATOR path only: every org's backfill state and the drain backlog.
  function operatorReadModel() {
    const safe = (fn, d) => { try { return fn(); } catch { return d; } };
    return { mode: safe(() => readModel.mode(), null), drain: safe(() => readModel.drainStatus(), null), orgs: safe(() => readModel.orgStates(), []) };
  }

  // Org admin: the mode and ONLY its own org's progress; fails closed on anything that is not a non-empty org id.
  function orgReadModel(orgId) {
    const safe = (fn, d) => { try { return fn(); } catch { return d; } };
    const own = typeof orgId === 'string' && orgId !== '' ? safe(() => readModel.orgState(orgId), null) : null;
    return {
      mode: safe(() => readModel.mode(), null),
      org: own && own.org_id === orgId
        ? { org_id: orgId, state: own.state, rows_done: own.rows_done, rows_estimate: own.rows_estimate ?? null, ready_at: own.ready_at ?? null }
        : null,
    };
  }
}

const READ_MODEL_MODES = ['off', 'shadow', 'on'];

/**
 * COLLECTOR-RES P3b: the governed read model switch and parity routes. OPERATOR ONLY (an org admin gets 403: the
 * mode is instance-wide and parity names every tenant's orgs and corrs).
 *   POST /api/v1/collector/read-model         { mode: off|shadow|on } -> { success, mode, previous, changed, witnessed }
 *     Mode off also PAUSES the conv-summary backfill (server.js isPaused: every tick skips as 'paused'); shadow and on
 *     let it run. So `quox collector read-model set off` is the governed brake for the backfill.
 *     COLLECTOR-RES P3c: a real change emits ONE AEE envelope (intent quox.collector.read_model.changed, corr
 *     COLLECTOR_READ_MODEL, payload { from, to, by }) through `audit` (server.js passes storeAuditEnvelope, whose WARD
 *     hook witnesses it) before answering. A no-op emits nothing. A failed emit never undoes the change: the answer
 *     carries witnessed: false and witness_error, and it is logged.
 *   GET  /api/v1/collector/read-model/parity  recent parity results, plus running: { run_id, started_at, orgs_done,
 *                                             orgs_total } | null (the pass in progress)
 *   POST /api/v1/collector/read-model/parity  start one parity pass now. Finished within parityWaitMs (8 s): 200 with
 *                                             its results. Still running: 202 { ok: true, pending: true, run_id }, the
 *                                             pass continues and GET shows it. One pass at a time: a POST while one
 *                                             runs answers 409 { error: 'parity_running', run_id }.
 */
const READ_MODEL_CHANGED_INTENT = 'quox.collector.read_model.changed';
const READ_MODEL_CORR = 'COLLECTOR_READ_MODEL';
/*
 * COLLECTOR-RES P3d: the governed break-glass for the summary's delta triggers (lib/conversationSummary/triggers.js).
 *   GET  /api/v1/collector/read-model/triggers            { success, state: on|off|partial } (operator or org admin;
 *                                                         the state is instance-wide and names no tenant)
 *   POST /api/v1/collector/read-model/triggers { state }  off|on, OPERATOR ONLY (the same check as the mode change).
 *     A real change emits ONE AEE envelope through the same witness() (intent quox.collector.read_model.triggers_changed,
 *     corr COLLECTOR_READ_MODEL, payload { from, to, by }, the operator's org). A no-op emits nothing; a failed emit
 *     keeps the change and answers witnessed: false; a change that throws answers 503 and emits nothing.
 */
const READ_MODEL_TRIGGERS_CHANGED_INTENT = 'quox.collector.read_model.triggers_changed';
const READ_MODEL_TRIGGER_STATES = ['off', 'on'];

function createReadModelHandlers({ operatorVerdict, isAdminUser, getMode, setMode, parity = null, audit = null, log = (m) => console.warn(m), triggers = null, parityWaitMs = 8000, corrCheck = null }) {
  // Witness one governed change. Never throws: the change is already persisted, so a failed emit is reported, not raised.
  function witness(previous, mode, by, req, intent = READ_MODEL_CHANGED_INTENT) {
    if (typeof audit !== 'function') return { witnessed: false, witness_error: 'no audit emitter wired' };
    const fromAddr = req.user ? `human.${by || 'unknown'}` : 'service.collector';
    try {
      const out = audit({
        type: 'event',
        from: fromAddr,
        to: 'audit.system',
        intent,
        corr: READ_MODEL_CORR,
        // The operator's own org: an org-less envelope could be skipped by a null-org storage flag and would not
        // attribute the change to anyone's evidence trail. A service caller has no user org and stays null.
        org_id: (req && req.user && req.user.org_id) || null,
        payload: { from: previous, to: mode, by },
      });
      if (out && out.stored === true) return { witnessed: true, envelope_id: out.id };
      return { witnessed: false, witness_error: (out && out.reason) || 'not_stored' };
    } catch (err) {
      return { witnessed: false, witness_error: err.message };
    }
  }
  async function operatorOnly(req, res) {
    const who = await resolveCollectorView(req, { operatorVerdict, isAdminUser });
    if (who.error) {
      const [status, code, msg] = who.error;
      res.status(status).json({ success: false, error_code: code, error: msg });
      return null;
    }
    if (who.view !== 'operator') {
      res.status(403).json({ success: false, error_code: 'operator_required', error: 'The conversation read model is changed and audited by the instance operator only.' });
      return null;
    }
    return who;
  }
  return {
    async setMode(req, res) {
      const who = await operatorOnly(req, res);
      if (!who) return undefined;
      const mode = req.body && req.body.mode;
      if (!READ_MODEL_MODES.includes(mode)) {
        return res.status(400).json({ success: false, error_code: 'bad_mode', error: `mode must be one of ${READ_MODEL_MODES.join(', ')}` });
      }
      const previous = getMode();
      if (previous === mode) return res.json({ success: true, mode, previous, changed: false });
      const by = (req.user && (req.user.id || req.user.email)) || (req.service ? 'service' : null);
      try { setMode(mode, by); } catch (err) {
        return res.status(503).json({ success: false, error_code: 'not_persisted', error: `the mode was not changed: ${err.message}` });
      }
      log(`[ConvSummary] read model mode ${previous} -> ${mode} by ${by || 'unknown'}`);
      const w = witness(previous, mode, by, req);
      if (!w.witnessed) log(`[ConvSummary] read model mode change ${previous} -> ${mode} was NOT witnessed: ${w.witness_error}`);
      return res.json({ success: true, mode, previous, changed: true, ...w });
    },
    // READ: whether the delta triggers exist. Any collector view (operator or org admin); a member or no org 403.
    async triggersGet(req, res) {
      const who = await resolveCollectorView(req, { operatorVerdict, isAdminUser });
      if (who.error) {
        const [status, code, msg] = who.error;
        return res.status(status).json({ success: false, error_code: code, error: msg });
      }
      if (!triggers) return res.status(503).json({ success: false, error_code: 'not_available', error: 'AEE storage not available' });
      try {
        return res.json({ success: true, state: triggers.state() });
      } catch (err) {
        return res.status(503).json({ success: false, error_code: 'not_readable', error: `the trigger state could not be read: ${err.message}` });
      }
    },
    // READ: one corr's read-model state against its envelopes (lib/conversationSummary/corrCheck.js), one snapshot
    // batch on the aee-parity lane. An org admin reads their own org only (?org= must match or is refused, never
    // silently swapped); the instance operator names the org with ?org=. COLLECTOR-RES 2026-12-01: parity run 75e4cc73
    // found a corr with envelopes and no summary row, and nothing could say why without opening the live database.
    async corrGet(req, res) {
      const who = await resolveCollectorView(req, { operatorVerdict, isAdminUser });
      if (who.error) {
        const [status, code, msg] = who.error;
        return res.status(status).json({ success: false, error_code: code, error: msg });
      }
      if (!corrCheck) return res.status(503).json({ success: false, error_code: 'not_available', error: 'AEE storage not available' });
      const corr = String((req.params && req.params.corr) || '').trim();
      if (!corr || corr.length > 200) return res.status(400).json({ success: false, error_code: 'bad_corr', error: 'name one corr (at most 200 characters)' });
      const asked = req.query && req.query.org != null ? String(req.query.org).trim() : '';
      let orgId;
      if (who.view === 'operator') orgId = asked || who.orgId || '';
      else {
        if (asked && asked !== who.orgId) return res.status(403).json({ success: false, error_code: 'other_org', error: 'An org admin reads the read model for their own organisation only.' });
        orgId = who.orgId;
      }
      if (!orgId) return res.status(400).json({ success: false, error_code: 'org_required', error: 'The instance operator names the organisation with ?org=<id>.' });
      try {
        const out = await corrCheck.check(orgId, corr);
        return res.json({ success: true, ...out });
      } catch (err) {
        return res.status(503).json({ success: false, error_code: 'not_readable', error: `the corr could not be read: ${err.message}` });
      }
    },
    // WRITE, operator only: drop (off) or recreate (on) the delta triggers; witnessed like the mode change.
    async setTriggers(req, res) {
      const who = await operatorOnly(req, res);
      if (!who) return undefined;
      if (!triggers) return res.status(503).json({ success: false, error_code: 'not_available', error: 'AEE storage not available' });
      const state = req.body && req.body.state;
      if (!READ_MODEL_TRIGGER_STATES.includes(state)) {
        return res.status(400).json({ success: false, error_code: 'bad_state', error: `state must be one of ${READ_MODEL_TRIGGER_STATES.join(', ')}` });
      }
      let previous;
      try { previous = triggers.state(); } catch (err) {
        return res.status(503).json({ success: false, error_code: 'not_readable', error: `the trigger state could not be read: ${err.message}` });
      }
      if (previous === state) return res.json({ success: true, state, previous, changed: false });
      const by = (req.user && (req.user.id || req.user.email)) || (req.service ? 'service' : null);
      try { triggers.set(state, by); } catch (err) {
        return res.status(503).json({ success: false, error_code: 'not_changed', error: `the delta triggers were not changed: ${err.message}` });
      }
      log(`[ConvSummary] read model delta triggers ${previous} -> ${state} by ${by || 'unknown'}`);
      const w = witness(previous, state, by, req, READ_MODEL_TRIGGERS_CHANGED_INTENT);
      if (!w.witnessed) log(`[ConvSummary] read model delta triggers change ${previous} -> ${state} was NOT witnessed: ${w.witness_error}`);
      return res.json({ success: true, state, previous, changed: true, ...w });
    },
    async parityGet(req, res) {
      const who = await operatorOnly(req, res);
      if (!who) return undefined;
      if (!parity) return res.status(503).json({ success: false, error: 'parity not available' });
      const running = typeof parity.running === 'function' ? parity.running() : undefined;
      return res.json({ success: true, results: parity.recent(clampLimit(req.query && req.query.limit)), running });
    },
    async parityRun(req, res) {
      const who = await operatorOnly(req, res);
      if (!who) return undefined;
      if (!parity) return res.status(503).json({ success: false, error: 'parity not available' });
      if (typeof parity.start !== 'function') {
        try {
          const out = await parity.run();
          return res.json({ success: true, ...out });
        } catch (err) {
          return res.status(500).json({ success: false, error: `parity run failed: ${err.message}` });
        }
      }
      let s;
      try { s = parity.start(); } catch (err) {
        return res.status(500).json({ success: false, error: `parity run failed: ${err.message}` });
      }
      if (!s.started) {
        return res.status(409).json({ success: false, error: 'parity_running', error_code: 'parity_running', run_id: s.running && s.running.run_id });
      }
      const PENDING = Symbol('pending');
      let timer;
      const wait = new Promise((resolveW) => { timer = setTimeout(() => resolveW(PENDING), parityWaitMs); });
      // The pass outlives the answer when it is slow: its failure is logged, never unhandled.
      s.done.catch((err) => log(`[ConvSummary] parity run ${s.run_id} failed: ${err.message}`));
      try {
        const out = await Promise.race([s.done, wait]);
        if (out === PENDING) return res.status(202).json({ success: true, ok: true, pending: true, run_id: s.run_id });
        return res.json({ success: true, ...out });
      } catch (err) {
        return res.status(500).json({ success: false, error: `parity run failed: ${err.message}` });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

module.exports = {
  createCollectorRuntimeHandler, createReadModelHandlers, resolveCollectorView, clampLimit, READ_MODEL_MODES, READ_MODEL_CHANGED_INTENT,
  READ_MODEL_CORR, READ_MODEL_TRIGGERS_CHANGED_INTENT, READ_MODEL_TRIGGER_STATES,
};
