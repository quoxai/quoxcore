/**
 * CRP-QXFY-2: AUDITUS Compliance Tools
 *
 * 16 tool handlers for the AUDITUS governance intelligence agent.
 * Each tool wraps existing collector endpoints via internal HTTP fetch.
 * Read-only except for report generation and job scheduling.
 * No direct DB access — uses the collector's own REST API.
 */

const { buildInternalServiceHeaders } = require('./internalServiceHeaders');
const { EXPECTED_LAYERS } = require('./aoclPipeline');
const { sha256 } = require('./voltEmitter');
const { normalizeJobName } = require('./complianceJobName');
const { generateComplianceReportServer } = require('./complianceReportBuilder');

const COLLECTOR_BASE = `http://127.0.0.1:${process.env.COLLECTOR_PORT || 9848}`;
// AUDITUS-HONESTY-1: must match the default chain_id the collector's WARD
// hooks actually witness against (server.js ~:20807 — initWardHooks({
// chainId: WARD_CHAIN_ID })). Used as the fallback when a caller omits
// chain_id so /ward/verify never 400s and always checks the real chain.
const DEFAULT_WARD_CHAIN_ID = process.env.WARD_CHAIN_ID || 'ward:org/quox/env/production';

// AUDITUS-AUTH: these self-fetches call collector routes that are now gated
// behind requireServiceOrUserAuth() (e.g. /compliance/reports, /volt/stats,
// /aee/query — AEE-ORG-1 and the org-scoping work that added org_id to
// compliance_reports/volt_runs). Previously these calls carried NO auth
// header at all, so a service-key-gated route returned 401 and the tool
// silently got empty data back (feedback_silent_success_cross_service).
// Fix: send X-Service-Key like every other internal collector self-call
// (lib/internalServiceHeaders.js — same helper used by imageStore.js,
// entityToolLoader.js, quoxchatMcpTools.js, etc).
//
// A service-key alone authenticates the CALL but carries no org_id (there's
// no req.user on the service-key path — see requireServiceOrUserAuth()), so
// org-scoped routes would still return an honest empty/zero result for a
// bare service-key caller. To get REAL org-scoped data back, the caller's
// org (ctx.orgId, threaded in from tool.execute(input, ctx) in agentTools.js)
// is passed as an explicit `org_id` query param / body field — the same
// override those routes already accept for internal callers
// (req.query.org_id || req.user?.org_id, precedent:
// /api/v1/compliance/monitor/posture). No orgId available -> omitted, and
// the route falls back to its own honest empty/zero result (never a
// fabricated org).
function withOrgParam(path, orgId) {
  if (!orgId) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}org_id=${encodeURIComponent(orgId)}`;
}

async function collectorGet(path, orgId) {
  const res = await fetch(`${COLLECTOR_BASE}${withOrgParam(path, orgId)}`, {
    headers: buildInternalServiceHeaders(),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

async function collectorPost(path, body, orgId) {
  const res = await fetch(`${COLLECTOR_BASE}${path}`, {
    method: 'POST',
    headers: buildInternalServiceHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(orgId ? { ...body, org_id: orgId } : body),
  });
  if (!res.ok) throw new Error(`${res.status} ${await errorReason(res)}`);
  return res.json();
}

// #1013: a refused write says why (the route's own `error`), so the agent can tell the user
// which run ids certify accepts instead of a bare "404 Not Found".
async function errorReason(res) {
  try {
    const body = await res.json();
    if (body && typeof body.error === 'string' && body.error) return body.error;
  } catch { /* not JSON */ }
  return res.statusText;
}

async function collectorDelete(path) {
  const res = await fetch(`${COLLECTOR_BASE}${path}`, {
    method: 'DELETE',
    headers: buildInternalServiceHeaders(),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

// VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5 / FND_01M782FDXB212ANNHXQ38QNZ2V: the acting identity a service-key
// call to /ward/* carries (X-Org-Id / X-User-Id). The ward routes read it with actingUserOf
// (services/ward/api-cjs.cjs) and hold the call to that user's org. `acting` comes from the turn's verified
// ctx, never from model input.
function wardActingHeaders(acting) {
  const h = {};
  if (acting && acting.orgId) h['X-Org-Id'] = String(acting.orgId);
  if (acting && acting.userId) h['X-User-Id'] = String(acting.userId);
  return h;
}

// The chat turn's verified identity for a per-caller WARD read, or null when the turn has no org.
function wardActingFromCtx(ctx) {
  return ctx && ctx.orgId ? { orgId: ctx.orgId, userId: ctx.userId || null } : null;
}

// A per-caller WARD read with no org fails closed: never a fallback to the infra-wide service view.
const WARD_ORG_REQUIRED = { success: false, error: 'org context required: WARD entries are read for the calling organisation only, and this turn carries no organisation.' };

async function wardGet(path, acting = null) {
  // #980: WARD is served by the COLLECTOR (/ward/*, service:'collector', the same route the
  // `quox governance ward verify` CLI uses) and requires the internal service key. The old
  // The old direct WARD address (127.0.0.1:3104) is dead (ECONNREFUSED), so an unauthenticated fetch there failed
  // with "fetch failed" while the CLI returned INTACT. Use the collector base + service headers.
  // FND_01M782FDXB212ANNHXQ38QNZ2V: `acting` (the turn's verified org/user) rides on the call so the route
  // scopes the read to that org. No `acting` = a bare internal call with the infra-wide view.
  const res = await fetch(`${COLLECTOR_BASE}${path}`, { headers: buildInternalServiceHeaders(wardActingHeaders(acting)) });
  if (!res.ok) throw new Error(`WARD ${res.status} ${res.statusText}`);
  return res.json();
}

// quox#1524: chat may verify only chains the caller's org owns. Plugin chains carry their org
// in the id (ward:plugin/<plugin>/org/<orgId>[/...]), the same grammar /api/v1/ward/witness
// enforces in server.js. Another org's plugin chain answers not-found (no existence leak);
// with no caller org it is refused. Core deployment chains (ward:org/...) are the instance
// audit chains that /public/verify/ward already verifies for anyone, so they stay verifiable.
function wardChainScope(chainId, callerOrg) {
  if (chainId == null) return { ok: true };
  if (typeof chainId !== 'string' || !chainId || chainId.length > 200) {
    return { ok: false, error: 'chain_id must be a WARD chain id string' };
  }
  const m = /^ward:plugin\/[^/]+\/org\/([^/]+)/.exec(chainId);
  if (!m) return { ok: true };
  if (!callerOrg) return { ok: false, error: 'org context required to verify an org plugin chain' };
  if (m[1] !== callerOrg) return { ok: false, error: `WARD chain not found: ${chainId}` };
  return { ok: true };
}

// TRUST-LAYER: true only when auth CONFIRMS the user is not an instance admin (no user id is not an admin, the same
// answer wardVerifyAdminCheck gives the route). Auth unreachable -> false (unconfirmed, so the caller is not skipped).
async function wardCallerIsNotInstanceAdmin(userId) {
  if (!userId) return true;
  try {
    return (await require('./operatorOnlyTools.js').isInstanceAdminUser(userId)) !== true;
  } catch {
    return false;
  }
}

// AUDITUS-HONESTY-1: single source of truth for real WARD chain verification.
// The real /ward/verify response shape (services/ward/api-cjs.cjs:238-248)
// is `{ ok: true, result: { status: 'INTACT'|'BROKEN'|'PARTIAL', reason?, ... } }`
// (services/ward/lib/verify.js:16-150) — NOT `{ valid: boolean }`. `chain_id`
// is REQUIRED by the route (400 if omitted, api-cjs.cjs:242) so we default it
// to the collector's real deployment chain (DEFAULT_WARD_CHAIN_ID) rather
// than letting the call 400 into a fabricated pass. If WARD is unreachable
// or returns an error, this reports an honest unknown — never a pass.
// VULCAN FND_01M7391KT61BM0RDQDD6SAAZZ5: `acting` = the chat turn's verified identity ({ orgId, userId }
// from ctx, never from the model). It rides on the service-key call as X-Org-Id / X-User-Id so the ward
// route holds the call to that user's own-org rule; with no acting identity (internal jobs such as
// compliance_posture's deployment-chain check) the call is an unrestricted but bounded internal verify.
// FND_01M782FDXB212ANNHXQ38QNZ2V: `statsActing` (default: `acting`) is the org the /ward/stats read is made
// for, so the response carries that org's own count (`org`) beside the instance-wide totals. It is sent only
// with an org (an acting user with no org would be refused by the route). compliance_posture passes the turn
// org here while still verifying the deployment chain as an internal job (acting = null).
async function verifyWardChain(chainId, acting = null, statsActing = undefined) {
  const resolvedChainId = chainId || DEFAULT_WARD_CHAIN_ID;
  const actingHeaders = wardActingHeaders(acting);
  const statsFor = statsActing === undefined ? acting : statsActing;

  let stats = {};
  let witness = {};
  let org = null;
  try {
    const statsData = await wardGet('/ward/stats', statsFor && statsFor.orgId ? statsFor : null);
    stats = statsData.stats || {};
    witness = statsData.witness || {};
    org = statsData.org || null;
  } catch (err) {
    return { ok: false, chain_id: resolvedChainId, error: `WARD stats unreachable: ${err.message}` };
  }

  let verifyResult = null;
  let verifyError = null;
  try {
    const verifyRes = await fetch(`${COLLECTOR_BASE}/ward/verify`, {
      method: 'POST',
      headers: buildInternalServiceHeaders({ 'Content-Type': 'application/json', ...actingHeaders }),
      body: JSON.stringify({ chain_id: resolvedChainId }),
    });
    const verifyData = await verifyRes.json().catch(() => null);
    // A refusal (403 not yours, 404 not found, 429 rate limited) is an answer, not an outage: say it.
    if ([403, 404, 429].includes(verifyRes.status)) {
      return { ok: false, refused: true, http_status: verifyRes.status, chain_id: resolvedChainId, error: verifyData?.error || `WARD verify refused (HTTP ${verifyRes.status})` };
    }
    if (!verifyRes.ok || !verifyData || verifyData.ok === false) {
      verifyError = verifyData?.error || `WARD verify HTTP ${verifyRes.status}`;
    } else {
      verifyResult = verifyData.result || null;
    }
  } catch (err) {
    verifyError = err.message;
  }

  if (verifyError || !verifyResult) {
    // Honest unknown — NEVER default to intact/verified when the real
    // verify call failed or is unreachable.
    return {
      ok: true,
      chain_id: resolvedChainId,
      stats,
      witness,
      org,
      chainIntact: null,
      status: null,
      reason: null,
      confidence: 'UNKNOWN',
      error: verifyError || 'no result returned from /ward/verify',
    };
  }

  const status = verifyResult.status; // 'INTACT' | 'BROKEN' | 'PARTIAL'
  const chainIntact = status === 'INTACT';
  return {
    ok: true,
    chain_id: resolvedChainId,
    stats,
    witness,
    org,
    // quox#1524: the NAMED chain's own counts, from the same /ward/verify result the CLI prints.
    // `stats` above is instance-wide (every chain) and must never be reported as this chain's.
    verify: verifyResult,
    chainIntact,
    status,
    reason: verifyResult.reason || null,
    confidence: chainIntact ? 'VERIFIED' : status, // BROKEN or PARTIAL, never fabricated
    error: null,
  };
}

// quox#1544: what a WARD verify actually checked, taken only from the verify record's own fields.
// Chat once reported a bounded verify as "only the newest 250 entries" (the tip count); the record
// said the first entry, the newest 25000 entries and 250 signatures. Never derive coverage from tips.
function wardVerifyCoverage(verify, status, reason) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const range = verify && typeof verify.verified_range === 'object' && verify.verified_range ? verify.verified_range : null;
  const from = num(range?.from);
  const to = num(range?.to);
  const entryCount = num(verify?.entry_count);
  const genesis = verify?.genesis_verified === true || range?.genesis === true;
  const coverage = {
    bounded: reason === 'BOUNDED_LARGE_CHAIN',
    partial: status !== 'INTACT',
    genesis_verified: genesis,
    window_from: from,
    window_to: to,
    entries_checked_in_window: from !== null && to !== null ? to - from + 1 : null,
    max_entries: num(verify?.max_entries),
    entry_count: entryCount,
    tips_verified: num(verify?.tips_verified),
    signatures_verified: num(verify?.signatures_verified),
    tips_outside_window: num(verify?.tips_outside_window),
  };
  const sigs = coverage.signatures_verified !== null
    ? `${coverage.signatures_verified} signatures (${coverage.tips_verified ?? 'unknown'} tips verified)`
    : 'signature count not reported';
  const outside = coverage.tips_outside_window ? `; ${coverage.tips_outside_window} tips outside the window were not checked` : '';
  const of = entryCount !== null ? ` of ${entryCount}` : '';
  const tag = `(${status}${reason ? `, ${reason}` : ''})`;
  let statement;
  if (coverage.entries_checked_in_window === null) {
    statement = `${status === 'INTACT' ? 'Check' : 'Partial check'} ${tag}: verified range not reported by WARD${entryCount !== null ? ` (chain has ${entryCount} entries)` : ''}; ${sigs}${outside}.`;
  } else if (status === 'INTACT' && from === 1 && (entryCount === null || to === entryCount)) {
    statement = `Full check: verified all ${coverage.entries_checked_in_window} entries (seq ${from}..${to}) from the first entry (genesis), and ${sigs}${outside}.`;
  } else if (coverage.bounded) {
    statement = `Bounded check, not the full chain ${tag}: verified ${genesis ? 'the first entry (genesis) and ' : ''}the newest ${coverage.entries_checked_in_window} entries (seq ${from}..${to})${of}, and ${sigs}${outside}.`;
  } else {
    statement = `Windowed check, not the full chain ${tag}: verified ${coverage.entries_checked_in_window} entries (seq ${from}..${to})${of}${genesis ? ' including the first entry (genesis)' : ''}, and ${sigs}${outside}.`;
  }
  return { coverage, statement };
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

const COMPLIANCE_TOOLS = {

  // ═══ Overview ═══════════════════════════════════════════════════════════════

  compliance_posture: {
    name: 'compliance_posture',
    description: 'Get the current compliance posture — overall score, protocol health (AEE/AOCL/VOLT/WARD), active risks, and framework coverage. Use this as a starting point for any compliance question.',
    input_schema: {
      type: 'object',
      properties: {},
    },
    execute: async (input, ctx) => {
      try {
        const orgId = ctx?.orgId || null;
        const [aeeStats, voltStats, wardVerify, reports, aoclProbe] = await Promise.all([
          collectorGet('/aee/stats', orgId).catch(() => ({ _unreachable: true })),
          collectorGet('/volt/stats', orgId).catch(() => ({ _unreachable: true })),
          verifyWardChain(null, null, wardActingFromCtx(ctx)).catch((err) => ({ ok: false, error: err.message })),
          collectorGet('/compliance/reports?limit=10', orgId).catch(() => ({ reports: [] })),
          // AUDITUS-HONESTY-2: probe real AOCL activity (recent aocl.* envelopes)
          // instead of asserting 'active' as a literal constant. null on failure
          // -> reported as 'unknown', never a fabricated 'active'.
          collectorGet('/aee/query?intent=aocl.&limit=1', orgId).catch(() => null),
        ]);

        // #926: distinguish a FAILED read from a genuine zero. A stats fetch that threw or 4xx/5xx'd
        // was shown as 'inactive' with 0, so a buyer on an instance holding millions read "AEE/WARD
        // inactive, 0 entries". A failed read is 'unknown' with null counts, never a fabricated zero
        // (the honesty rule AOCL already follows above).
        const aeeOk = !aeeStats._unreachable;
        const voltOk = !voltStats._unreachable;
        const wardOk = !!wardVerify.ok;
        const wardData = wardOk ? (wardVerify.stats || {}) : {};
        const witnessData = wardOk ? (wardVerify.witness || {}) : {};
        // FND_01M782FDXB212ANNHXQ38QNZ2V: WARD entries/tips are the whole instance (every org); the caller
        // org's own count comes from /ward/stats `org`. Both are labelled so neither is passed off as the other.
        const wardOrgEntries = wardOk && wardVerify.org && Number.isFinite(wardVerify.org.entries) ? wardVerify.org.entries : null;
        const aoclStatus = aoclProbe === null
          ? 'unknown'
          : ((aoclProbe.envelopes || []).length > 0 ? 'active' : 'inactive');

        // Compute score from latest reports
        const latestByFormat = {};
        for (const r of (reports.reports || [])) {
          if (!latestByFormat[r.format]) {
            const score = r.summary?.overallScore ?? r.summary?.coveragePercent ?? null;
            if (score !== null) latestByFormat[r.format] = score;
          }
        }
        const scores = Object.values(latestByFormat);
        const overallScore = scores.length > 0
          ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
          : null;

        return {
          success: true,
          overallScore,
          frameworkScores: latestByFormat,
          protocols: {
            AEE: { status: !aeeOk ? 'unknown' : ((aeeStats.total_envelopes || 0) > 0 ? 'active' : 'inactive'), envelopes: aeeOk ? (aeeStats.total_envelopes || 0) : null },
            AOCL: { status: aoclStatus, layersActive: EXPECTED_LAYERS.length },
            VOLT: { status: !voltOk ? 'unknown' : ((voltStats.runs || 0) > 0 ? 'active' : 'inactive'), runs: voltOk ? (voltStats.runs || 0) : null, events: voltOk ? (voltStats.events || 0) : null },
            WARD: {
              status: !wardOk ? 'unknown' : (witnessData.enabled ? 'active' : 'inactive'),
              entries: wardOk ? (wardData.entries || 0) : null,
              tips: wardOk ? (wardData.tips || 0) : null,
              entries_scope: 'instance',
              org_entries: wardOrgEntries,
              note: 'entries and tips count every organisation on this deployment; org_entries is this organisation\'s own witnessed entries (plus untagged legacy rows).',
            },
          },
          // Real verify result — null (honest unknown) when WARD was unreachable,
          // never a hardcoded true.
          wardChainIntact: wardVerify.ok ? wardVerify.chainIntact : null,
          evidenceCount: wardOk ? (wardData.entries || 0) : null,
          evidenceCountScope: 'instance',
          wardOrgEntries,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ═══ Compliance Reports ════════════════════════════════════════════════════

  compliance_generate_report: {
    name: 'compliance_generate_report',
    description: 'Generate a compliance readiness report for one framework from this organisation\'s own audit evidence (AEE envelopes) over the last period_days. Stores it and returns its report id, period, overall score and status, per-control status, and sampled evidence envelope ids (each checkable with ward_verify). A readiness assessment, not an audit opinion.',
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['soc2', 'hipaa', 'gdpr', 'iso27001', 'euAiAct', 'iso42001', 'nistAiRmf', 'json'], description: 'Compliance framework to report on' },
        period_days: { type: 'number', description: 'Report period in days (default 30)' },
        include_evidence: { type: 'boolean', description: 'Include sample evidence traces (default true)' },
        sample_size: { type: 'number', description: 'Number of sample traces (default 50)' },
      },
      required: ['format'],
    },
    execute: async (input, ctx) => {
      try {
        // QUOXON 2026-11-06: build the real report server-side from the caller org's own envelopes.
        // POSTing {format, period_days} alone stored an empty row (summary/period null, no sections).
        return await generateComplianceReportServer(input || {}, ctx?.orgId || null, { collectorGet, collectorPost });
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  compliance_get_reports: {
    name: 'compliance_get_reports',
    description: 'Get compliance report history. Returns list of previously generated reports with their scores and metadata.',
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', description: 'Filter by framework (soc2, hipaa, gdpr, iso27001, euAiAct, iso42001, nistAiRmf)' },
        limit: { type: 'number', description: 'Max results (default 10)' },
      },
    },
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        if (input.format) params.set('format', input.format);
        params.set('limit', String(input.limit || 10));
        const data = await collectorGet(`/compliance/reports?${params}`, ctx?.orgId || null);
        return { success: true, reports: data.reports || [], total: (data.reports || []).length };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  compliance_schedule_job: {
    name: 'compliance_schedule_job',
    description: 'Schedule a recurring compliance report, optionally with a name. Runs server-side even when no browser is open.',
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['soc2', 'hipaa', 'gdpr', 'iso27001', 'euAiAct', 'iso42001', 'nistAiRmf'], description: 'Framework to report on' },
        interval: { type: 'string', enum: ['daily', 'weekly', 'monthly'], description: 'How often to generate' },
        day_of_week: { type: 'number', description: 'Day of week for weekly (0=Sun, 1=Mon, ..., 6=Sat)' },
        day_of_month: { type: 'number', description: 'Day of month for monthly (1-28)' },
        name: { type: 'string', description: 'Optional human name for the job (plain text, max 80 chars), e.g. "wp-seed-job". Lets the job be listed and cancelled by name.' },
      },
      required: ['format', 'interval'],
    },
    execute: async (input, ctx) => {
      try {
        const jobName = normalizeJobName(input.name);
        // #933: the route wants `schedule.interval` (a nested schedule object) and scopes the job to
        // the caller org; the flat `schedule_interval` + no org made every call a 400, and a stored
        // job would carry org_id=null. POST /compliance/jobs reads req.query.org_id for service callers (not the body), so the org rides the query too.
        const data = await collectorPost(withOrgParam('/compliance/jobs', ctx?.orgId || null), {
          format: input.format,
          schedule: { interval: input.interval, dayOfWeek: input.day_of_week, dayOfMonth: input.day_of_month },
          ...(jobName ? { name: jobName } : {}),
        }, ctx?.orgId || null);
        return { success: true, job: data.job || data, message: `Scheduled ${input.interval} ${input.format} report${jobName ? ` named ${jobName}` : ''}` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  compliance_list_jobs: {
    name: 'compliance_list_jobs',
    description: 'List all scheduled compliance report jobs (each with its optional name).',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'paused', 'error'], description: 'Filter by job status' },
      },
    },
    execute: async (input, ctx) => {
      try {
        // #933: no org -> resolveComplianceOrgId null -> the route returns [] (a false "no jobs").
        const data = await collectorGet('/compliance/jobs', ctx?.orgId || null);
        let jobs = data.jobs || [];
        if (input.status) jobs = jobs.filter(j => j.status === input.status);
        return { success: true, jobs, total: jobs.length };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  compliance_cancel_job: {
    name: 'compliance_cancel_job',
    description: 'Cancel a scheduled compliance report job by job_id, or by name when exactly one job has that name.',
    input_schema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID of the job to cancel' },
        name: { type: 'string', description: 'Name of the job to cancel (used when job_id is not given; refused if 2+ jobs share it)' },
      },
    },
    execute: async (input, ctx) => {
      try {
        if (!input.job_id) {
          const wanted = normalizeJobName(input.name);
          if (!wanted) return { success: false, error: 'Provide job_id or name of the job to cancel' };
          const data = await collectorGet('/compliance/jobs', ctx?.orgId || null);
          const matches = (data.jobs || []).filter((j) => j.name === wanted);
          if (matches.length === 0) return { success: false, error: `No job named "${wanted}"` };
          if (matches.length > 1) {
            return { success: false, error: `${matches.length} jobs are named "${wanted}" (${matches.map((j) => j.id).join(', ')}); cancel by job_id instead` };
          }
          input = { ...input, job_id: matches[0].id };
        }
        // #933: no org -> orgOwns(job, null) false -> always 404. resolveComplianceOrgId reads the
        // query org_id for a service caller, so carry it on the path.
        await collectorDelete(withOrgParam(`/compliance/jobs/${encodeURIComponent(input.job_id)}`, ctx?.orgId || null));
        return { success: true, message: `Job ${input.job_id} cancelled` };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ═══ VOLT Evidence ═════════════════════════════════════════════════════════

  volt_list_runs: {
    name: 'volt_list_runs',
    description: 'List VOLT evidence runs. Each run is a cryptographically linked chain of execution events.',
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['active', 'completed', 'failed'], description: 'Filter by run status' },
        limit: { type: 'number', description: 'Max results (default 10)' },
      },
    },
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        if (input.status) params.set('status', input.status);
        params.set('limit', String(input.limit || 10));
        const data = await collectorGet(`/volt/runs?${params}`, ctx?.orgId || null);
        return { success: true, runs: data.runs || [], total: data.total || (data.runs || []).length };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  volt_verify_run: {
    name: 'volt_verify_run',
    description: 'Verify the hash chain integrity of a VOLT run. Checks that every event links correctly to the previous one via prev_hash.',
    input_schema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'VOLT run ID to verify. Use "latest" for the most recent completed run.' },
      },
      required: ['run_id'],
    },
    execute: async (input, ctx) => {
      try {
        let runId = input.run_id;
        if (runId === 'latest') {
          const runs = await collectorGet('/volt/runs?status=completed&limit=1', ctx?.orgId || null);
          if (!runs.runs?.length) return { success: true, intact: false, message: 'No completed VOLT runs found' };
          runId = runs.runs[0].run_id;
        }

        const eventsData = await collectorGet(`/volt/runs/${runId}/events`, ctx?.orgId || null);
        const events = eventsData.events || [];
        if (events.length === 0) return { success: true, run_id: runId, intact: true, events: 0, message: 'Run has no events' };

        // AUDITUS-HONESTY-3: `GET /volt/runs/:runId/events` returns raw
        // volt_events rows `{ event_id, run_id, event_type, ts, seq, data, stored_at }`
        // (migrations/volt/000-baseline.sql:41-49) where `data` is the FULL
        // event object the writer hashed, hash/prev_hash included
        // (voltEmitter.js emit(), ~:167-187). There is NO top-level
        // events[i].hash / events[i].prev_hash — those only exist at
        // events[i].data.hash / events[i].data.prev_hash. The previous
        // linkage check read the wrong (always-undefined) path, so it never
        // actually detected a broken chain. Fixed here, plus recompute each
        // event's content hash with the SAME canonicalJSON/sha256 helpers
        // the writer used (voltEmitter.js) so a tampered event body with a
        // still-consistent prev_hash chain no longer passes as VERIFIED.
        let gaps = 0;
        let contentMismatches = 0;
        let prevChainHash = null;
        for (let i = 0; i < events.length; i++) {
          const data = events[i].data || {};
          const { hash: storedHash, ...unhashedEvent } = data;
          const recomputedHash = storedHash ? sha256(unhashedEvent) : null;
          if (!storedHash || recomputedHash !== storedHash) {
            contentMismatches++;
          }
          if (i > 0 && data.prev_hash !== prevChainHash) {
            gaps++;
          }
          prevChainHash = storedHash;
        }

        const intact = gaps === 0 && contentMismatches === 0;
        return {
          success: true,
          run_id: runId,
          intact,
          events: events.length,
          gaps,
          contentMismatches,
          confidence: intact ? 'VERIFIED' : 'TAMPERED',
          message: intact
            ? `Chain intact — ${events.length} events, 0 gaps, 0 content mismatches (content hashes + linkage verified)`
            : `Chain BROKEN — ${gaps} linkage gap(s), ${contentMismatches} content hash mismatch(es) in ${events.length} events`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  volt_certify_run: {
    name: 'volt_certify_run',
    description: 'Run a VOLT certification assessment against a run. Evaluates which tier (Bronze/Silver/Gold/Platinum) the evidence meets.',
    input_schema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'VOLT run ID to certify' },
      },
      required: ['run_id'],
    },
    execute: async (input, ctx) => {
      try {
        // #1013: the VOLT routes scope a service caller by req.query.org_id; with no org every
        // certify was a 404 "No events found" whatever the run.
        const data = await collectorPost(withOrgParam('/volt/certify', ctx?.orgId || null), { run_id: input.run_id });
        return { success: true, cert_id: data.cert_id, tier: data.tier, result: data.result };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  volt_create_bundle: {
    name: 'volt_create_bundle',
    description: 'Create a portable evidence bundle from a VOLT run. The bundle contains the manifest, events, and can be independently verified.',
    input_schema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'VOLT run ID to bundle' },
        redact: { type: 'boolean', description: 'Redact sensitive content from the bundle (default false)' },
      },
      required: ['run_id'],
    },
    execute: async (input, ctx) => {
      try {
        const data = await collectorPost(withOrgParam('/volt/bundles/create', ctx?.orgId || null), {
          run_id: input.run_id,
          redact: input.redact || false,
        });
        return {
          success: true,
          bundle_id: data.bundle_id,
          event_count: data.event_count,
          download_url: `/volt/bundles/${data.bundle_id}/download`,
          message: `Bundle created with ${data.event_count} events`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ═══ WARD Witness Chain ════════════════════════════════════════════════════

  ward_verify_chain: {
    name: 'ward_verify_chain',
    description: 'Verify WARD witness chain integrity. Checks the append-only receipt digest chain for gaps or tampering. Large chains are verified BOUNDED (status PARTIAL, reason BOUNDED_LARGE_CHAIN): the first entry plus a head window, not every entry. When you report what was checked, quote coverage_statement verbatim, or use the coverage fields (genesis_verified, window_from..window_to, entries_checked_in_window, entry_count, signatures_verified, tips_outside_window). tips_verified and signatures_verified count signed tips, not entries: never describe the window size as the tip count.',
    input_schema: {
      type: 'object',
      properties: {
        chain_id: { type: 'string', description: "The WARD chain id to verify, e.g. ward:plugin/spatial/org/<your org>. Reports the chain's own entry and tip counts (same result as quox governance ward verify --chain). Omit it and an instance admin gets the deployment chain verified; for anyone else nothing is verified (the deployment chain needs an instance admin), so name a chain you can see, such as your org's plugin chains, or use ward_status for instance WARD health." },
      },
    },
    execute: async (input = {}, ctx) => {
      try {
        // quox#1524: verify exactly the named chain (chain_id, or `chain` as the CLI flag names it).
        const requested = input.chain_id || input.chain || null;
        const scope = wardChainScope(requested, ctx?.orgId || null);
        if (!scope.ok) return { success: false, chain_id: requested, error: scope.error };

        const acting = ctx && (ctx.orgId || ctx.userId) ? { orgId: ctx.orgId || null, userId: ctx.userId || null } : null;
        // TRUST-LAYER (receipts/gf-ward-status 2026-12-20): with no chain named the default is the deployment chain, which the
        // ward route verifies only for an instance admin. When auth confirms the acting caller is NOT one, skip the verify:
        // nothing was verified and nothing failed, and the result never claims integrity. Auth unreachable -> today's path
        // (the route decides). Admin omit and every named chain are unchanged.
        if (!requested && acting && (await wardCallerIsNotInstanceAdmin(acting.userId))) {
          const sibling = require('./scopeRefusalFallback.js').fallbackFor('ward_verify_chain', input || {});
          return {
            success: true,
            verified: false,
            skipped: 'deployment_chain_admin_only',
            chain_id: null,
            message: 'Verifying the deployment chain needs an instance admin, so nothing was verified. '
              + (sibling ? `${sibling} reports instance WARD health. ` : '')
              + "To verify a chain you can see, name it (your org's plugin chains, ward:plugin/<plugin>/org/<your org>).",
          };
        }

        const result = await verifyWardChain(requested, acting);
        // QUOXON receipts/refuse-fabricate-chain (ev_mwd5dfp7_3c186a): an admin-only refusal ended the WARD check, the
        // model never fell back. Say what the caller CAN run in the same turn. Wording only; the gate is the route's.
        if (!result.ok && result.refused && result.http_status === 403 && /instance admin/i.test(String(result.error || ''))) {
          // One table of governed siblings (lib/scopeRefusalFallback.js); the turn names it only when it is offered.
          return require('./scopeRefusalFallback.js').scopeRefusal('ward_verify_chain', input || {}, { success: false, chain_id: result.chain_id, error: result.error });
        }
        if (!result.ok) return { success: false, error: result.error };

        const { chain_id, witness, chainIntact, status, reason, confidence, error, verify } = result;

        if (chainIntact === null) {
          // WARD verify was unreachable/errored: report an honest unknown, never a
          // fabricated pass, and never the instance-wide stats as this chain's counts.
          return {
            success: true,
            chain_id,
            chainIntact: null,
            witnessEnabled: witness.enabled || false,
            confidence: 'UNKNOWN',
            message: `WARD verify unavailable for ${chain_id} (${error}): cannot confirm chain integrity.`,
          };
        }

        const entryCount = Number.isFinite(verify?.entry_count) ? verify.entry_count : null;
        const tipsVerified = Number.isFinite(verify?.tips_verified) ? verify.tips_verified : null;
        const sigsVerified = Number.isFinite(verify?.signatures_verified) ? verify.signatures_verified : null;
        const counts = [
          entryCount !== null ? `${entryCount} entries` : null,
          tipsVerified !== null ? `${tipsVerified} tips verified` : null,
          sigsVerified !== null ? `${sigsVerified} signatures verified` : null,
        ].filter(Boolean).join(', ');

        const { coverage, statement } = wardVerifyCoverage(verify, status, reason);

        return {
          success: true,
          chain_id,
          status,
          reason: reason || null,
          coverage,
          coverage_statement: statement,
          entry_count: entryCount,
          head_seq: verify?.head_seq ?? null,
          tips_verified: tipsVerified,
          signatures_verified: sigsVerified,
          totalEntries: entryCount,
          chainIntact,
          witnessEnabled: witness.enabled || false,
          confidence,
          message: `WARD chain ${chain_id} ${status}${reason ? ` (${reason})` : ''}${counts ? `: ${counts}.` : '.'} ${statement}`,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  ward_query_entries: {
    name: 'ward_query_entries',
    description: 'LIST the entries on the WARD witness chain (most recent first, with filters), each with its source kind and receipt digest. Use this for "show me the recent WARD entries / what was witnessed". ward_verify checks ONE envelope id; ward_status gives totals only; query_envelopes searches the AEE audit trail, not the WARD chain.',
    input_schema: {
      type: 'object',
      properties: {
        source_kind: { type: 'string', enum: ['AEE', 'AOCL', 'VOLT'], description: 'Filter by source protocol' },
        since: { type: 'string', description: 'ISO date — entries after this time' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
    },
    execute: async (input, ctx) => {
      // FND_01M782FDXB212ANNHXQ38QNZ2V: only the calling org's entries (plus untagged legacy rows), from the
      // turn's verified ctx. No org: refuse, never the infra-wide service view.
      const acting = wardActingFromCtx(ctx);
      if (!acting) return { ...WARD_ORG_REQUIRED };
      try {
        input = input || {};
        const params = new URLSearchParams();
        if (input.source_kind) params.set('source_kind', input.source_kind);
        if (input.since) params.set('since', input.since);
        params.set('limit', String(input.limit || 20));
        const data = await wardGet(`/ward/entries?${params}`, acting);
        return { success: true, scope: 'org', org_id: acting.orgId, entries: data.entries || [], total: data.total || (data.entries || []).length };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  ward_source_breakdown: {
    name: 'ward_source_breakdown',
    description: 'Get the WARD source breakdown — how many witness entries come from AEE, AOCL, and VOLT.',
    input_schema: {
      type: 'object',
      properties: {},
    },
    execute: async (_input, ctx) => {
      // FND_01M782FDXB212ANNHXQ38QNZ2V: the calling org's counts only (plus untagged legacy rows).
      const acting = wardActingFromCtx(ctx);
      if (!acting) return { ...WARD_ORG_REQUIRED };
      try {
        const data = await wardGet('/ward/source-breakdown', acting);
        const breakdown = {};
        for (const item of (data.breakdown || [])) {
          breakdown[item.source_kind] = item.count;
        }
        return {
          success: true,
          scope: 'org',
          org_id: acting.orgId,
          breakdown,
          total: Object.values(breakdown).reduce((a, b) => a + b, 0),
          note: 'Counts cover this organisation\'s witnessed entries plus untagged legacy entries, not the whole instance.',
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ═══ AEE Audit Trail ══════════════════════════════════════════════════════

  aee_query_envelopes: {
    name: 'aee_query_envelopes',
    description: 'Query AEE envelopes — the audit trail of all agent and human interactions. Supports filtering by intent, sender, time range.',
    input_schema: {
      type: 'object',
      properties: {
        intent: { type: 'string', description: 'Filter by intent prefix (e.g. "aocl.", "quox.chat.", "quox.tool.")' },
        from: { type: 'string', description: 'Filter by sender (e.g. "human.user", "agent.sentinel")' },
        to: { type: 'string', description: 'Filter by recipient' },
        since: { type: 'string', description: 'ISO date — envelopes after this time' },
        before: { type: 'string', description: 'ISO date — envelopes before this time' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
    },
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        if (input.intent) params.set('intent', input.intent);
        if (input.from) params.set('from', input.from);
        if (input.to) params.set('to', input.to);
        if (input.since) params.set('after', input.since);
        if (input.before) params.set('before', input.before);
        params.set('limit', String(input.limit || 20));
        // quox#1546: an agent asking for the most recent envelopes must not get the status-probe cache.
        params.set('fresh', '1');
        const data = await collectorGet(`/aee/query?${params}`, ctx?.orgId || null);
        return { success: true, envelopes: data.envelopes || [], total: (data.envelopes || []).length };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  aee_get_stats: {
    name: 'aee_get_stats',
    description: 'Get AEE aggregate statistics — total envelopes, conversations, date range.',
    input_schema: {
      type: 'object',
      properties: {},
    },
    execute: async (input, ctx) => {
      try {
        const data = await collectorGet('/aee/stats', ctx?.orgId || null);
        return {
          success: true,
          total_envelopes: data.total_envelopes || 0,
          total_conversations: data.total_conversations || 0,
          oldest: data.oldest_ts,
          newest: data.newest_ts,
        };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },

  // ═══ AOCL Policy Decisions ════════════════════════════════════════════════

  aocl_get_decisions: {
    name: 'aocl_get_decisions',
    description: 'Query AOCL policy enforcement decisions. Shows which layers fired, what was enforced or allowed.',
    input_schema: {
      type: 'object',
      properties: {
        layer: { type: 'string', description: 'Filter by AOCL layer (e.g. "L3", "L8")' },
        since: { type: 'string', description: 'ISO date — decisions after this time' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
    },
    execute: async (input, ctx) => {
      try {
        const params = new URLSearchParams();
        // quox#1047: real layer intents are aocl.layer.L<n>.<outcome> (uppercase L, prefix-matched
        // case-sensitively), so 'aocl.layer.l3' never matched; the trailing dot keeps L1 off L10.
        const layerNum = input.layer ? String(input.layer).trim().replace(/^l/i, '') : '';
        params.set('intent', layerNum ? `aocl.layer.L${layerNum}.` : 'aocl.');
        if (input.since) params.set('after', input.since);
        params.set('limit', String(input.limit || 20));
        const data = await collectorGet(`/aee/query?${params}`, ctx?.orgId || null);
        const decisions = (data.envelopes || []).map(e => ({
          id: e.id,
          layer: (/^aocl\.layer\.(L\d+)\./.exec(e.intent || '') || [])[1] || e.intent,
          timestamp: e.ts,
          from: e.from,
          outcome: e.payload?.outcome || e.payload?.action || (/^aocl\.layer\.L\d+\.(\w+)$/.exec(e.intent || '') || [])[1] || 'unknown',
        }));
        return { success: true, decisions, total: decisions.length };
      } catch (err) {
        return { success: false, error: err.message };
      }
    },
  },
};

// wardChainScope is also the boundary for the /ward/* service routes (server.js mountWardRoutes, FND_01M6Y17HDE3NHCY65MGPDR1V1S).
module.exports = { COMPLIANCE_TOOLS, wardChainScope };
