'use strict';

/**
 * QUOXPROPOSALS P2a: the QuoxPlan handoff executor.
 *
 * An approved proposal whose action is `quoxplan_handoff` creates one stream in QuoxPlan, in the
 * proposal's org, instead of posting to QuoxFlow. decide() (decision.js) is still the only writer
 * of receipts and outbox rows; dispatcher.js routes a claimed row here when its decided revision
 * carries a handoff, and keeps the same backoff / retire bookkeeping for it.
 *
 * Keyed on operation_id, durable in handoff_results (proposals.db):
 *   - a row already verified for this operation answers already_applied with no network call
 *     (a crash between verify and ack replays the SAME operation_id);
 *   - otherwise create the stream; 409 (the id exists) READS it and counts as already_applied
 *     only when it is in this org, this roadmap and has the same name, else a terminal conflict;
 *   - a create is then VERIFIED by reading the stream back (exists, same id, name and roadmap).
 *
 *   no answer, 5xx, 429      transient (backoff, then retry, retire at maxAttempts)
 *   any other 4xx            terminal (retired at once)
 *   verify read mismatch     transient failure (the next attempt reads it again via the 409 path)
 *
 * The executor hands the client the stream with actor "<decided_by> via proposals" plus the
 * provenance (receipt_id, decided_by), never the producer.
 *
 * Production uses createGovernedQuoxplanHandoffClient (ROADY-2 decision): every call goes through
 * the collector's own governed /api/v1/quoxplan proxy, so QuoxPlan's org guard, the proxy's
 * quoxplan.stream.created AEE envelope and its evidence path all run. The proxy's entitlement gate
 * waves a pure service-key caller through, so the governed client first runs that SAME gate
 * (requirePluginEntitlement('quoxplan'), injected from server.js) in-process with the proposal's
 * org as the scope; a refusal comes back as the gate's own answer (402 terminal, 503 transient).
 * The proxy stamps actor "service" over a service caller's body, so the human provenance rides in
 * the stream's tags instead: via-proposals and receipt-<receipt_id>. Evidence on this side is the
 * ids-only witness quox.proposals.handoff.applied (with decided_by).
 *
 * createQuoxplanHandoffClient (direct to QuoxPlan) is the earlier transport; it is NOT wired
 * anywhere and must not be, since it skips the entitlement gate and the proxy envelope.
 */

const S = require('./store.js');
const { resolveQuoxplanUrl } = require('../quoxplanUrl.js');

const ACTOR = 'proposals-dispatcher';
const TIMEOUT_MS = 10_000;

function dispatcher() {
  // Lazy: dispatcher.js requires this module inside runTick.
  return require('./dispatcher.js');
}
function transient(message, extra = {}) { const { DispatchError } = dispatcher(); return new DispatchError(message, { terminal: false, ...extra }); }
function terminal(message, extra = {}) { const { DispatchError } = dispatcher(); return new DispatchError(message, { terminal: true, ...extra }); }

function parse(s) { try { return JSON.parse(s); } catch { return null; } }

/**
 * The handoff a claimed outbox row stands for, or null when it is not a quoxplan_handoff (then
 * the QuoxFlow path takes it). Reads the receipt and the exact revision it decided.
 */
function handoffForJob(db, job) {
  const rc = db.prepare('SELECT proposal_id, revision, verb, decided_by, action_hash FROM decision_receipts WHERE org_id = ? AND receipt_id = ?')
    .get(job.org_id, job.receipt_id);
  if (!rc || rc.verb !== 'approve') return null;
  const rev = S.revisionRow(db, job.org_id, rc.proposal_id, rc.revision);
  if (!rev || rev.action_hash !== rc.action_hash) return null;
  const h = S.handoffOf(parse(rev.action_json));
  if (!h) return null;
  return { ...h, proposal_id: rc.proposal_id, decided_by: rc.decided_by };
}

function codeOf(body) {
  if (!body || typeof body !== 'object') return '';
  return String(body.error || body.code || '').slice(0, 120);
}
/** A non-2xx QuoxPlan answer as a DispatchError: 429 and 5xx transient, other 4xx terminal. */
function classify(what, r) {
  const msg = `quoxplan ${what} ${r.status} ${codeOf(r.body)}`.trim();
  if (r.status === 429 || r.status >= 500 || r.status < 400) return transient(msg, { status: r.status });
  return terminal(msg, { status: r.status });
}
function streamOf(body) { return body && typeof body === 'object' && body.stream && typeof body.stream === 'object' ? body.stream : null; }
function matches(stream, h) {
  return !!stream && stream.id === h.stream.id && stream.name === h.stream.name
    && (stream.roadmap_id === undefined || stream.roadmap_id === h.roadmap_id);
}

function ensureRow(db, job, h, now) {
  db.prepare(`INSERT INTO handoff_results (org_id, operation_id, proposal_id, roadmap_id, stream_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (operation_id) DO NOTHING`)
    .run(job.org_id, job.operation_id, h.proposal_id, h.roadmap_id, h.stream.id, now, now);
  return db.prepare('SELECT * FROM handoff_results WHERE org_id = ? AND operation_id = ?').get(job.org_id, job.operation_id);
}

/**
 * Executor for one claimed handoff row. Resolves 'applied' | 'already_applied'; throws a
 * DispatchError otherwise (dispatchOnce marks the row failed, markFailure adds the backoff).
 * `pre` is the handoff when the router already read it.
 */
function createHandoffExecutor({ db, now, client }) {
  return async (job, pre) => {
    const h = pre !== undefined ? pre : handoffForJob(db, job);
    if (!h) throw terminal('not a quoxplan handoff');
    const ref = `quoxplan:${h.roadmap_id}/${h.stream.id}`;
    const prior = ensureRow(db, job, h, now);
    if (prior && prior.verified_at) return 'already_applied';

    let outcome;
    try {
      if (!client || typeof client.createStream !== 'function' || typeof client.getStream !== 'function') {
        throw transient('quoxplan client not configured');
      }
      const read = async () => {
        try { return await client.getStream({ orgId: job.org_id, streamId: h.stream.id }); } catch (err) {
          throw transient(`quoxplan unreachable on read: ${(err && err.message) || err}`);
        }
      };
      let created;
      try {
        created = await client.createStream({
          orgId: job.org_id, roadmapId: h.roadmap_id, body: { ...h.stream, actor: `${h.decided_by} via proposals` },
          provenance: { receipt_id: job.receipt_id, decided_by: h.decided_by },
        });
      } catch (err) {
        throw transient(`quoxplan unreachable on create: ${(err && err.message) || err}`);
      }
      if (created.status >= 200 && created.status < 300) {
        const v = await read();
        if (v.status === 429 || v.status >= 500) throw classify('verify read', v);
        if (v.status !== 200 || !matches(streamOf(v.body), h)) {
          throw transient(`quoxplan verify failed: stream ${h.stream.id} read back ${v.status === 200 ? 'with a different name or roadmap' : `as ${v.status}`}`);
        }
        outcome = 'created';
      } else if (created.status === 409) {
        const g = await read();
        if (g.status === 429 || g.status >= 500) throw classify('read of existing stream', g);
        if (g.status === 200 && matches(streamOf(g.body), h)) outcome = 'already_applied';
        else throw terminal(`quoxplan conflict: stream id ${h.stream.id} already exists ${g.status === 200 ? 'with a different name or roadmap' : 'outside this org'}`, { status: 409, code: 'conflict' });
      } else {
        throw classify('create', created);
      }
    } catch (err) {
      const msg = String((err && err.message) || err || 'failed').slice(0, 500);
      db.prepare('UPDATE handoff_results SET last_error = ?, updated_at = ? WHERE org_id = ? AND operation_id = ?').run(msg, now, job.org_id, job.operation_id);
      if (err && typeof err.terminal === 'boolean') throw err;
      throw transient(msg);
    }

    db.prepare('UPDATE handoff_results SET ref = ?, outcome = ?, verified_at = ?, last_error = NULL, updated_at = ? WHERE org_id = ? AND operation_id = ?')
      .run(ref, outcome, now, now, job.org_id, job.operation_id);
    // Ids only: WARD is append-only, so never the stream name, summary or the action body.
    S.witness({ orgId: job.org_id, actorKind: 'service', actorId: ACTOR }, 'quox.proposals.handoff.applied', {
      proposal_id: h.proposal_id, operation_id: job.operation_id, receipt_id: job.receipt_id,
      roadmap_id: h.roadmap_id, stream_id: h.stream.id, outcome, decided_by: h.decided_by,
    });
    return outcome === 'created' ? 'applied' : 'already_applied';
  };
}

/**
 * The QuoxPlan client the dispatcher uses in production. Returns { status, body } for any HTTP
 * answer; throws when there is no answer. Base URL (lib/quoxplanUrl.js) and service key are read
 * at call time. Refuses an org-less call: QuoxPlan treats a missing org header as unrestricted.
 */
function createQuoxplanHandoffClient({ fetchImpl, baseUrl, serviceKey, timeoutMs = TIMEOUT_MS } = {}) {
  async function call(method, p, orgId, body) {
    if (typeof orgId !== 'string' || !orgId) throw new Error('a quoxplan handoff call needs an org');
    const f = fetchImpl || fetch;
    const base = String(baseUrl || resolveQuoxplanUrl()).replace(/\/+$/, '');
    const key = serviceKey !== undefined ? serviceKey : (process.env.INTERNAL_SERVICE_KEY || '');
    const headers = { Accept: 'application/json', 'X-Quoxplan-Org': orgId, ...(key ? { 'X-Service-Key': key } : {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await f(`${base}${p}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: ctrl.signal });
      let json = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, body: json };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    createStream: ({ orgId, roadmapId, body }) => call('POST', `/api/v1/roadmaps/${encodeURIComponent(roadmapId)}/streams`, orgId, body || {}),
    getStream: ({ orgId, streamId }) => call('GET', `/api/v1/streams/${encodeURIComponent(streamId)}`, orgId),
  };
}

const PROXY_TIMEOUT_MS = 35_000; // the proxy waits up to 30 s on QuoxPlan; wait longer so it answers first
const PROVENANCE_TAG = 'via-proposals';
const GATE_TIMEOUT_MS = 15_000; // a gate that never answers is unavailable, never a pass

/** The stream tags plus the human provenance (deduplicated, original order first). */
function provenanceTags(tags, provenance) {
  const out = Array.isArray(tags) ? tags.slice() : [];
  const add = (t) => { if (!out.includes(t)) out.push(t); };
  add(PROVENANCE_TAG);
  if (provenance && typeof provenance.receipt_id === 'string' && provenance.receipt_id) add(`receipt-${provenance.receipt_id}`);
  return out;
}

/**
 * Run an express entitlement middleware in-process for one org. Resolves null when it calls
 * next(), else the { status, body } it answered with. A gate that throws is unavailable (503).
 */
function runGate(gate, orgId, method, timeoutMs = GATE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => finish({ status: 503, body: { error: 'entitlement_check_timeout' } }), timeoutMs);
    function finish(v) { if (!done) { done = true; clearTimeout(timer); resolve(v); } }
    let status = 200;
    const res = {
      status(code) { status = code; return res; },
      json(body) { finish({ status, body }); return res; },
      send(body) { finish({ status, body }); return res; },
      end() { finish({ status, body: null }); return res; },
    };
    const req = { method, user: { id: 'proposals-dispatcher', org_id: orgId }, headers: {}, body: {} };
    Promise.resolve()
      .then(() => gate(req, res, (err) => finish(err ? { status: 503, body: { error: 'entitlement_check_failed' } } : null)))
      .catch(() => finish({ status: 503, body: { error: 'entitlement_check_failed' } }));
  });
}

/**
 * The production client: the collector's governed /api/v1/quoxplan proxy, entitlement-gated
 * in-process for the proposal's org first. Same { status, body } / throw-on-no-answer contract.
 * entitlementGate is server.js requirePluginEntitlement('quoxplan'); without one every call is
 * refused as unavailable (503, transient), never waved through.
 */
function createGovernedQuoxplanHandoffClient({ entitlementGate, fetchImpl, collectorUrl, serviceKey, timeoutMs = PROXY_TIMEOUT_MS, gateTimeoutMs = GATE_TIMEOUT_MS } = {}) {
  async function call(method, p, orgId, body) {
    if (typeof orgId !== 'string' || !orgId) throw new Error('a quoxplan handoff call needs an org');
    if (typeof entitlementGate !== 'function') return { status: 503, body: { error: 'entitlement_gate_missing' } };
    const refused = await runGate(entitlementGate, orgId, method, gateTimeoutMs);
    if (refused) return refused;
    const f = fetchImpl || fetch;
    const base = String(collectorUrl || process.env.COLLECTOR_URL || 'http://localhost:9848').replace(/\/+$/, '');
    const key = serviceKey !== undefined ? serviceKey : (process.env.INTERNAL_SERVICE_KEY || '');
    const headers = { Accept: 'application/json', 'X-Org-ID': orgId, ...(key ? { 'X-Service-Key': key } : {}) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await f(`${base}/api/v1/quoxplan${p}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: ctrl.signal });
      let json = null;
      try { json = await res.json(); } catch { json = null; }
      return { status: res.status, body: json };
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    createStream: ({ orgId, roadmapId, body, provenance }) => {
      const b = { ...(body || {}) };
      b.tags = provenanceTags(b.tags, provenance);
      return call('POST', `/roadmaps/${encodeURIComponent(roadmapId)}/streams`, orgId, b);
    },
    getStream: ({ orgId, streamId }) => call('GET', `/streams/${encodeURIComponent(streamId)}`, orgId),
  };
}

module.exports = {
  handoffForJob, createHandoffExecutor, createQuoxplanHandoffClient, createGovernedQuoxplanHandoffClient,
  provenanceTags, PROVENANCE_TAG, classify,
};
