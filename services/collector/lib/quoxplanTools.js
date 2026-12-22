/**
 * QuoxPlan Agent Tools (QUOXPLAN-P4, write tools added QUOXPLAN-P7)
 *
 * Tool handlers giving ROADY (and the orchestrator) direct access to the
 * QuoxPlan store, which since the 2026-07-25 cutover IS the canonical Quox
 * roadmap (roadmap id quox-strategic) alongside the Meridian demo corpus.
 * The legacy roadmap_* tools are retired pointers; quoxplan_* is the only
 * live tool family.
 *
 * Reads (quoxplan_roadmaps, quoxplan_brief, quoxplan_followups, quoxplan_streams,
 * quoxplan_search, quoxplan_stream_brief, quoxplan_notes, quoxplan_timeline) fetch
 * the QuoxPlan server directly (same URL/env var the collector's
 * /api/v1/quoxplan/* proxy uses — server.js ~:8406), with a 5s timeout and a
 * graceful error string on any failure (network, timeout, non-2xx, bad JSON)
 * so a missing/unreachable QuoxPlan server never throws into the agent loop.
 * No evidence requirement for reads, so the direct hop is preferred for
 * lower latency.
 *
 * Injection hardening: the only user-controlled inputs are roadmap_id,
 * stream_id and lens, all of which are encodeURIComponent'd into the URL
 * path/query — never string-interpolated into a shell command or template
 * that could be reinterpreted, and `lens` is validated against an allowlist
 * before use (invalid values fall back to 'focus').
 *
 * QUOXPLAN-P7 write tools (quoxplan_add_note, quoxplan_set_status,
 * quoxplan_tick_phase, quoxplan_request_complete) route their mutating
 * calls through the collector's OWN /api/v1/quoxplan/* proxy (server.js
 * ~:8474) rather than hitting the QuoxPlan server directly — the proxy is
 * the ONLY place AEE emission (resolveQuoxplanAeeIntent/emitQuoxplanAEE) and
 * WARD witnessing happen, so a direct-to-server write would be unwitnessed
 * despite the tool descriptions' claims. Authenticated with X-Service-Key
 * (INTERNAL_SERVICE_KEY), which requireServiceOrUserAuth() accepts as a
 * service-to-service caller; x-org-id is forwarded when the calling agent's
 * ctx carries an orgId. Same fetch/timeout/error-shape discipline as reads,
 * plus two hard guardrails:
 *  - Post-cutover: quox-strategic is writable like any roadmap (the old
 *    read-replica refusal was lifted at cutover); every mutation is
 *    evented and AEE-witnessed at the governed proxy boundary.
 *  - COMPLETE guard: agents can never set a stream to COMPLETE directly.
 *    quoxplan_set_status refuses locally (never even calls the server);
 *    quoxplan_request_complete is the HITL escape hatch — it files an
 *    HITL Inbox approval (mirrors pushWazuhApproval, server.js ~:7005) and the
 *    actual COMPLETE PATCH + quoxplan.stream.completed AEE envelope only
 *    happen once the owner approves, via the collector's
 *    /api/internal/quoxplan/approvals/decide handler.
 *
 * QINTEL Phase 1b (the loop in chat): quoxplan_read_plan (full plan doc +
 * version list, a read), quoxplan_write_plan (PUT a new plan version),
 * quoxplan_update_stream (PATCH an allowlist of stream fields; status is
 * refused, it stays on quoxplan_set_status), quoxplan_followup_add and
 * quoxplan_followup_done (QuoxPlan action items). Same read/write split and
 * governed proxy as above.
 */

const QUOXPLAN_URL = process.env.QUOXPLAN_URL || 'http://host.docker.internal:3107';
// QUOXPLAN-P7 governance fix: write tools no longer hit QUOXPLAN_URL
// directly — they go through the collector's own /api/v1/quoxplan/* proxy
// (same process, loopback), which is the sole boundary where AEE evidence
// is emitted for these mutations. See module doc comment above.
const COLLECTOR_URL = process.env.COLLECTOR_URL || 'http://localhost:9848';
const FETCH_TIMEOUT_MS = 5000;
// Writes go through the collector's governed proxy, which waits up to 30s on QuoxPlan. The tool must wait LONGER,
// so a slow QuoxPlan gets a definite answer from the proxy instead of the tool aborting a write that may land
// (plan-proof-tick-phase ev_mvbytalv_e151b8, 2026-10-17).
const QUOXPLAN_WRITE_TIMEOUT_MS = 35000;
const VALID_LENSES = ['focus', 'tier', 'all'];
// quoxplan_followups: the QuoxPlan server's action-item statuses, and the row cap a chat answer needs.
const FOLLOWUP_STATUSES = ['OPEN', 'DONE', 'CANCELLED'];
const FOLLOWUPS_MAX = 40;
// QINTEL 1b: a plan doc handed to chat is capped so one huge plan cannot swamp the context; the cap is reported.
const PLAN_BODY_MAX = 60000;
// quoxplan_update_stream: the only stream fields chat may change. status is deliberately absent (quoxplan_set_status
// owns it and COMPLETE is owner-gated through quoxplan_request_complete).
const UPDATABLE_STREAM_FIELDS = ['name', 'summary', 'tier', 'tags', 'depends_on', 'parent_id'];
const FOLLOWUP_SET_STATUSES = ['DONE', 'CANCELLED', 'OPEN'];

// HITL completion (quoxplan_request_complete, below): mints an HITL Inbox
// approval card directly, same shape as pushWazuhApproval (server.js ~:7005)
// — this module has no access to server.js's private helper, so the
// mint call is self-contained here. The decide callback lives in server.js
// at /api/internal/quoxplan/approvals/decide (mirrors /api/internal/wazuh/
// approvals/decide verbatim), which is where the actual COMPLETE PATCH and
// the quoxplan.stream.completed AEE envelope are issued once approved.
const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://auth:3101';
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || '';
const { mintInboxItem } = require('./inboxMint.js');

async function quoxplanGet(path, ctx) {
  const url = `${QUOXPLAN_URL}${path}`;
  let res;
  try {
    // QuoxPlan's serviceKeyGate requires X-Service-Key on reads as well as
    // writes (BRAIN2-AUDIT 2026-10-05: every agent read tool 401'd).
    const headers = {};
    if (INTERNAL_SERVICE_KEY) headers['X-Service-Key'] = INTERNAL_SERVICE_KEY;
    // Per-org scope (CLI parity, 2026-11-06): forward the caller's org exactly as the collector proxy does for
    // `quox plan`, so the QuoxPlan server's orgGuard shows this org its own roadmaps and 404s a foreign org's ids.
    // A read with no org would be unrestricted on the server; the org gate below refuses an org-less caller first.
    if (ctx && ctx.orgId) headers['X-Quoxplan-Org'] = ctx.orgId;
    res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`QuoxPlan server unreachable (${err.message}). Is it running on ${QUOXPLAN_URL}?`);
  }
  if (!res.ok) {
    let bodyExcerpt = '';
    try { bodyExcerpt = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    // The status rides on the error (QINTEL R5) so a caller can tell a foreign or missing id (404) from an outage.
    throw Object.assign(new Error(`QuoxPlan server returned ${res.status} ${res.statusText}${bodyExcerpt ? `: ${bodyExcerpt}` : ''}`), { status: res.status });
  }
  try {
    return await res.json();
  } catch (err) {
    throw new Error(`QuoxPlan server returned invalid JSON (${err.message})`);
  }
}

/** Shared POST/PATCH request helper (QUOXPLAN-P7 write tools). Routes
 * through the collector's own /api/v1/quoxplan/* proxy (server.js ~:8474),
 * NOT the QuoxPlan server directly — the proxy is the governed boundary
 * where AEE evidence is emitted for a successful mutation, so any write
 * that bypassed it would be silently unwitnessed. `path` is the
 * quoxplan-relative path WITHOUT the `/api/v1` prefix (e.g.
 * `/streams/CL-SUPPORT-KB/notes`); the proxy's own rewrite adds `/api/v1`
 * back on before forwarding to the QuoxPlan server, so passing it here too
 * would double it up.
 *
 * Auth: X-Service-Key (INTERNAL_SERVICE_KEY) — requireServiceOrUserAuth()
 * (utils/httpAuth.js) accepts this as a service-to-service caller. When the
 * calling tool's ctx carries an orgId (agent invocation context), it is
 * forwarded as x-org-id so the proxy can scope the mutation.
 *
 * Mirrors quoxplanGet's timeout/error-shape discipline: network failures,
 * timeouts and non-2xx responses all become a single readable Error whose
 * .message is safe to hand straight back to the agent as the "error" field.
 * 4xx bodies are JSON ({ error: '...' }); that message is folded into the
 * thrown error so validation failures (bad status, missing note body, etc.)
 * surface as readable text rather than a stack trace. */
async function quoxplanWrite(method, path, body, ctx) {
  const url = `${COLLECTOR_URL}/api/v1/quoxplan${path}`;
  const headers = { 'Content-Type': 'application/json' };
  if (INTERNAL_SERVICE_KEY) headers['X-Service-Key'] = INTERNAL_SERVICE_KEY;
  if (ctx && ctx.orgId) headers['x-org-id'] = ctx.orgId;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(QUOXPLAN_WRITE_TIMEOUT_MS),
    });
  } catch (err) {
    // A timeout is an UNKNOWN outcome, not "unreachable": the proxy may already have applied the write, and
    // retrying a note would duplicate it.
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`QuoxPlan did not answer within ${Math.round(QUOXPLAN_WRITE_TIMEOUT_MS / 1000)}s, so this change may or may not have been applied. Read the stream back (quoxplan_stream_brief or quoxplan_notes) before retrying.`);
    }
    throw new Error(`QuoxPlan governed proxy unreachable (${err.message}). Is the collector running on ${COLLECTOR_URL}?`);
  }
  let json = null;
  try { json = await res.json(); } catch { /* body may be empty/non-JSON */ }
  if (!res.ok) {
    let detail = json && json.error ? json.error : `${res.status} ${res.statusText}`;
    // QINTEL 1b: the server names WHAT it refused beside the reason (unknown dependency ids, the cycle path, the
    // offending id); fold it in so the agent can say which stream was wrong rather than only "unknown dependency".
    if (json && Array.isArray(json.ids) && json.ids.length) detail += `: ${json.ids.join(', ')}`;
    if (json && Array.isArray(json.cycle) && json.cycle.length) detail += ` (${json.cycle.join(' -> ')})`;
    else if (json && typeof json.id === 'string' && json.id) detail += ` (${json.id})`;
    throw new Error(`QuoxPlan server rejected the request (${res.status}): ${detail}`);
  }
  return json;
}

/**
 * Fetches a stream's full detail for write-path callers. Since the
 * 2026-07-25 cutover QuoxPlan IS the canonical roadmap store, so
 * quox-strategic is writable like any other roadmap (the pre-cutover
 * replica refusal is gone). COMPLETE stays owner-gated via the HITL flow.
 * Returns the detail object ({ stream, phases, ... }) so callers that also
 * need it (e.g. quoxplan_tick_phase resolving a phase id) don't fetch twice.
 * Throws a readable Error for "not found"; callers catch and wrap into
 * { success: false, error }.
 */
async function assertWritableStream(streamId, ctx) {
  const detail = await quoxplanGet(`/api/v1/streams/${encodeURIComponent(streamId)}`, ctx);
  if (!detail || !detail.stream) {
    throw new Error(`Stream "${streamId}" not found`);
  }
  return detail;
}

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

/** Push a QuoxPlan stream-completion approval card to HITL Inbox. Mirrors
 * pushWazuhApproval's shape (server.js ~:7005): POST to the auth service's
 * internal inbox endpoint with the service key, kind='approval', and a
 * payload carrying the action + action_params + callback_url the collector's
 * decide endpoint expects. Returns { ok, itemId, error }. */
async function pushQuoxplanApproval({ orgId, title, bodyMd, actionParams }) {
  if (!INTERNAL_SERVICE_KEY) {
    console.error('[QuoxPlan HITL] INTERNAL_SERVICE_KEY not set — cannot push inbox approval');
    return { ok: false, itemId: null, error: 'INTERNAL_SERVICE_KEY not configured' };
  }
  const org = orgId || 'system';
  // quox#562: mechanics live in lib/inboxMint.js (one tested shape for the
  // auth 201 { item: { id } } and dedup 200 { existing_item_id } responses).
  const r = await mintInboxItem({
    orgId: org, title, bodyMd, kind: 'approval', priority: 'high',
    payload: {
      source: 'quoxplan',
      what: {
        action: 'mark stream COMPLETE',
        target: `stream ${actionParams?.streamId || actionParams?.stream_id || actionParams?.id || 'unknown'}`,
        summary: `mark QuoxPlan stream ${actionParams?.streamId || actionParams?.stream_id || actionParams?.id || 'unknown'} COMPLETE`,
      },
      action: 'quoxplan.stream.complete',
      action_params: actionParams,
      callback_url: '/api/internal/quoxplan/approvals/decide',
    },
  }, { authBaseUrl: AUTH_SERVICE_URL, serviceKey: INTERNAL_SERVICE_KEY });
  return { ok: r.ok, itemId: r.itemId, error: r.error };
}

/** Flattens the nested (substreams / tier-grouped) response of
 * GET /roadmaps/:id/streams into raw stream nodes (substreams included). */
function flattenStreamNodes(node, out) {
  if (Array.isArray(node)) {
    for (const item of node) flattenStreamNodes(item, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  // Tier-grouped shape: { tier, streams: [...] }
  if (Array.isArray(node.streams)) {
    flattenStreamNodes(node.streams, out);
    return out;
  }
  // Stream node shape (rowToStream + optional substreams/focus_reasons)
  if (node.id) {
    out.push(node);
    if (Array.isArray(node.substreams) && node.substreams.length > 0) {
      flattenStreamNodes(node.substreams, out);
    }
  }
  return out;
}

// QUOXPLAN-TERMINAL (2026-11-08): a dependency is only worth surfacing while it is unfinished. The old blocked_by
// echoed raw depends_on, so a chat said "blocked by" streams that were already COMPLETE. Same rule as the server's
// brief: a dep counts when the stream exists in the roadmap and is not COMPLETE; unknown ids are dropped.
function unmetDeps(node, statusById) {
  if (!Array.isArray(node.depends_on)) return [];
  return node.depends_on.filter((id) => statusById.has(id) && statusById.get(id) !== 'COMPLETE');
}

const VALID_STATUSES = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED', 'DECISION_NEEDED', 'COMPLETE'];
const STREAMS_DEFAULT_LIMIT = 40;
const STREAMS_MAX_LIMIT = 200;
const SEARCH_LIMIT = 20;
const SEARCH_MATCHES_PER_STREAM = 3;
const BRIEF_MAX_TOP = 25;
// The brief's keys, exactly as the contract names them. Anything else the server adds is dropped so the chat
// context stays compact (no plan bodies, no full note lists).
const BRIEF_KEYS = ['roadmap_id', 'generated_at', 'totals', 'top', 'needs_you', 'needs_you_total', 'recent', 'recent_total', 'stale', 'unblockers'];

/** Normalises an optional status input. Returns { status } (undefined when absent) or { error }. */
function normaliseStatus(status) {
  if (status === undefined || status === null || String(status).trim() === '') return { status: undefined };
  const s = String(status).trim().toUpperCase();
  if (!VALID_STATUSES.includes(s)) return { error: `invalid status "${status}": use one of ${VALID_STATUSES.join(', ')}` };
  return { status: s };
}

// ─── Org gate (CROSS-ORG LEAK FIX, 2026-08-15) ──────────────────────────────
// QuoxPlan is single-tenant today, and these tools hopped straight to it with
// no org check — so ANY org's MCP identity received the LIVE strategic
// roadmap (found by the field agent on a ExampleVPN dev server, confirmed by the
// owner). Until per-org QuoxPlan lands (DEVSUITE plan v6), the roadmap is
// served ONLY to the instance's owning org, recorded server-side in auth's
// instance_config under 'quoxplan.owner_org_id' (no env-only config; a
// Settings surface for it is filed). Fail-closed: unset key or missing
// caller org both deny.
const AUTH_SERVICE_URL_FOR_GATE = process.env.AUTH_SERVICE_URL || 'http://auth:3101';
let _ownerOrgCache = { value: undefined, expires: 0 };

async function resolveQuoxplanOwnerOrgId() {
  if (_ownerOrgCache.expires > Date.now()) return _ownerOrgCache.value;
  try {
    const res = await fetch(`${AUTH_SERVICE_URL_FOR_GATE}/api/internal/instance/disposable-test`, {
      headers: { 'x-service-key': process.env.INTERNAL_SERVICE_KEY || '' },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return undefined; // do not cache failures
    const body = await res.json();
    _ownerOrgCache = { value: body.quoxplan_owner_org_id || null, expires: Date.now() + 60000 };
    return _ownerOrgCache.value;
  } catch {
    return undefined;
  }
}

const QUOXPLAN_ORG_DENIED =
  'QuoxPlan needs an organisation-scoped session: this call carried no organisation, so it was refused '
  + 'before reading any roadmap. Log in to an organisation first.';

// Test-only escape hatch: handler-logic suites predate the gate and test the
// handlers, not the gate; the gate suite flips this back on explicitly.
// globalThis-backed so it survives vi.resetModules() re-requires in the suite.
function _setOrgGateDisabledForTests(v) {
  globalThis.__QUOXPLAN_ORG_GATE_DISABLED__ = !!v;
  _ownerOrgCache = { value: undefined, expires: 0 };
}

async function quoxplanOrgGate(ctx) {
  if (globalThis.__QUOXPLAN_ORG_GATE_DISABLED__) return null;
  // PER-ORG (CLI parity, 2026-11-06): the collector proxy went per-org on 2026-08-20 (DEVSUITE phase 6: the live
  // roadmap was reassigned to the owner's real org and the QuoxPlan server's orgGuard enforces per-route visibility,
  // 404 for a foreign org). These tools kept the owner-org-only gate, so chat refused QuoxPlan in every other org while
  // `quox plan` served it. Now every org reaches its OWN roadmaps (each read forwards X-Quoxplan-Org, each write goes
  // through the proxy with x-org-id), exactly the CLI's scope. Fail closed: a caller with no org gets nothing, since
  // an org-less read would be unrestricted on the server.
  const callerOrg = ctx && ctx.orgId;
  if (!callerOrg) return { success: false, error: QUOXPLAN_ORG_DENIED };
  return null;
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

// Words that say "a roadmap" without naming one: alone they must never match a roadmap.
const ROADMAP_GENERIC_WORDS = new Set(['the', 'and', 'our', 'my', 'your', 'for', 'plan', 'plans', 'roadmap', 'roadmaps', 'project', 'stream', 'streams']);
async function matchRoadmapsByName(q, ctx) {
  const words = String(q).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !ROADMAP_GENERIC_WORDS.has(w));
  if (!words.length) return [];
  try {
    const data = await quoxplanGet('/api/v1/roadmaps', ctx);
    const rows = Array.isArray(data && data.roadmaps) ? data.roadmaps : [];
    return rows
      .map((r) => ({ r, hits: words.filter((w) => `${r.id} ${r.name || ''}`.toLowerCase().includes(w)).length }))
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .slice(0, 5)
      .map(({ r }) => ({ id: r.id, name: r.name, stream_count: r.stream_count }));
  } catch (err) {
    // A failed roadmap read must not turn a successful (empty) stream search into an error, but it is reported,
    // never passed off as "no roadmap matched".
    return { error: err.message };
  }
}

// QINTEL (SEER scratch run 2026-11-18, plan-blocked-streams): chat read roadmap "quox-strategic" in the scratch org, the
// QuoxPlan server's orgGuard answered 404 (that roadmap is another org's) and chat answered "streams not_found". A
// roadmap-scoped read that 404s now lists the roadmaps that ARE in the caller's org, read with the SAME org header (so
// it can never reveal another org's roadmap). Only when the id is absent from that list is it called not-in-org; a list
// read that fails leaves the 404 as it was, nothing invented.
const ROADMAPS_IN_ORG_MAX = 20;
// quoxplan_timeline: the row cap a chat answer needs; critical_path and finishes_last are always complete.
const TIMELINE_MAX_ROWS = 120;
async function roadmapReadFailure(err, roadmapId, ctx) {
  const out = { success: false, error: err.message };
  if (!/ returned 404\b/.test(String(err && err.message))) return out;
  let list;
  try {
    const data = await quoxplanGet('/api/v1/roadmaps', ctx);
    list = (Array.isArray(data && data.roadmaps) ? data.roadmaps : []).map((r) => ({ id: r.id, name: r.name }));
  } catch {
    return out;
  }
  if (list.some((r) => r.id === roadmapId)) return out;
  out.roadmap_not_in_org = true;
  out.roadmaps_in_org = list.slice(0, ROADMAPS_IN_ORG_MAX);
  out.hint = list.length
    ? `There is no roadmap "${roadmapId}" in this organisation. Its roadmaps are: ${out.roadmaps_in_org.map((r) => `${r.name} (id ${r.id})`).join('; ')}. Tell the person "${roadmapId}" is not a roadmap here; if they meant one of these, read it by its id and say which one you read.`
    : `There is no roadmap "${roadmapId}" in this organisation, and it has no roadmaps yet. Say so plainly.`;
  return out;
}

const QUOXPLAN_TOOLS = {

  quoxplan_roadmaps: {
    name: 'quoxplan_roadmaps',
    description: 'List the QuoxPlan roadmaps (the LIVE canonical roadmap store since the 2026-07-25 cutover; org-gated to the caller\'s organisation: each org sees only its own roadmaps, and a roadmap id from another org is not found). Returns each roadmap with a compact status-count breakdown. Use for "what roadmaps exist in QuoxPlan" or to resolve a roadmap name to its id. '
      + 'default_roadmap_id is the roadmap `quox plan` uses when none is named (the first by name): when the ask names no roadmap, use it rather than choosing one yourself, '
      + 'say which roadmap you used, and name the others so the person can ask about them.',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
    execute: async (_args, ctx) => {
      try {
        const data = await quoxplanGet('/api/v1/roadmaps', ctx);
        const roadmaps = (data.roadmaps || []).map((r) => ({
          id: r.id,
          name: r.name,
          stream_count: r.stream_count,
          status_counts: r.status_counts,
        }));
        // SEER ev_mwo854jo_824dfa: the CLI's default roadmap (server order is by name; `quox plan` takes the first).
        return { success: true, count: roadmaps.length, default_roadmap_id: roadmaps.length ? roadmaps[0].id : null, roadmaps };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_brief: {
    name: 'quoxplan_brief',
    description: 'One-call summary of a whole QuoxPlan roadmap (the LIVE canonical roadmap store, org-gated to the caller\'s organisation). Use this FIRST for any priorities, what-next, what is blocked, what needs me, or what changed question, before listing streams. Totals are for the WHOLE roadmap (every stream, every status), not a lens or a page: totals.streams, totals.by_status, phases_done/phases_total. Also returns top (highest-priority unfinished top-level streams), needs_you (every BLOCKED or DECISION_NEEDED stream with its latest note, needs_you_total), recent (moved in the last days, recent_total), stale (in-progress streams quiet for 14+ days), and unblockers (unfinished streams other streams wait on, with unblocks, unblocks_total and unblocks_chain: unblocks_total is everything that finishing this frees, the whole downstream chain). unmet_deps lists only dependencies that are not COMPLETE: say "depends on unfinished X", and say "blocked" only when a stream\'s status is BLOCKED. '
      + 'When the ask names no roadmap, pass the default_roadmap_id from quoxplan_roadmaps (the roadmap `quox plan` uses), say which roadmap you used, and name the others.',
    input_schema: {
      type: 'object',
      properties: {
        roadmap_id: { type: 'string', description: 'QuoxPlan roadmap id (from quoxplan_roadmaps; ids are per organisation, so resolve the roadmap by name there rather than assuming one)' },
        top: { type: 'number', description: 'How many top-priority streams to return (default 7, max 25)' },
      },
      required: ['roadmap_id'],
    },
    execute: async ({ roadmap_id, top }, ctx) => {
      if (!roadmap_id) return { success: false, error: 'roadmap_id is required' };
      let query = '';
      if (top !== undefined && top !== null && !Number.isNaN(parseInt(top, 10))) {
        query = `?top=${Math.min(Math.max(parseInt(top, 10), 1), BRIEF_MAX_TOP)}`;
      }
      try {
        const data = await quoxplanGet(`/api/v1/roadmaps/${encodeURIComponent(roadmap_id)}/brief${query}`, ctx);
        const out = { success: true };
        for (const k of BRIEF_KEYS) if (data && data[k] !== undefined) out[k] = data[k];
        if (!out.roadmap_id) out.roadmap_id = roadmap_id;
        return out;
      } catch (err) {
        return roadmapReadFailure(err, roadmap_id, ctx);
      }
    },
  },

  // QUOXPLAN-TERMINAL P18 (ev_mxo1n2z2_f14b4f): chat guessed the critical path from depends_on, and a rerun drew a
  // roadmap it picked itself while `quox plan timeline` used the org default. This reads the server's schedule (the
  // same computeSchedule the CLI Gantt draws) and, with no roadmap named, takes the CLI default: the first roadmap the
  // org's list returns (quoxplan_roadmaps default_roadmap_id). A read: GETs only, org from ctx, never from args.
  quoxplan_timeline: {
    name: 'quoxplan_timeline',
    description: 'The QuoxPlan roadmap schedule as the server computes it (the same data `quox plan timeline` draws as a Gantt; org-gated to the caller\'s organisation). '
      + 'Use it for any question about the schedule, the order streams get done in, the critical path, what finishes last, how long the roadmap runs, or when a stream starts or ends. '
      + 'Answer from the server, do NOT infer the schedule from depends_on, effort or priority yourself: use this tool\'s critical_path, finishes_last, finish_offset_days and per-stream start_offset_days / end_offset_days / on_critical_path. '
      + 'Offsets are days from the roadmap start; PARKED streams are left out (parked_hidden counts them). '
      + 'With no roadmap_id it uses the org default roadmap (default_roadmap_id from quoxplan_roadmaps, the one `quox plan timeline` uses): do not choose a roadmap yourself, say which roadmap you used, and name other_roadmaps so the person can ask about them.',
    input_schema: {
      type: 'object',
      properties: {
        roadmap_id: { type: 'string', description: 'QuoxPlan roadmap id. Omit to use the org default roadmap (the CLI default). Ids are per organisation.' },
        scope: { type: 'string', description: 'Optional division / department scope (assignee_scope), same as `quox plan timeline --scope`' },
      },
      required: [],
    },
    execute: async ({ roadmap_id, scope } = {}, ctx) => {
      let roadmapId = roadmap_id ? String(roadmap_id) : '';
      const defaulted = !roadmapId;
      let others = null;
      if (defaulted) {
        try {
          const data = await quoxplanGet('/api/v1/roadmaps', ctx);
          const rows = Array.isArray(data && data.roadmaps) ? data.roadmaps : [];
          if (!rows.length) return { success: false, error: 'There are no roadmaps in this organisation, so there is no schedule to read. Say so plainly.' };
          roadmapId = rows[0].id;
          others = rows.slice(1, ROADMAPS_IN_ORG_MAX + 1).map((r) => ({ id: r.id, name: r.name }));
        } catch (err) {
          return { success: false, error: err.message };
        }
      }
      const query = scope ? `?scope=${encodeURIComponent(String(scope))}` : '';
      let data;
      try {
        data = await quoxplanGet(`/api/v1/roadmaps/${encodeURIComponent(roadmapId)}/timeline${query}`, ctx);
      } catch (err) {
        return defaulted ? { success: false, error: err.message } : roadmapReadFailure(err, roadmapId, ctx);
      }
      const rows = Array.isArray(data && data.timeline) ? data.timeline : [];
      const finish = rows.reduce((m, s) => Math.max(m, Number(s.end_offset_days) || 0), 0);
      const streams = rows.slice(0, TIMELINE_MAX_ROWS).map((s) => {
        const row = {
          id: s.id, name: s.name, status: s.status,
          start_offset_days: s.start_offset_days, end_offset_days: s.end_offset_days,
          on_critical_path: !!s.on_critical_path,
        };
        if (Array.isArray(s.blocked_by) && s.blocked_by.length) row.blocked_by = s.blocked_by;
        if (s.error) row.error = s.error;
        return row;
      });
      const out = {
        success: true,
        roadmap_id: roadmapId,
        roadmap_defaulted: defaulted,
        scope: (data && data.scope) || null,
        stream_count: rows.length,
        parked_hidden: (data && data.parked_hidden) || 0,
        finish_offset_days: finish,
        // Server order is by start offset, so the critical path reads first to last.
        critical_path: rows.filter((s) => s.on_critical_path).map((s) => s.id),
        finishes_last: rows.length ? rows.filter((s) => (Number(s.end_offset_days) || 0) === finish).map((s) => s.id) : [],
        streams,
      };
      if (rows.length > TIMELINE_MAX_ROWS) {
        out.truncated = true;
        out.returned = TIMELINE_MAX_ROWS;
      }
      if (others) out.other_roadmaps = others;
      return out;
    },
  },

  // QUOXPLAN-TERMINAL (owner 2026-11-08): QuoxPlan "action items" are named follow-ups everywhere a person sees them
  // (CLI `quox plan followups`, chat, dashboard); the server routes stay /action-items. Chat asked "what should I work
  // on" read the Action Tracker and called the board empty while QuoxPlan items were open, so this read names itself
  // apart from action_list.
  quoxplan_followups: {
    name: 'quoxplan_followups',
    description: 'QuoxPlan follow-ups: items raised on a roadmap when a stream goes BLOCKED or needs a DECISION, plus manual ones. NOT the Action Tracker board (that is action_list). Org-gated to the caller\'s organisation. Returns compact rows (id, stream_id, stream_name, title, status OPEN/DONE/CANCELLED, kind auto or manual, trigger blocked/decision for auto ones, due_at, created_at), newest first, capped at 40 with matched, returned and truncated. status filters (use OPEN for what is still waiting); stream_id narrows to one stream.',
    input_schema: {
      type: 'object',
      properties: {
        roadmap_id: { type: 'string', description: 'QuoxPlan roadmap id (from quoxplan_roadmaps)' },
        status: { type: 'string', enum: FOLLOWUP_STATUSES, description: 'Only follow-ups in this status (optional; OPEN for what is still waiting)' },
        stream_id: { type: 'string', description: 'Only this stream\'s follow-ups (optional)' },
      },
      required: ['roadmap_id'],
    },
    execute: async ({ roadmap_id, status, stream_id }, ctx) => {
      if (!roadmap_id) return { success: false, error: 'roadmap_id is required' };
      let st = null;
      if (status !== undefined && status !== null && String(status).trim() !== '') {
        st = String(status).trim().toUpperCase();
        if (!FOLLOWUP_STATUSES.includes(st)) {
          return { success: false, error: `invalid status "${status}" (expected ${FOLLOWUP_STATUSES.join(', ')})` };
        }
      }
      try {
        let items;
        if (stream_id) {
          // The per-stream route has no status filter (and no stream_name), so filter here.
          const data = await quoxplanGet(`/api/v1/streams/${encodeURIComponent(stream_id)}/action-items`, ctx);
          items = (Array.isArray(data && data.action_items) ? data.action_items : []).filter((a) => !st || a.status === st);
        } else {
          const q = st ? `?status=${encodeURIComponent(st)}` : '';
          const data = await quoxplanGet(`/api/v1/roadmaps/${encodeURIComponent(roadmap_id)}/action-items${q}`, ctx);
          items = Array.isArray(data && data.action_items) ? data.action_items : [];
        }
        const followups = items.slice(0, FOLLOWUPS_MAX).map((a) => {
          const auto = a.kind && a.kind !== 'manual';
          const row = {
            id: a.id,
            stream_id: a.stream_id,
            stream_name: a.stream_name ?? null,
            title: a.title,
            status: a.status,
            kind: auto ? 'auto' : 'manual',
          };
          if (auto) row.trigger = a.kind;
          row.due_at = a.due_at ?? null;
          row.created_at = a.created_at;
          return row;
        });
        const out = { success: true, roadmap_id, status: st };
        if (stream_id) out.stream_id = stream_id;
        out.matched = items.length;
        out.returned = followups.length;
        out.truncated = items.length > followups.length;
        out.followups = followups;
        return out;
      } catch (err) {
        return stream_id ? { success: false, error: err.message } : roadmapReadFailure(err, roadmap_id, ctx);
      }
    },
  },

  quoxplan_streams: {
    name: 'quoxplan_streams',
    description: 'List streams in one QuoxPlan roadmap (the LIVE canonical roadmap store, org-gated to the caller\'s organisation). For priorities, blocked or what-next questions call quoxplan_brief first; use this for a specific slice. Returns compact lines (id, name, tier, status, priority, unmet_deps) plus roadmap_total (every stream in the roadmap, whatever the lens), matched (streams in the lens after the status filter), returned and truncated. unmet_deps lists only dependencies that exist and are not COMPLETE. Default lens="focus" (what matters now: blockers, decisions needed, in-progress); lens="all" for the full list or lens="tier" for tier-grouped. status filters to one status; limit caps the lines (default 40, max 200). Use quoxplan_roadmaps first to find a roadmap_id.',
    input_schema: {
      type: 'object',
      properties: {
        roadmap_id: { type: 'string', description: 'QuoxPlan roadmap id (from quoxplan_roadmaps)' },
        lens: { type: 'string', enum: VALID_LENSES, description: 'focus (default), tier, or all' },
        status: { type: 'string', enum: VALID_STATUSES, description: 'Only streams with this status (optional)' },
        limit: { type: 'number', description: `Max streams to return (default ${STREAMS_DEFAULT_LIMIT}, max ${STREAMS_MAX_LIMIT})` },
      },
      required: ['roadmap_id'],
    },
    execute: async ({ roadmap_id, lens, status, limit }, ctx) => {
      if (!roadmap_id) return { success: false, error: 'roadmap_id is required' };
      const safeLens = VALID_LENSES.includes(lens) ? lens : 'focus';
      const st = normaliseStatus(status);
      if (st.error) return { success: false, error: st.error };
      const parsedLimit = parseInt(limit, 10);
      const cap = Number.isNaN(parsedLimit) ? STREAMS_DEFAULT_LIMIT : Math.min(Math.max(parsedLimit, 1), STREAMS_MAX_LIMIT);
      const base = `/api/v1/roadmaps/${encodeURIComponent(roadmap_id)}/streams?lens=`;
      try {
        // The whole roadmap (lens=all) is read once: it gives roadmap_total and the status of every dependency, which a
        // focus or tier lens may not contain. When the requested lens IS all, the one read serves both.
        const [data, allData] = safeLens === 'all'
          ? await quoxplanGet(`${base}all`, ctx).then((d) => [d, d])
          : await Promise.all([quoxplanGet(`${base}${encodeURIComponent(safeLens)}`, ctx), quoxplanGet(`${base}all`, ctx)]);
        const allNodes = flattenStreamNodes(allData.streams, []);
        const statusById = new Map(allNodes.map((n) => [n.id, n.status]));
        const inLens = flattenStreamNodes(data.streams, []).filter((n) => !st.status || n.status === st.status);
        const streams = inLens.slice(0, cap).map((n) => {
          const deps = unmetDeps(n, statusById);
          return {
            id: n.id,
            name: n.name,
            tier: n.tier,
            status: n.status,
            priority: n.priority,
            unmet_deps: deps.length > 0 ? deps : undefined,
          };
        });
        return {
          success: true,
          roadmap_id,
          lens: safeLens,
          status: st.status || null,
          roadmap_total: allNodes.length,
          matched: inLens.length,
          returned: streams.length,
          truncated: inLens.length > streams.length,
          streams,
        };
      } catch (err) {
        return roadmapReadFailure(err, roadmap_id, ctx);
      }
    },
  },

  quoxplan_search: {
    name: 'quoxplan_search',
    description: 'Free-text search across QuoxPlan streams (the LIVE canonical roadmap store, org-gated to the caller\'s organisation): stream id, name, summary, phase titles, notes and the plan document. Case-insensitive literal match. Use to find which stream covers a topic ("anything about voice calls?", "where did we note the licence fix?"). Also the first step for "the plan for <project>" questions ("what\'s the plan for our delivery service?"): a project\'s plan is usually a stream\'s plan document, so search by the project\'s name here, then read it with quoxplan_read_plan, before the knowledge brain. Returns up to 20 streams, each with up to 3 matching snippets and where they matched; optional roadmap_id and status narrow it. When no stream matches it also matches ROADMAP names (roadmaps_matched): to summarise a whole roadmap, follow its hint to quoxplan_brief.',
    input_schema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to search for' },
        roadmap_id: { type: 'string', description: 'Only search this roadmap (optional)' },
        status: { type: 'string', enum: VALID_STATUSES, description: 'Only streams with this status (optional)' },
      },
      required: ['text'],
    },
    execute: async ({ text, roadmap_id, status }, ctx) => {
      const q = text === undefined || text === null ? '' : String(text).trim();
      if (!q) return { success: false, error: 'text is required' };
      const st = normaliseStatus(status);
      if (st.error) return { success: false, error: st.error };
      const params = new URLSearchParams({ q });
      // The QuoxPlan server's search route names the roadmap filter `roadmap` (server/src/api/search.js).
      if (roadmap_id) params.set('roadmap', String(roadmap_id));
      if (st.status) params.set('status', st.status);
      params.set('limit', String(SEARCH_LIMIT));
      try {
        const data = await quoxplanGet(`/api/v1/search?${params.toString()}`, ctx);
        const all = Array.isArray(data && data.results) ? data.results : [];
        const results = all.slice(0, SEARCH_LIMIT).map((r) => ({
          id: r.id,
          name: r.name,
          status: r.status,
          roadmap_id: r.roadmap_id,
          matches: Array.isArray(r.matches) ? r.matches.slice(0, SEARCH_MATCHES_PER_STREAM) : [],
        }));
        const out = {
          success: true,
          q,
          roadmap_id: roadmap_id || null,
          status: st.status || null,
          returned: results.length,
          truncated: all.length > results.length || (typeof data.count === 'number' && data.count > results.length),
          results,
        };
        // Stream search never looks at ROADMAP names, so "what moved on the Harbour Bikes plan" found nothing and chat
        // said the plan did not exist (journey-plan-whats-moved, 2026-11-08). On an empty stream result, match the
        // caller's roadmaps by distinctive words and point the model at the whole-roadmap brief.
        if (results.length === 0 && !roadmap_id) {
          const matched = await matchRoadmapsByName(q, ctx);
          if (matched && matched.error) { out.roadmaps_matched = []; out.roadmaps_lookup_error = matched.error; return out; }
          out.roadmaps_matched = matched;
          if (matched.length) out.hint = 'No stream matched, but these roadmaps did by name: call quoxplan_brief with that roadmap_id for a summary of it.';
        }
        return out;
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_notes: {
    name: 'quoxplan_notes',
    description: 'Read the FULL append-only note history for one QuoxPlan stream, newest first. quoxplan_stream_brief truncates notes to a few lines inside its context pack; this returns them in full so you can read the actual progress log / timeline. (Tooling audit 2026-09-21: roady had no clean note reader.)',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
        limit: { type: 'number', description: 'Max notes to return (default 20, max 100)' },
      },
      required: ['stream_id'],
    },
    execute: async ({ stream_id, limit }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      try {
        const detail = await quoxplanGet(`/api/v1/streams/${encodeURIComponent(stream_id)}`, ctx);
        if (!detail || !detail.stream) return { success: false, error: `Stream "${stream_id}" not found` };
        const allNotes = Array.isArray(detail.notes) ? detail.notes : [];
        const cap = Math.min(Math.max(1, parseInt(limit) || 20), 100);
        const notes = allNotes.slice(0, cap).map((n) => ({ created_at: n.created_at, author: n.author || null, body: n.body }));
        return { success: true, stream_id, count: notes.length, total: allNotes.length, notes };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_stream_brief: {
    name: 'quoxplan_stream_brief',
    description: 'Get a distilled context pack for one QuoxPlan stream (the LIVE canonical roadmap store, org-gated to the owning organisation): header, phase progress, latest notes, start of the plan doc, dependencies, and recent events. This is the orientation tool — use it before answering questions about a specific QuoxPlan stream.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
      },
      required: ['stream_id'],
    },
    execute: async ({ stream_id }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      try {
        const detail = await quoxplanGet(`/api/v1/streams/${encodeURIComponent(stream_id)}`, ctx);
        const { stream, phases = [], plan, notes = [], events = [], depends_on = [], dependents = [] } = detail;
        if (!stream) return { success: false, error: `Stream "${stream_id}" not found` };

        const phasesDone = phases.filter((p) => p.status === 'DONE').length;
        const lines = [];
        lines.push(`${stream.id} — ${stream.name} (tier ${stream.tier}, ${stream.status}, priority ${stream.priority})`);
        if (stream.summary) lines.push(stream.summary);
        lines.push(`Phases: ${phasesDone}/${phases.length} done` + (phases.length > 0
          // One phase per entry with its own number and status: the old "a, b ✓" list read as if the first was
          // done (plan-proof-tick-phase, 2026-10-17).
          ? ` (${phases.map((p, i) => `${p.seq ?? i + 1}. ${p.title}: ${p.status || 'TODO'}`).join('; ')})`
          : ''));

        const latestNotes = notes.slice(0, 3);
        if (latestNotes.length > 0) {
          lines.push('Latest notes:');
          for (const n of latestNotes) {
            lines.push(`- [${n.created_at}]${n.author ? ` ${n.author}:` : ''} ${truncate(n.body, 300)}`);
          }
        }

        if (plan && plan.body) {
          lines.push('Plan (excerpt):');
          lines.push(truncate(plan.body, 600));
        }

        if (depends_on.length > 0) {
          lines.push(`Depends on: ${depends_on.map((d) => `${d.id} (${d.status})`).join(', ')}`);
        }
        if (dependents.length > 0) {
          lines.push(`Dependents: ${dependents.map((d) => `${d.id} (${d.status})`).join(', ')}`);
        }

        const recentEvents = events.slice(0, 5);
        if (recentEvents.length > 0) {
          lines.push('Recent events:');
          for (const e of recentEvents) {
            lines.push(`- [${e.created_at}] ${e.verb} by ${e.actor}`);
          }
        }

        return {
          success: true,
          stream_id: stream.id,
          roadmap_id: stream.roadmap_id,
          context_pack: lines.join('\n'),
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ─── Write tools (QUOXPLAN-P7) ──────────────────────────────────────────

  quoxplan_add_note: {
    name: 'quoxplan_add_note',
    description: 'Write the note the way the user would, in plain words; the author is recorded automatically, so put no email, account or agent name in the text. Add a note to a QuoxPlan stream (mutates the LIVE canonical QuoxPlan store, org-gated to the owning organisation). Prefer reading first with quoxplan_stream_brief before writing. quox-strategic is the live Quox roadmap: write deliberately — the write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id to attach the note to' },
        note: { type: 'string', description: 'Note body text' },
      },
      required: ['stream_id', 'note'],
    },
    execute: async ({ stream_id, note }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (!note || !String(note).trim()) return { success: false, error: 'note is required' };
      try {
        await assertWritableStream(stream_id, ctx);
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const created = await quoxplanWrite('POST', `/streams/${encodeURIComponent(stream_id)}/notes`, {
          body: note,
          actor,
        }, ctx);
        return {
          success: true,
          stream_id,
          note_id: created ? created.id : null,
          created_at: created ? created.created_at : null,
          message: `Note added to ${stream_id}${created ? ` (note #${created.id})` : ''}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_set_status: {
    name: 'quoxplan_set_status',
    description: 'Set a QuoxPlan stream\'s status (mutates the LIVE canonical QuoxPlan store, org-gated to the owning organisation). Valid statuses: NOT_STARTED, IN_PROGRESS, BLOCKED, DECISION_NEEDED. COMPLETE is refused — completion is owner-gated and must go through a human via the HITL approval flow. Prefer reading first with quoxplan_stream_brief before writing. quox-strategic is the live Quox roadmap: write deliberately — the write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
        status: { type: 'string', description: 'NOT_STARTED, IN_PROGRESS, BLOCKED, or DECISION_NEEDED (COMPLETE is refused)' },
      },
      required: ['stream_id', 'status'],
    },
    execute: async ({ stream_id, status }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (!status) return { success: false, error: 'status is required' };
      const normalized = String(status).trim().toUpperCase();
      if (normalized === 'COMPLETE') {
        return {
          success: false,
          error: 'Refused: marking a stream COMPLETE is owner-gated. Agents cannot set COMPLETE status directly — use quoxplan_request_complete to file an owner approval instead.',
        };
      }
      try {
        await assertWritableStream(stream_id, ctx);
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const detail = await quoxplanWrite('PATCH', `/streams/${encodeURIComponent(stream_id)}`, {
          status: normalized,
          actor,
        }, ctx);
        return {
          success: true,
          stream_id,
          status: detail && detail.stream ? detail.stream.status : normalized,
          message: `${stream_id} status set to ${normalized}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_tick_phase: {
    name: 'quoxplan_tick_phase',
    description: 'Mark a QuoxPlan stream phase DONE or TODO by its sequence number (mutates the LIVE canonical QuoxPlan store, org-gated to the owning organisation). Resolves the phase id via the stream detail, then updates its status. Prefer reading first with quoxplan_stream_brief before writing. quox-strategic is the live Quox roadmap: write deliberately — the write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
        phase_seq: { type: 'number', description: 'Phase sequence number (1-based, from quoxplan_stream_brief or GET streams/:id)' },
        done: { type: 'boolean', description: 'true to mark DONE, false to mark TODO' },
      },
      required: ['stream_id', 'phase_seq', 'done'],
    },
    execute: async ({ stream_id, phase_seq, done }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (phase_seq === undefined || phase_seq === null || Number.isNaN(Number(phase_seq))) {
        return { success: false, error: 'phase_seq is required (number)' };
      }
      try {
        const detail = await assertWritableStream(stream_id, ctx);
        const phases = Array.isArray(detail.phases) ? detail.phases : [];
        const phase = phases.find((p) => Number(p.seq) === Number(phase_seq));
        if (!phase) {
          return {
            success: false,
            error: `No phase with seq ${phase_seq} found on stream "${stream_id}" (stream has ${phases.length} phase(s)).`,
          };
        }
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const targetStatus = done ? 'DONE' : 'TODO';
        await quoxplanWrite('PATCH', `/phases/${encodeURIComponent(phase.id)}`, {
          status: targetStatus,
          actor,
        }, ctx);
        return {
          success: true,
          stream_id,
          phase_id: phase.id,
          phase_seq: phase.seq,
          phase_title: phase.title,
          status: targetStatus,
          message: `Phase ${phase.seq} ("${phase.title}") on ${stream_id} set to ${targetStatus}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_add_phase: {
    name: 'quoxplan_add_phase',
    description: 'Add a new phase (checklist item) to an existing QuoxPlan stream (mutates the LIVE canonical QuoxPlan store, org-gated to the owning organisation — formerly mislabelled as demo data, NOT the live Quox roadmap unless targeting quox-strategic). Appends at the end by default; pass seq to insert at a specific 1-based position. The write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
        title: { type: 'string', description: 'Phase title/description' },
        seq: { type: 'number', description: 'Optional 1-based position to insert at (omit to append at the end)' },
      },
      required: ['stream_id', 'title'],
    },
    execute: async ({ stream_id, title, seq }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (!title || !String(title).trim()) return { success: false, error: 'title is required' };
      try {
        const before = await assertWritableStream(stream_id, ctx);
        const beforeIds = new Set((before.phases || []).map((p) => p.id));
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const body = { title, actor };
        if (seq !== undefined && seq !== null) body.seq = seq;
        const result = await quoxplanWrite('POST', `/streams/${encodeURIComponent(stream_id)}/phases`, body, ctx);
        const phases = Array.isArray(result && result.phases) ? result.phases : [];
        const added = phases.find((p) => !beforeIds.has(p.id)) || null;
        return {
          success: true,
          stream_id,
          phase: added,
          total_phases: phases.length,
          message: `Phase "${title}" added to ${stream_id}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_create_stream: {
    name: 'quoxplan_create_stream',
    description: 'Create a new stream on a QuoxPlan roadmap (mutates the LIVE canonical QuoxPlan store, org-gated to the owning organisation — formerly mislabelled as demo data, NOT the live Quox roadmap unless targeting quox-strategic). Refuses if the stream id already exists on that roadmap. The write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        roadmap_id: { type: 'string', description: 'Roadmap to create the stream on (e.g. quox-strategic)' },
        id: { type: 'string', description: 'New stream id, must be unique on the roadmap' },
        name: { type: 'string', description: 'Stream name/title' },
        summary: { type: 'string', description: 'Optional stream summary' },
        tier: { type: 'number', description: 'Optional tier 0-5 (default 3)' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags' },
        depends_on: { type: 'array', items: { type: 'string' }, description: 'Optional stream ids this depends on' },
        parent_id: { type: 'string', description: 'Optional parent stream id (for a substream)' },
      },
      required: ['roadmap_id', 'id', 'name'],
    },
    execute: async ({ roadmap_id, id, name, summary, tier, tags, depends_on, parent_id }, ctx) => {
      if (!roadmap_id) return { success: false, error: 'roadmap_id is required' };
      if (!id) return { success: false, error: 'id is required' };
      if (!name || !String(name).trim()) return { success: false, error: 'name is required' };
      try {
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const body = { id, name, actor };
        if (summary !== undefined) body.summary = summary;
        if (tier !== undefined) body.tier = tier;
        if (tags !== undefined) body.tags = tags;
        if (depends_on !== undefined) body.depends_on = depends_on;
        if (parent_id !== undefined) body.parent_id = parent_id;
        const result = await quoxplanWrite('POST', `/roadmaps/${encodeURIComponent(roadmap_id)}/streams`, body, ctx);
        return {
          success: true,
          roadmap_id,
          stream_id: id,
          stream: (result && result.stream) || null,
          message: `Stream "${id}" created on roadmap ${roadmap_id}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ─── QINTEL Phase 1b: the loop in chat ──────────────────────────────────

  quoxplan_read_plan: {
    name: 'quoxplan_read_plan',
    description: 'Read the FULL plan document of one QuoxPlan stream (org-gated: the caller\'s own organisation only), plus its version history (version, who, when). quoxplan_stream_brief shows only the first lines of the plan; use this to read, review or critique the plan itself. This answers "the plan for <project>" questions once quoxplan_search has found the project\'s stream. Pass version to read an earlier version. A stream with no plan yet returns plan: null.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
        version: { type: 'number', description: 'Optional plan version to read (omit for the current plan)' },
      },
      required: ['stream_id'],
    },
    execute: async ({ stream_id, version }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      const wantVersion = version !== undefined && version !== null && String(version).trim() !== '';
      const v = wantVersion ? Number(version) : null;
      if (wantVersion && !(Number.isInteger(v) && v >= 1)) {
        return { success: false, error: `version must be a whole number of 1 or more (got "${version}")` };
      }
      const base = `/api/v1/streams/${encodeURIComponent(stream_id)}`;
      // A version the caller wrote reads "you", not their login email (the model repeats it verbatim).
      const me = ctx && ctx.userEmail ? String(ctx.userEmail).toLowerCase() : null;
      const author = (by) => (by && me && String(by).toLowerCase() === me ? 'you' : by || null);
      const shape = (p) => {
        const body = typeof p.body === 'string' ? p.body : '';
        return {
          version: p.version,
          body: body.length > PLAN_BODY_MAX ? body.slice(0, PLAN_BODY_MAX) : body,
          updated_by: author(p.updated_by),
          updated_at: p.updated_at || null,
          truncated: body.length > PLAN_BODY_MAX,
          length: body.length,
        };
      };
      const listVersions = async () => {
        const data = await quoxplanGet(`${base}/plan/versions`, ctx);
        const rows = Array.isArray(data && data.versions) ? data.versions : [];
        return rows.map((r) => ({ version: r.version, updated_by: author(r.updated_by), updated_at: r.updated_at || null }));
      };
      try {
        let plan;
        if (wantVersion) {
          plan = await quoxplanGet(`${base}/plan/versions/${v}`, ctx);
        } else {
          const detail = await quoxplanGet(base, ctx);
          if (!detail || !detail.stream) return { success: false, error: `Stream "${stream_id}" not found` };
          plan = detail.plan || null;
          if (!plan) {
            return { success: true, stream_id, plan: null, current_version: null, versions: [], message: `${stream_id} has no plan document yet.` };
          }
        }
        const versions = await listVersions();
        const current_version = versions.length ? Math.max(...versions.map((r) => Number(r.version) || 0)) : plan.version;
        const shaped = shape(plan);
        return {
          success: true,
          stream_id,
          plan: shaped,
          current_version,
          versions,
          message: `${stream_id} plan version ${shaped.version}${shaped.version === current_version ? ' (current)' : ` (current is ${current_version})`}${shaped.truncated ? `, first ${PLAN_BODY_MAX} of ${shaped.length} characters` : ''}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_write_plan: {
    name: 'quoxplan_write_plan',
    description: 'Write (replace) the plan document of one QuoxPlan stream with a new version (mutates the LIVE QuoxPlan store, org-gated to the caller\'s own organisation). The previous version is kept in the version history, so nothing is lost. Read the current plan first with quoxplan_read_plan and pass the WHOLE new document as body (not a diff). An identical body writes nothing. The write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id' },
        body: { type: 'string', description: 'The complete new plan document (markdown)' },
      },
      required: ['stream_id', 'body'],
    },
    execute: async ({ stream_id, body }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (typeof body !== 'string' || !body.trim()) return { success: false, error: 'body is required: pass the whole new plan document' };
      try {
        const detail = await assertWritableStream(stream_id, ctx);
        const current = detail.plan || null;
        if (current && current.body === body) {
          return { success: true, stream_id, unchanged: true, version: current.version, previous_version: current.version, message: `${stream_id} plan is already exactly this (version ${current.version}); nothing written.` };
        }
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const result = await quoxplanWrite('PUT', `/streams/${encodeURIComponent(stream_id)}/plan`, { body, actor }, ctx);
        const previous_version = current ? current.version : null;
        const newVersion = result && result.version !== undefined ? result.version : (previous_version || 0) + 1;
        return {
          success: true,
          stream_id,
          version: newVersion,
          previous_version,
          updated_at: (result && result.updated_at) || null,
          message: previous_version
            ? `${stream_id} plan saved as version ${newVersion} (version ${previous_version} kept in history).`
            : `${stream_id} plan saved as version ${newVersion} (its first plan).`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_update_stream: {
    name: 'quoxplan_update_stream',
    description: 'Change a QuoxPlan stream\'s details (mutates the LIVE QuoxPlan store, org-gated to the caller\'s own organisation): depends_on (the FULL list of stream ids it depends on, replacing the old list), tier (0-5), tags (the full list), parent_id (make it a substream; null to detach), summary, name. Pass only the fields to change. Status is NOT changed here: use quoxplan_set_status (COMPLETE goes to the owner via quoxplan_request_complete). The server refuses unknown dependency ids and dependency cycles. Read the stream first with quoxplan_stream_brief so depends_on/tags keep what should stay. The write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id to change' },
        depends_on: { type: 'array', items: { type: 'string' }, description: 'Full list of stream ids this stream depends on (replaces the current list)' },
        tier: { type: 'number', description: 'Tier 0-5' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Full list of tags (replaces the current list)' },
        parent_id: { type: 'string', description: 'Parent stream id to make this a substream ("" or null detaches it)' },
        summary: { type: 'string', description: 'New one-paragraph summary' },
        name: { type: 'string', description: 'New stream name' },
      },
      required: ['stream_id'],
    },
    execute: async (args, ctx) => {
      const { stream_id } = args || {};
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (Object.prototype.hasOwnProperty.call(args, 'status')) {
        return {
          success: false,
          error: 'Refused: quoxplan_update_stream does not change status. Use quoxplan_set_status for NOT_STARTED, IN_PROGRESS, BLOCKED or DECISION_NEEDED; COMPLETE is owner-gated, so file it with quoxplan_request_complete.',
        };
      }
      const patch = {};
      const updated = [];
      for (const f of UPDATABLE_STREAM_FIELDS) {
        if (args[f] === undefined) continue;
        let val = args[f];
        // A comma list given as one string is the same list ("CL-0, CL-2").
        if ((f === 'depends_on' || f === 'tags') && typeof val === 'string') val = val.split(',').map((x) => x.trim()).filter(Boolean);
        if (f === 'parent_id' && typeof val === 'string' && !val.trim()) val = null;
        patch[f] = val;
        updated.push(f);
      }
      const ignored_fields = Object.keys(args).filter((k) => k !== 'stream_id' && !UPDATABLE_STREAM_FIELDS.includes(k));
      if (!updated.length) {
        return { success: false, error: `Nothing to change: give at least one of ${UPDATABLE_STREAM_FIELDS.join(', ')}.${ignored_fields.length ? ` (not changeable here: ${ignored_fields.join(', ')})` : ''}` };
      }
      try {
        await assertWritableStream(stream_id, ctx);
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const detail = await quoxplanWrite('PATCH', `/streams/${encodeURIComponent(stream_id)}`, { ...patch, actor }, ctx);
        const s = (detail && detail.stream) || {};
        const out = {
          success: true,
          stream_id,
          updated,
          stream: { id: s.id || stream_id, name: s.name, tier: s.tier, tags: s.tags, depends_on: s.depends_on, parent_id: s.parent_id, summary: s.summary, status: s.status },
          message: `${stream_id} updated: ${updated.join(', ')}.`,
        };
        if (ignored_fields.length) out.ignored_fields = ignored_fields;
        return out;
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_followup_add: {
    name: 'quoxplan_followup_add',
    description: 'Add a follow-up (QuoxPlan action item) to one QuoxPlan stream (mutates the LIVE QuoxPlan store, org-gated to the caller\'s own organisation). Optional due_at (ISO date). This is a QuoxPlan follow-up on the roadmap, not the user\'s personal Action Tracker board (action_add). The write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id the follow-up belongs to' },
        title: { type: 'string', description: 'What needs following up, in plain words' },
        due_at: { type: 'string', description: 'Optional due date (ISO 8601, e.g. 2026-11-14)' },
      },
      required: ['stream_id', 'title'],
    },
    execute: async ({ stream_id, title, due_at }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (!title || !String(title).trim()) return { success: false, error: 'title is required' };
      try {
        await assertWritableStream(stream_id, ctx);
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const body = { title: String(title).trim() };
        if (due_at !== undefined && due_at !== null && String(due_at).trim() !== '') body.due_at = String(due_at).trim();
        body.actor = actor;
        const item = await quoxplanWrite('POST', `/streams/${encodeURIComponent(stream_id)}/action-items`, body, ctx);
        return {
          success: true,
          stream_id,
          followup: item || null,
          message: `Follow-up added to ${stream_id}${item && item.id !== undefined ? ` (follow-up ${item.id})` : ''}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_followup_done: {
    name: 'quoxplan_followup_done',
    description: 'Close or reopen one QuoxPlan follow-up by its id (from quoxplan_followups): status DONE (default), CANCELLED, or OPEN to reopen. Mutates the LIVE QuoxPlan store, org-gated to the caller\'s own organisation. Not the Action Tracker board. The write routes through the collector\'s own governed proxy and is AEE-witnessed.',
    input_schema: {
      type: 'object',
      properties: {
        followup_id: { type: 'number', description: 'Follow-up id (the id field from quoxplan_followups)' },
        status: { type: 'string', description: 'DONE (default), CANCELLED, or OPEN' },
      },
      required: ['followup_id'],
    },
    execute: async ({ followup_id, status }, ctx) => {
      if (followup_id === undefined || followup_id === null || String(followup_id).trim() === '') return { success: false, error: 'followup_id is required' };
      const target = status === undefined || status === null || String(status).trim() === '' ? 'DONE' : String(status).trim().toUpperCase();
      if (!FOLLOWUP_SET_STATUSES.includes(target)) {
        return { success: false, error: `invalid status "${status}": use one of ${FOLLOWUP_SET_STATUSES.join(', ')}` };
      }
      try {
        const actor = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const item = await quoxplanWrite('PATCH', `/action-items/${encodeURIComponent(String(followup_id).trim())}`, { status: target, actor }, ctx);
        return {
          success: true,
          followup_id: item && item.id !== undefined ? item.id : followup_id,
          status: item && item.status ? item.status : target,
          followup: item || null,
          message: `Follow-up ${followup_id} set to ${target}.`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  quoxplan_request_complete: {
    name: 'quoxplan_request_complete',
    description: 'Request that a QuoxPlan stream be marked COMPLETE (mutates the LIVE canonical QuoxPlan store, org-gated to the owning organisation). Agents cannot set COMPLETE directly (see quoxplan_set_status); this files an owner approval in the HITL inbox instead. Returns immediately with an "awaiting_approval" status and the inbox item id — completion only happens once the owner approves. Works on any roadmap including quox-strategic (the live Quox roadmap).',
    input_schema: {
      type: 'object',
      properties: {
        stream_id: { type: 'string', description: 'QuoxPlan stream id to request completion for' },
        reason: { type: 'string', description: 'Why this stream is considered done — shown to the owner on the approval card' },
      },
      required: ['stream_id', 'reason'],
    },
    execute: async ({ stream_id, reason }, ctx) => {
      if (!stream_id) return { success: false, error: 'stream_id is required' };
      if (!reason || !String(reason).trim()) return { success: false, error: 'reason is required' };
      try {
        const detail = await assertWritableStream(stream_id, ctx);
        const streamName = detail.stream ? detail.stream.name : stream_id;
        const roadmapId = detail.stream ? detail.stream.roadmap_id : undefined;
        const requester = ctx && ctx.agentId ? `agent:${ctx.agentId}` : 'agent';
        const orgId = (ctx && ctx.orgId) || null;

        const bodyMd = [
          '**QuoxPlan Stream Completion Request**',
          '',
          '| Field | Value |',
          '|-------|-------|',
          `| Stream | \`${stream_id}\` — ${streamName} |`,
          `| Roadmap | \`${roadmapId}\` |`,
          `| Requested by | \`${requester}\` |`,
          `| Reason | ${reason} |`,
          '',
          'Approving will mark this stream COMPLETE in QuoxPlan.',
        ].join('\n');

        const approval = await pushQuoxplanApproval({
          orgId,
          title: `QuoxPlan: Mark ${stream_id} COMPLETE`,
          bodyMd,
          actionParams: { stream_id, reason, requester, org_id: orgId },
        });

        if (!approval.ok) {
          return { success: false, error: `Failed to queue approval: ${approval.error}` };
        }

        return {
          success: true,
          stream_id,
          status: 'awaiting_approval',
          inbox_item_id: approval.itemId,
          message: `Completion request for ${stream_id} queued for owner approval (inbox item ${approval.itemId}).`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },
};

function getQuoxplanToolDefinitions() {
  return Object.values(QUOXPLAN_TOOLS).map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));
}

function executeQuoxplanTool(name, input, ctx) {
  const tool = QUOXPLAN_TOOLS[name];
  if (!tool) throw new Error(`Unknown quoxplan tool: ${name}`);
  return tool.execute(input || {}, ctx || {});
}

// Apply the org gate to EVERY quoxplan tool uniformly — reads leak exactly
// like writes (the live roadmap IS the sensitive content).
for (const tool of Object.values(QUOXPLAN_TOOLS)) {
  const inner = tool.execute;
  tool.execute = async (args, ctx) => {
    const denied = await quoxplanOrgGate(ctx);
    if (denied) return denied;
    return inner(args, ctx);
  };
}

module.exports = {
  QUOXPLAN_TOOLS,
  QUOXPLAN_WRITE_TIMEOUT_MS,
  getQuoxplanToolDefinitions,
  executeQuoxplanTool,
  resolveQuoxplanOwnerOrgId,
  quoxplanOrgGate,
  // QINTEL R5: the plan-progress report kind reads through the same org-forwarding GET.
  quoxplanGet,
  _setOrgGateDisabledForTests,
};
