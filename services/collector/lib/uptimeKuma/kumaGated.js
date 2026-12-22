/**
 * Shared approval-gated write runner for the Kuma modules added after P2 (NQ-KUMA P8).
 *
 * Same shape as kumaMonitors.kumaWrite, parameterised so maintenance windows and status-page
 * incidents get the identical boundary without copying it:
 *   validate+build input (BEFORE any approval is filed) -> withApprovalGate(tool, input, effect, ctx)
 *   -> on the approved resume only: resolve the org's vault credential JIT -> admin client -> effect
 *   -> AEE envelope AFTER the effect.
 * Nothing here decides approval; the tools are in AGENT_ALWAYS_PROPOSE_TOOLS so the gate holds
 * unconditionally. The effect input is the fingerprint-bound input the human approved.
 */

'use strict';

const { KumaAdminError } = require('./adminClient');
const { resolveClient, VIGIL_AGENT_ID } = require('./kumaMonitors');

let _storeAuditEnvelope = () => {};
/** Wire in server.js's storeAuditEnvelope (the AEE/WARD choke point). */
function setAuditFn(fn) { if (typeof fn === 'function') _storeAuditEnvelope = fn; }

const failure = (code, message, extra = {}) => ({ success: false, error_code: code, error: message, ...extra });

function errorResult(err) {
  if (err instanceof KumaAdminError) return failure(err.code, err.message);
  if (err && err.code === 'invalid_input') return failure('invalid_input', err.message);
  if (err && err.code === 'not_found') return failure('not_found', err.message);
  return failure('kuma_error', 'Uptime Kuma operation failed'); // never echo unknown error text
}

function emitEnvelope(def, op, ctx, input, result, payloadFn) {
  try {
    _storeAuditEnvelope({
      v: '1',
      ts: new Date().toISOString(),
      type: 'event',
      from: ctx.actorAddress || `agent.${ctx.agentId || VIGIL_AGENT_ID}`,
      to: 'audit.kuma',
      intent: def.intent,
      corr: `${def.corr}_${Date.now()}`,
      reply_to: null,
      payload: {
        org_id: ctx.orgId, op, risk: def.risk,
        ...payloadFn(input, result),
        approval_id: ctx.approvalId || null,
        agent_id: ctx.agentId || null,
        requested_by: ctx.requestedBy || null,
      },
      priority: 'normal',
      org_id: ctx.orgId,
    });
  } catch (err) {
    console.warn('[kuma] evidence emit failed (non-fatal, the change already happened):', err && err.message);
  }
}

/**
 * @param {object} spec { ops: {[op]:{tool,intent,risk,corr}}, buildInput(op,args,ctx,deps)->input|Promise,
 *                        perform(op,input,client,deps,effectCtx)->result, payload(input,result)->object, card?(op,input,ctx,deps)->object|Promise }
 */
async function runGated(spec, op, args, ctx, deps = {}) {
  const def = spec.ops[op];
  if (!def) return failure('invalid_input', `unknown write op ${op}`);
  if (!ctx || !ctx.orgId) return failure('org_required', 'No organisation on this request');
  let gateInput;
  try { gateInput = await spec.buildInput(op, args || {}, ctx, deps); } catch (err) { return errorResult(err); }
  const gateCtx = { ...ctx, agentId: ctx.agentId || VIGIL_AGENT_ID };
  const resumed = !!(args && args._approvalId);
  if (resumed) {
    gateInput._approvalId = args._approvalId;
    if (args._resumeToken) gateInput._resumeToken = args._resumeToken;
  } else {
    // Card context only: trusted, set by this module, never from tool input.
    gateCtx._kuma = { op, risk: def.risk, ...(spec.card ? await spec.card(op, gateInput, gateCtx, deps) : {}) };
  }
  if (!resumed) {
    const dup = require('./kumaDedupe').existingPending(def.tool, gateInput, gateCtx);
    if (dup) return dup;
  }
  const gate = deps.withApprovalGate || require('../approvalGate').withApprovalGate;
  return gate(def.tool, gateInput, async () => {
    const { _approvalId, _resumeToken, ...effectInput } = gateInput;
    const eCtx = { ...gateCtx, approvalId: _approvalId || null };
    const r = await resolveClient(eCtx, deps);
    if (r.error) return r.error;
    let result;
    try { result = await spec.perform(op, effectInput, r.client, deps, eCtx); } catch (err) { return errorResult(err); }
    emitEnvelope(def, op, eCtx, effectInput, result, spec.payload);
    return { success: true, op, [spec.key || 'result']: result };
  }, gateCtx);
}

module.exports = { runGated, setAuditFn, errorResult, failure };
