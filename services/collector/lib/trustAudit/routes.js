'use strict';
/**
 * TRUST-LAYER AUDITUS-A: the `quox trust audit` routes.
 *
 *   POST /api/trust/audit              run every trust check now; store the run; witness it; return it
 *   GET  /api/trust/audit/runs         this org's run history (newest first, no per-check results)
 *   GET  /api/trust/audit/runs/:id     one run of this org, with every check result
 *
 * The org is the authenticated caller's (req.user.org_id) and nothing else: a body, query or service-key org is
 * ignored, and a caller with no org is refused. Another org's run answers 404, the same as a missing one.
 *
 * Evidence: each run emits an AEE envelope (intent quox.trust.audit) through the collector's storeAuditEnvelope
 * choke point, which WARD-witnesses it; the WARD entry id is then looked up and stored on the run. A run that
 * could not be witnessed is stored with ward_entry_id NULL and the reason, never a made-up id.
 *
 * Cooldown (TRUST-LAYER AUDITUS-B, VULCAN condition): WARD is permanent, so runs are rate-bounded per org. Inside
 * TRUST_AUDIT_MIN_INTERVAL_MS of the org's latest stored run (its started_at, read from trust_audit_runs, so a
 * restart cannot bypass it), runForOrg answers that run marked reused: true with reused_from and next_allowed_at,
 * and stores nothing, emits no envelope and witnesses nothing. A call that arrives while the same org's run is in
 * flight waits for it and is answered the same way. Another org's run never blocks this org.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { insertRun, listRuns, getRun, latestRunStart } = require('./store.js');
const { runAudit } = require('./engine.js');
const { buildChecks, buildEngineChecks, FAIL_CLOSED_PIN } = require('./checks.js');

/** Per-org minimum interval between stored (WARD-witnessed) trust audit runs. */
const TRUST_AUDIT_MIN_INTERVAL_MS = 60_000;

const ORG_REQUIRED = { ok: false, error: 'org_context_required', detail: 'trust audit runs belong to the signed-in org' };
const NOT_FOUND = { ok: false, error: 'not_found' };

function callerOrg(req) {
  const org = req && req.user && req.user.org_id;
  return typeof org === 'string' && org ? org : null;
}

function actorOf(req) {
  const u = req && req.user;
  if (u && u.id) return `human.${u.id}`;
  return 'system.trust-audit';
}

const errText = (err) => String((err && err.message) || err).slice(0, 200);

/**
 * @param {{ getDb: () => object|null, runAudit: (opts: {orgId: string}) => Promise<object>,
 *   emitEnvelope: (env: object) => ({stored: boolean, id?: string, reason?: string}|Promise<...>),
 *   resolveWardEntry: (envelopeId: string) => Promise<string|null>, newRunId?: () => string,
 *   now?: () => number, minIntervalMs?: number }} deps
 */
function createTrustAuditHandlers(deps) {
  const newRunId = deps.newRunId || (() => `TAR_${crypto.randomUUID()}`);
  const now = deps.now || (() => Date.now());
  const minIntervalMs = Number.isFinite(deps.minIntervalMs) && deps.minIntervalMs >= 0 ? deps.minIntervalMs : TRUST_AUDIT_MIN_INTERVAL_MS;
  const inFlight = new Map(); // orgId -> the promise of that org's run in progress

  /** The org's latest run if it started inside the interval, else null. */
  function recentRun(db, orgId) {
    const latest = latestRunStart(db, orgId);
    if (!latest) return null;
    const startedMs = Date.parse(latest.started_at);
    if (!Number.isFinite(startedMs)) return null;
    return now() - startedMs < minIntervalMs ? { ...latest, startedMs } : null;
  }

  /** Answer the stored run unchanged, marked reused. Nothing is stored, emitted or witnessed. */
  function reusedAnswer(db, orgId, latest) {
    const next_allowed_at = new Date(latest.startedMs + minIntervalMs).toISOString();
    const reused_from = latest.run_id;
    const run = getRun(db, orgId, reused_from);
    return {
      status: 200,
      body: {
        ok: true,
        reused: true,
        reused_from,
        next_allowed_at,
        age_seconds: Math.max(0, Math.floor((now() - latest.startedMs) / 1000)),
        run: { ...run, reused: true, reused_from, next_allowed_at },
      },
    };
  }

  /**
   * Run every check for one org, store the run and witness it. Shared by POST /api/trust/audit and AUDITUS's
   * trust_audit_run tool, so both take the same path: same store, same envelope, same WARD lookup.
   * -> { status, body } (body is what the route answers).
   */
  async function runForOrg(orgId, actor) {
    if (typeof orgId !== 'string' || !orgId) return { status: 403, body: ORG_REQUIRED };
    const db = deps.getDb();
    if (!db) return { status: 503, body: { ok: false, error: 'store_unavailable' } };

    // No await between the in-flight check and the set below, so two calls for one org cannot both start a run.
    while (inFlight.has(orgId)) {
      try { await inFlight.get(orgId); } catch { /* the run's own answer carries its failure */ }
    }
    const recent = recentRun(db, orgId);
    if (recent) return reusedAnswer(db, orgId, recent);

    const pending = storeNewRun(db, orgId, actor);
    inFlight.set(orgId, pending);
    try {
      return await pending;
    } finally {
      if (inFlight.get(orgId) === pending) inFlight.delete(orgId);
    }
  }

  async function storeNewRun(db, orgId, actor) {
    let audit;
    try {
      audit = await deps.runAudit({ orgId });
    } catch (err) {
      return { status: 500, body: { ok: false, error: 'audit_failed', detail: errText(err) } };
    }

    const runId = newRunId();
    const resultsJson = JSON.stringify(audit.results || []);
    const resultsSha = crypto.createHash('sha256').update(resultsJson).digest('hex');
    const evidence = { witnessed: false, reason: null };
    let envelopeId = null;
    let wardEntryId = null;
    try {
      const stored = await deps.emitEnvelope({
        type: 'event',
        from: actor,
        to: 'audit.trust',
        intent: 'quox.trust.audit',
        corr: `TRUST_AUDIT_${runId}`,
        org_id: orgId,
        payload: {
          run_id: runId,
          score: audit.score,
          counts: audit.counts,
          results_sha256: resultsSha,
          checks: (audit.results || []).map((r) => ({ id: r.id, phase: r.phase, status: r.status, ...(r.scope ? { scope: r.scope } : {}) })),
        },
      });
      if (stored && stored.stored && stored.id) {
        envelopeId = stored.id;
        wardEntryId = (await deps.resolveWardEntry(stored.id)) || null;
        if (wardEntryId) evidence.witnessed = true;
        else evidence.reason = 'ward_entry_not_found';
      } else {
        evidence.reason = (stored && stored.reason) || 'envelope_not_stored';
      }
    } catch (err) {
      evidence.reason = `witness_failed: ${errText(err)}`;
    }

    const row = {
      org_id: orgId,
      run_id: runId,
      started_at: audit.started_at,
      finished_at: audit.finished_at,
      score: audit.score === undefined ? null : audit.score,
      counts: JSON.stringify(audit.counts || {}),
      results_json: resultsJson,
      results_sha256: resultsSha,
      envelope_id: envelopeId,
      ward_entry_id: wardEntryId,
      evidence_json: JSON.stringify(evidence),
      triggered_by: actor,
    };
    try {
      insertRun(db, row);
    } catch (err) {
      return { status: 500, body: { ok: false, error: 'store_failed', detail: errText(err) } };
    }
    return { status: 200, body: { ok: true, run: getRun(db, orgId, runId) } };
  }

  /** This org's runs, newest first (no per-check results). -> { status, body } */
  function listForOrg(orgId, { limit } = {}) {
    if (typeof orgId !== 'string' || !orgId) return { status: 403, body: ORG_REQUIRED };
    const db = deps.getDb();
    if (!db) return { status: 503, body: { ok: false, error: 'store_unavailable' } };
    return { status: 200, body: { ok: true, runs: listRuns(db, orgId, { limit }) } };
  }

  /** One run of this org with every check result; another org's run is not_found. -> { status, body } */
  function getForOrg(orgId, runId) {
    if (typeof orgId !== 'string' || !orgId) return { status: 403, body: ORG_REQUIRED };
    const db = deps.getDb();
    if (!db) return { status: 503, body: { ok: false, error: 'store_unavailable' } };
    const found = getRun(db, orgId, runId);
    if (!found) return { status: 404, body: NOT_FOUND };
    return { status: 200, body: { ok: true, run: found } };
  }

  const send = (res, out) => res.status(out.status).json(out.body);

  async function run(req, res) {
    const orgId = callerOrg(req);
    if (!orgId) return res.status(403).json(ORG_REQUIRED);
    return send(res, await runForOrg(orgId, actorOf(req)));
  }

  function list(req, res) {
    const orgId = callerOrg(req);
    if (!orgId) return res.status(403).json(ORG_REQUIRED);
    return send(res, listForOrg(orgId, { limit: req.query && req.query.limit }));
  }

  function get(req, res) {
    const orgId = callerOrg(req);
    if (!orgId) return res.status(403).json(ORG_REQUIRED);
    return send(res, getForOrg(orgId, req.params && req.params.id));
  }

  return { run, list, get, runForOrg, listForOrg, getForOrg };
}

// TRUST-LAYER AUDITUS-B: the handlers mountTrustAuditRoutes built, so AUDITUS's trust_audit_* tools run in-process
// through the same runForOrg / listForOrg / getForOrg the routes use (one store, one witness path). null until mounted.
let _service = null;
function getTrustAuditService() { return _service; }
/** Test-only: install handlers built by createTrustAuditHandlers (or null). */
function _setTrustAuditServiceForTest(handlers) { _service = handlers || null; }

/** The pinned fail-closed regression test, from the source tree or the image (/app/ward). */
function readPinnedTestFromDisk() {
  const rel = FAIL_CLOSED_PIN.test_file.replace(/^services\/ward\//, '');
  const candidates = [
    path.resolve(__dirname, '..', '..', '..', 'ward', rel), // source: services/collector/lib/trustAudit -> services/ward
    path.resolve(__dirname, '..', '..', 'ward', rel),       // image: /app/lib/trustAudit -> /app/ward
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8');
  }
  throw new Error(`regression test file not found in this build (${FAIL_CLOSED_PIN.test_file})`);
}

/**
 * server.js wiring. deps: { auth: () => middleware, limiter, getDb, emitEnvelope, getWard, collectorBaseUrl, signerStatus }.
 */
function mountTrustAuditRoutes(app, deps) {
  const getWard = async () => {
    try { return (await deps.getWard()) || null; } catch { return null; }
  };
  const handlers = createTrustAuditHandlers({
    getDb: deps.getDb,
    emitEnvelope: deps.emitEnvelope,
    runAudit: () => runAudit(buildChecks(), {
      fetch: deps.fetch || globalThis.fetch,
      collectorBaseUrl: deps.collectorBaseUrl,
      getWard,
      verifyTimestampReceipt: require('../tsrVerifier.cjs').verifyTimestampReceipt,
      readPinnedTest: readPinnedTestFromDisk,
      // TRUST-LAYER P2: the signer_boundary check (lib/trust/signerStatus.js through server.js).
      signerStatus: deps.signerStatus,
      now: () => Date.now(),
    }, { engineChecks: buildEngineChecks() }),
    resolveWardEntry: async (envelopeId) => {
      const ward = await getWard();
      if (!ward || typeof ward.getEntryBySource !== 'function') throw new Error('WARD service is not loaded');
      const entry = ward.getEntryBySource(ward.getHookChainId(), 'AEE', envelopeId);
      return entry ? (entry.ward_entry_id || null) : null;
    },
  });
  _service = handlers;
  const limiter = deps.limiter || ((req, res, next) => next());
  app.post('/api/trust/audit', limiter, deps.auth(), handlers.run);
  app.get('/api/trust/audit/runs', deps.auth(), handlers.list);
  app.get('/api/trust/audit/runs/:id', deps.auth(), handlers.get);
  return handlers;
}

module.exports = { TRUST_AUDIT_MIN_INTERVAL_MS, createTrustAuditHandlers, mountTrustAuditRoutes, readPinnedTestFromDisk, getTrustAuditService, _setTrustAuditServiceForTest };
