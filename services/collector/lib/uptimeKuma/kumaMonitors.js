/**
 * Governed Uptime Kuma monitor management (NQ-KUMA P2).
 *
 * One module owns the whole path so the agent tools (lib/kumaTools.js, VIGIL) and
 * the org-scoped HTTP routes (routes/kuma.js) cannot drift apart:
 *
 *   reads : resolve the org's `uptime_kuma` vault credential JIT -> adminClient -> result
 *   writes: withApprovalGate(kuma_monitor_<op>) -> on approval -> resolve credential JIT
 *           -> adminClient -> AEE envelope (quox.kuma.monitor.<op>)
 *
 * withApprovalGate is the SAME house boundary every risky write uses
 * (lib/approvalGate.js). The kuma_monitor_* names are in AGENT_ALWAYS_PROPOSE_TOOLS, so
 * the gate holds unconditionally and the effect only runs from the resume path
 * (lib/toolResume.js re-invokes the registered tool with the approved, fingerprint-bound
 * input). Nothing here decides approval itself.
 *
 * The credential is resolved per call inside the executor, scoped to ctx.orgId, with the
 * instance and env fallbacks OFF so one org can never act with another org's (or the
 * deployment's) Kuma login. It is never returned, logged, or placed in an envelope.
 *
 * Mirrors: lib/discordProTools.js (withApprovalGate tools + envelope-after-effect) for the
 * gate shape, and the grafana tool in lib/agentTools.js (resolveCredentialForAgent JIT) for
 * the vault resolution.
 */

'use strict';

const { createKumaAdminClient, KumaAdminError, validateMonitorInput, validateMonitorId } = require('./adminClient');

const CREDENTIAL_TYPE = 'uptime_kuma';
// The agent the routes act as (VIGIL is `beacon` in src/config/agentRegistry.js). Its tool grant
// is what the approval resume re-checks, so the HTTP path and the agent path share one grant.
const VIGIL_AGENT_ID = 'beacon';

const WRITE_OPS = Object.freeze({
  add: { tool: 'kuma_monitor_add', intent: 'quox.kuma.monitor.add', risk: 'HIGH' },
  edit: { tool: 'kuma_monitor_edit', intent: 'quox.kuma.monitor.edit', risk: 'HIGH' },
  pause: { tool: 'kuma_monitor_pause', intent: 'quox.kuma.monitor.pause', risk: 'MEDIUM' },
  resume: { tool: 'kuma_monitor_resume', intent: 'quox.kuma.monitor.resume', risk: 'MEDIUM' },
  'wire-alerts': { tool: 'kuma_monitor_wire_alerts', intent: 'quox.kuma.monitor.wire-alerts', risk: 'MEDIUM' },
  delete: { tool: 'kuma_monitor_delete', intent: 'quox.kuma.monitor.delete', risk: 'HIGH' },
});
const TOOL_TO_OP = Object.freeze(Object.fromEntries(Object.entries(WRITE_OPS).map(([op, d]) => [d.tool, op])));

let _storeAuditEnvelope = () => {};
/** Wire in server.js's storeAuditEnvelope (the AEE/WARD choke point). */
function setAuditFn(fn) { if (typeof fn === 'function') _storeAuditEnvelope = fn; }

function failure(code, message, extra = {}) {
  return { success: false, error_code: code, error: message, ...extra };
}

function errorResult(err) {
  if (err instanceof KumaAdminError) return failure(err.code, err.message);
  // Never echo an unknown error's text: it could carry connection detail.
  return failure('kuma_error', 'Uptime Kuma operation failed');
}

/**
 * Resolve the org's Kuma credential and build an admin client.
 * @returns {Promise<{client:object}|{error:object}>}
 */
async function resolveClient(ctx, deps = {}) {
  const orgId = ctx && ctx.orgId;
  if (!orgId) return { error: failure('org_required', 'No organisation on this request') };
  const resolve = deps.resolveCredentialForAgent || require('../agentTools').resolveCredentialForAgent;
  const agentId = (ctx && ctx.agentId) || VIGIL_AGENT_ID;
  const resolved = await resolve(orgId, agentId, CREDENTIAL_TYPE, { fallbackToInstance: false, fallbackToEnv: false });
  if (resolved && resolved.leaseBlocked) {
    return { error: failure('lease_required', resolved.leaseReason || 'lease_required') };
  }
  if (!resolved) return { error: failure('vault_unavailable', 'Could not resolve the Uptime Kuma credential from the vault') };
  const c = resolved.credentials || {};
  if (!c.base_url || !c.username || !c.password) {
    return { error: failure('not_configured', 'The Uptime Kuma credential needs base_url, username and password (add them in the vault)') };
  }
  try {
    const make = deps.createClient || createKumaAdminClient;
    // quox#2084: the org id keys the in-memory Kuma login token cache (never shared across orgs).
    return { client: make({ baseUrl: c.base_url, username: c.username, password: c.password, totpSecret: c.totp_secret || undefined }, { ...(deps.clientOpts || {}), sessionKey: orgId }) };
  } catch (err) {
    return { error: errorResult(err) };
  }
}

// ---------------------------------------------------------------------------
// Reads (no approval)
// ---------------------------------------------------------------------------

async function kumaRead(op, args, ctx, deps = {}) {
  try {
    if (op === 'get') validateMonitorId(args && args.id);
    const r = await resolveClient(ctx, deps);
    if (r.error) return r.error;
    if (op === 'list') {
      if (typeof r.client.listMonitorsWithMeta === 'function') {
        const { monitors, kumaVersion } = await r.client.listMonitorsWithMeta();
        return { success: true, count: monitors.length, monitors, kumaVersion: kumaVersion || null };
      }
      const monitors = await r.client.listMonitors();
      return { success: true, count: monitors.length, monitors };
    }
    if (op === 'get') return { success: true, monitor: await r.client.getMonitor(args.id) };
    return failure('invalid_input', `unknown read op ${op}`);
  } catch (err) {
    return errorResult(err);
  }
}

// ---------------------------------------------------------------------------
// Writes (approval-gated)
// ---------------------------------------------------------------------------

/** Validate + shape the gate input for a write op. Throws KumaAdminError(invalid_input). */
function buildGateInput(op, args) {
  const a = args || {};
  if (op === 'add') return { monitor: validateMonitorInput(a.monitor, { mode: 'add' }) };
  if (op === 'edit') {
    const id = validateMonitorId(a.id);
    return { id, changes: validateMonitorInput(a.changes, { mode: 'edit' }) };
  }
  if (op === 'pause' || op === 'resume' || op === 'wire-alerts' || op === 'delete') return { id: validateMonitorId(a.id) };
  throw new KumaAdminError('invalid_input', `unknown write op ${op}`);
}

function emitEnvelope(op, ctx, input, result) {
  try {
    const def = WRITE_OPS[op];
    const monitorId = result && result.id != null ? result.id : (input && input.id != null ? input.id : null);
    const monitorName = (result && result.name) || (input && input.monitor && input.monitor.name) || null;
    _storeAuditEnvelope({
      v: '1',
      ts: new Date().toISOString(),
      type: 'event',
      from: ctx.actorAddress || `agent.${ctx.agentId || VIGIL_AGENT_ID}`,
      to: 'audit.kuma',
      intent: def.intent,
      corr: `KUMA_${op.toUpperCase()}_${monitorId == null ? 'new' : monitorId}_${Date.now()}`,
      reply_to: null,
      payload: {
        org_id: ctx.orgId,
        op,
        risk: def.risk,
        monitor_id: monitorId,
        monitor_name: monitorName,
        monitor_type: (result && result.type) || (input && input.monitor && input.monitor.type) || null,
        // Field NAMES that changed, never values (an edit can carry a URL with a token in it).
        changed_fields: input && input.changes ? Object.keys(input.changes) : undefined,
        approval_id: ctx.approvalId || null,
        agent_id: ctx.agentId || null,
        requested_by: ctx.requestedBy || null,
      },
      priority: 'normal',
      org_id: ctx.orgId,
    });
  } catch (err) {
    console.warn('[kuma] evidence emit failed (non-fatal, the monitor change already happened):', err && err.message);
  }
}

/** LUCID awareness (NQ-KUMA P3). Best-effort and never throws: emit.js swallows and logs its own failures. */
function lucidKuma(phase, op, ctx, input, result) {
  try {
    require('../lucid/emit').kumaEvent(ctx.orgId, {
      phase, op,
      monitorName: (result && result.name) || (input && input.monitor && input.monitor.name) || (ctx._kuma && ctx._kuma.monitorName) || null,
      monitorId: result && result.id != null ? result.id : (input && input.id != null ? input.id : null),
      approvalId: ctx.approvalId || null,
      agentId: ctx.agentId,
    });
  } catch (err) {
    console.warn('[kuma] LUCID emit failed (non-fatal):', err && err.message);
  }
}

async function performWrite(op, input, ctx, deps) {
  const r = await resolveClient(ctx, deps);
  if (r.error) return r.error;
  let result;
  try {
    if (op === 'add') result = await r.client.addMonitor(input.monitor);
    else if (op === 'edit') result = await r.client.editMonitor(input.id, input.changes);
    else if (op === 'pause') result = await r.client.pauseMonitor(input.id);
    else if (op === 'resume') result = await r.client.resumeMonitor(input.id);
    else if (op === 'wire-alerts') result = await r.client.wireDefaultAlerts(input.id);
    else if (op === 'delete') result = await r.client.deleteMonitor(input.id);
    else return failure('invalid_input', `unknown write op ${op}`);
  } catch (err) {
    return errorResult(err);
  }
  emitEnvelope(op, ctx, input, result);
  if (op === 'delete') {
    // The monitor is gone: its open incidents can never recover. Close them (best-effort; the delete already happened).
    try { require('./kumaAlerts').closeIncidentsForDeletedMonitor(ctx.orgId, input.id); } catch (err) {
      console.warn('[kuma] could not close incidents of deleted monitor (reconcile will retry):', err && err.message);
    }
  }
  lucidKuma('executed', op, ctx, input, result);
  return { success: true, op, monitor: result };
}

/**
 * Best-effort monitor name for the approval card (so a human never approves "monitor 7" blind).
 * Read-only; a failure just leaves the name off the card.
 */
async function lookupName(id, ctx, deps) {
  const t = await lookupTarget(id, ctx, deps);
  return t.monitorName;
}

/**
 * Card context for an id-only write: the monitor's name and where it points, or an explicit
 * lookupFailed (a failed lookup is shown loudly and the card is high risk, never a bare id).
 */
async function lookupTarget(id, ctx, deps) {
  let m = null;
  try {
    const r = await resolveClient(ctx, deps);
    if (!r.error) m = await r.client.getMonitor(id);
  } catch { m = null; }
  const name = m && m.name ? String(m.name) : null;
  if (!name) return { monitorId: id, monitorName: null, monitorUrl: null, lookupFailed: true };
  const url = m.url || (m.hostname ? `${m.hostname}${m.port ? `:${m.port}` : ''}` : null);
  return { monitorId: id, monitorName: name, monitorUrl: url ? String(url) : null, lookupFailed: false };
}

/**
 * Run a gated write. Returns withApprovalGate's result: {success:false, pending:true, approvalId, ...}
 * until a human approves, then the executed result on the approved resume.
 *
 * @param {'add'|'edit'|'pause'|'resume'|'wire-alerts'|'delete'} op
 * @param {object} args  tool-shaped args (+ optional _approvalId/_resumeToken on resume)
 * @param {object} ctx   trusted context: { orgId, agentId?, userId?, actorAddress?, requestedBy? }
 * @param {object} [deps] DI for tests
 */
async function kumaWrite(op, args, ctx, deps = {}) {
  const def = WRITE_OPS[op];
  if (!def) return failure('invalid_input', `unknown write op ${op}`);
  if (!ctx || !ctx.orgId) return failure('org_required', 'No organisation on this request');
  let gateInput;
  try {
    gateInput = buildGateInput(op, args);
  } catch (err) {
    return errorResult(err);
  }
  const gateCtx = { ...ctx, agentId: ctx.agentId || VIGIL_AGENT_ID };
  const resumed = !!(args && args._approvalId);
  if (resumed) {
    gateInput._approvalId = args._approvalId;
    if (args._resumeToken) gateInput._resumeToken = args._resumeToken;
  } else {
    // Card context only: trusted, set by this module, never from tool input.
    const t = gateInput.id != null ? await lookupTarget(gateInput.id, gateCtx, deps) : null;
    // A delete of a production-looking name (not proof/test) is flagged on the card.
    const prodLooking = !!(t && !t.lookupFailed && op === 'delete' && require('../approvalTargetLabel').looksProduction(t.monitorName));
    gateCtx._kuma = { op, risk: t && t.lookupFailed ? 'HIGH' : def.risk, ...(t || {}), prodLooking };
  }
  if (!resumed) {
    const dup = require('./kumaDedupe').existingPending(def.tool, gateInput, gateCtx);
    if (dup) return dup;
  }
  const gate = deps.withApprovalGate || require('../approvalGate').withApprovalGate;
  const out = await gate(def.tool, gateInput, async () => {
    const { _approvalId, _resumeToken, ...effectInput } = gateInput;
    return performWrite(op, effectInput, { ...gateCtx, approvalId: _approvalId || null }, deps);
  }, gateCtx);
  if (!resumed && out && out.pending && out.approvalId) {
    lucidKuma('proposed', op, { ...gateCtx, approvalId: out.approvalId }, gateInput, null);
  }
  return out;
}

module.exports = {
  CREDENTIAL_TYPE,
  VIGIL_AGENT_ID,
  WRITE_OPS,
  TOOL_TO_OP,
  setAuditFn,
  resolveClient,
  kumaRead,
  kumaWrite,
  buildGateInput,
};
