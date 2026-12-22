'use strict';
/**
 * QLLAMA P6: llama_warm / llama_unload / llama_pin (and unpin) / llama_pull / llama_rm, the approval-gated model
 * lifecycle writes on one of the org's Ollama hosts (lib/qllama/lifecycle.js), and llama_fit, the read that says
 * whether a model fits and is allowed before anyone asks.
 *
 * The approval boundary is the one llama_token_create uses (lib/qllamaTokenTools.js, itself the
 * lucid_insight_feedback_request shape): the tool goes through the shared withApprovalGate; all five are in
 * AGENT_ALWAYS_PROPOSE_TOOLS (approvalGate.js) and NOT in DIRECT_REQUEST_OK_TOOLS, so every call files a card, even
 * on a person's own direct ask. Only the human resume (toolResume.js sets ctx._claimedApproval for THIS approval and
 * tool, server side) acts. Nothing here decides approval.
 *
 * Before the card: lifecycle.plan() (GETs only) resolves the host org-verified and egress-checked and applies the
 * org policy (digest allowlist, cloud-model guard) and the fit check; a refused model never reaches the card. The
 * card context (host label, fit result) rides in gateCtx._qllama, set here, never from tool input.
 * After approval: lifecycle.execute() re-plans (the host may have changed) and sends ONE write; when a write was
 * sent, one AEE envelope quox.qllama.<action> goes to the injected storeAuditEnvelope (the kumaGated.js pattern).
 *
 * The CLI drives these through POST /api/v1/tools/execute as agent qllama (cli/lib/commands/llama.js).
 *
 * QLLAMA P8: llama_bench is the same gated write with action 'bench' (lib/qllama/lifecycle.js runs the fixed workload of
 * lib/qllama/bench.js after the same fit and policy check). After it ran, the bench is stored org-scoped in
 * llama_benches (lib/qllama/benchStore.js, injected as deps.benches) and witnessed as quox.qllama.bench.
 */

const { fitWords } = require('./qllama/lifecycle.js');
const { hideAddresses } = require('./qllamaReadTools.js');

const HOST_ID_MAX = 128;
const MODEL_MAX = 200;

let _deps = null;
/** server.js wires { lifecycle, audit, benches }; null = fail closed. */
function setQllamaLifecycleDeps(d) { _deps = d && d.lifecycle ? d : null; }
// QLLAMA P8: the llama_benches store (lib/qllama/benchStore.js); deps.benches, when given, wins.
let _benchStore = null;
function setQllamaBenchStore(s) { _benchStore = s && typeof s.insert === 'function' ? s : null; }

let _gateOverride = null;
function _setGateForTest(fn) { _gateOverride = typeof fn === 'function' ? fn : null; }
function gate() { return _gateOverride || require('./approvalGate.js').withApprovalGate; }

function mdEscape(v) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|>~<]/g, (c) => `\\${c}`).slice(0, 200);
}
/** For inside a `code span`: markdown escapes do not apply there, so only backticks and newlines are removed. */
function codeSafe(v) { return String(v == null ? '' : v).replace(/[`\r\n\t]+/g, '').slice(0, 200); }

function control(input, out) {
  if (input && input._approvalId) out._approvalId = input._approvalId;
  if (input && input._resumeToken) out._resumeToken = input._resumeToken;
  return out;
}

const trimmed = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Only the fields the action takes; anything else in the input (an org, extra keys) is dropped before the gate. */
function canonical(tool, input) {
  const out = { host_id: trimmed(input && input.host_id, HOST_ID_MAX), model: trimmed(input && input.model, MODEL_MAX) };
  if (tool === 'llama_warm' && input && input.keep_alive !== undefined && input.keep_alive !== null && String(input.keep_alive).trim()) out.keep_alive = String(input.keep_alive).trim().slice(0, 16);
  if (tool === 'llama_pin' && input && input.unpin === true) out.unpin = true;
  // QLLAMA P8: the card always names the workload, so the default is written in before the gate.
  if (tool === 'llama_bench') out.workload = trimmed(input && input.workload, 16).toLowerCase() || 'generate';
  return control(input, out);
}

function actionOf(tool, input) {
  if (tool === 'llama_pin') return input && input.unpin === true ? 'unpin' : 'pin';
  return { llama_warm: 'warm', llama_unload: 'unload', llama_pull: 'pull', llama_rm: 'rm', llama_bench: 'bench' }[tool] || null;
}

const WHAT = {
  warm: (m, h, i) => [`load ${m} on ${h}`, `loads \`${codeSafe(m)}\` into memory on the local model host ${h}${i.keep_alive ? ` and keeps it loaded for ${mdEscape(i.keep_alive)} after its last use` : ' (it unloads after the host\'s default keep-alive)'}.`],
  pin: (m, h) => [`pin ${m} in memory on ${h}`, `loads \`${codeSafe(m)}\` on the local model host ${h} and keeps it loaded until someone unpins or unloads it (keep_alive -1). It holds that memory the whole time.`],
  unpin: (m, h) => [`unpin ${m} on ${h}`, `puts \`${codeSafe(m)}\` on the local model host ${h} back on the host's default keep-alive, so it unloads after it sits idle.`],
  unload: (m, h) => [`unload ${m} from memory on ${h}`, `unloads \`${codeSafe(m)}\` from memory on the local model host ${h} now (keep_alive 0). Anything using it stops; it stays installed.`],
  pull: (m, h) => [`download ${m} to ${h}`, `downloads \`${codeSafe(m)}\` from the Ollama registry onto the local model host ${h} (it uses disk space; it is not loaded). If the org has a model allowlist and the downloaded digest is not the allowlisted one, it is removed again.`],
  bench: (m, h, i) => [`benchmark ${m} on ${h}`, `loads \`${codeSafe(m)}\` on the local model host ${h} if it is not loaded and runs the fixed ${mdEscape(i.workload || 'generate')} benchmark: ${i.workload === 'embed' ? '3 runs embedding the same 32 short sentences' : '3 runs of the same short code-writing prompt (temperature 0, seed 42, up to 256 tokens)'}. It keeps the host busy for the length of the runs; each run and the result are kept as evidence.`],
  rm: (m, h) => [`delete ${m} from ${h}`, `deletes \`${codeSafe(m)}\` from the disk of the local model host ${h}. It has to be downloaded again to be used. This cannot be undone.`],
};

/** The card (approvalGate.buildAgentGateProposal). Throws approval_undescribed when it cannot say what happens. */
function describeLifecycleProposal(toolName, input, ctx = {}) {
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  const refuse = (why) => { throw new Error(`approval_undescribed: ${why} (refused before anything was filed)`); };
  const action = actionOf(toolName, input);
  if (!action) refuse(`${toolName} is not a qllama lifecycle tool`);
  const host = typeof input?.host_id === 'string' ? input.host_id.trim() : '';
  if (!host) refuse('no local inference host named');
  const model = typeof input?.model === 'string' ? input.model.trim() : '';
  if (!model) refuse('no model named');
  const q = (ctx && ctx._qllama) || {};
  const label = q.host_label ? `${mdEscape(q.host_label)} (\`${codeSafe(host)}\`)` : `\`${codeSafe(host)}\``;
  const body = WHAT[action](model, label, input || {})[1];
  const title = WHAT[action](`\`${codeSafe(model)}\``, label, input || {})[0];
  const titleHost = q.host_label || host;
  const fitLine = (action === 'warm' || action === 'pin' || action === 'pull' || action === 'bench') ? `\n\n${String(fitWords(q.fit || null)).replace(/[\r\n\t]+/g, ' ').replace(/[\\`*_{}[\]()#+\-.!|>~<]/g, (c) => `\\${c}`).slice(0, 600)}` : '';
  const digest = q.digest ? `\n\nInstalled digest: \`${codeSafe(q.digest)}\`.` : '';
  return {
    targetId: host.slice(0, 200),
    reason: '',
    title: `${agentLabel} proposes: ${WHAT[action](model, titleHost, input || {})[0]}`.slice(0, 200),
    bodyMd: `**${agentLabel}** asks to ${title}.\n\nThis ${body}${fitLine}${digest}\n\nNothing is sent to the host until a person approves; the host is checked again just before it runs. Deny it if you did not expect this.`,
  };
}

function orgOf(ctx) { return ctx && typeof ctx.orgId === 'string' && ctx.orgId ? ctx.orgId : null; }

/** The claimed approval for THIS tool, in THIS org, or null. */
function approvedFor(tool, input, ctx) {
  const c = ctx && ctx._claimedApproval;
  if (!c || c.tool_name !== tool || !input._approvalId || c.approval_id !== input._approvalId) return null;
  if (!c.org_id || c.org_id !== orgOf(ctx)) return null;
  return c;
}

const NEEDS_APPROVAL = { success: false, error: 'human_approval_required', message: 'Models are loaded, unloaded, pinned, pulled and deleted only when a person approves the card.' };

function pollStored(tool, input, ctx) {
  try {
    const stored = require('./approvalResult.js').storedApprovalOutcome(input._approvalId, tool, ctx);
    if (stored) return stored;
  } catch { /* fall through */ }
  return { success: false, pending: true, approvalId: input._approvalId, message: 'Nothing happens until a person approves the card.' };
}

function emitEnvelope(action, orgId, ctx, gi, c, r) {
  const audit = _deps && _deps.audit;
  if (typeof audit !== 'function') return;
  try {
    audit({
      v: '1',
      ts: new Date().toISOString(),
      type: 'event',
      from: ctx.actorAddress || `agent.${ctx.agentId || 'qllama'}`,
      to: 'audit.qllama',
      intent: `quox.qllama.${action}`,
      corr: `qllama_${action}_${gi._approvalId || Date.now()}`,
      reply_to: null,
      payload: {
        org_id: orgId,
        action,
        host_id: r.host ? r.host.id : gi.host_id,
        host_label: r.host ? r.host.name : null,
        model: r.model || gi.model,
        digest: r.digest || null,
        ...(r.keep_alive !== undefined ? { keep_alive: r.keep_alive } : {}),
        ...(action === 'pull' ? { bytes_before: r.bytes_before ?? null, bytes_after: r.bytes_after ?? null, bytes_added: r.bytes_added ?? null, removed: r.removed ?? null } : {}),
        ...(action === 'rm' ? { bytes_freed: r.bytes_freed ?? null } : {}),
        ...(action === 'bench' ? { workload: r.workload || gi.workload || null, bench_id: r.bench_id || null, summary: r.summary || null } : {}),
        fit: r.fit ? { fits: r.fit.fits, needed_bytes: r.fit.needed_bytes, free_bytes: r.fit.free_bytes, would_evict: r.fit.would_evict } : null,
        outcome: r.success ? 'executed' : 'failed',
        error: r.success ? null : (r.error || null),
        // Ollama's own reason (e.g. no space left on device), address hidden: the error code alone cannot say why.
        message: r.success || !r.message ? null : hideAddresses(String(r.message)).slice(0, 300),
        http_status: r.http_status ?? null,
        approval_id: gi._approvalId || null,
        approved_by: c.approver || null,
        agent_id: ctx.agentId || null,
      },
      priority: 'normal',
      org_id: orgId,
    });
  } catch (err) {
    console.warn('[qllama] evidence emit failed (non-fatal, the change already happened):', err && err.message);
  }
}

/** QLLAMA P8: keep the finished bench (sets r.bench_id; r.stored false when no store is wired or the write failed). */
function storeBench(orgId, c, gi, r) {
  const store = (_deps && _deps.benches) || _benchStore;
  r.bench_id = null;
  r.stored = false;
  if (!store || typeof store.insert !== 'function') return;
  try {
    const saved = store.insert({
      org_id: orgId, host_id: r.host ? r.host.id : gi.host_id, host_label: r.host ? r.host.name : null, model: r.model || gi.model,
      model_digest: r.digest || null, workload: r.workload || gi.workload, reps: r.reps, summary: r.summary,
      telemetry_start: r.telemetry_start || null, telemetry_end: r.telemetry_end || null, started_at: r.started_at, finished_at: r.finished_at,
      approved_by: c.approver || null, approval_id: gi._approvalId || null,
    });
    r.bench_id = saved.id;
    r.stored = true;
  } catch (err) {
    console.warn('[qllama] bench store failed (the bench ran; its reps are in the flight recorder):', err && err.message);
  }
}

function strip(r) {
  const { sent, ...rest } = r;
  return rest;
}

function writeTool(tool, description, extraProps = {}) {
  return {
    name: tool,
    externalEffect: true,
    gatedInExecute: true,
    description,
    input_schema: {
      type: 'object',
      properties: {
        host_id: { type: 'string', description: 'The host id from llama_hosts.' },
        model: { type: 'string', description: 'The Ollama model name, e.g. qwen3:8b.' },
        ...extraProps,
      },
      required: ['host_id', 'model'],
    },
    execute: async (input = {}, ctx = {}) => {
      if (input && input._approvalId && !input._resumeToken) return pollStored(tool, input, ctx);
      const orgId = orgOf(ctx);
      if (!orgId) return { success: false, error: 'org_context_required', message: `${tool} needs an org context.` };
      const gi = canonical(tool, input);
      if (!gi.host_id) return { success: false, error: 'host_id_required', message: 'Name the host (its id from llama_hosts).' };
      if (!gi.model) return { success: false, error: 'model_required', message: 'Name the model, e.g. qwen3:8b.' };
      const d = _deps;
      const action = actionOf(tool, gi);
      const opts = gi.keep_alive ? { keepAlive: gi.keep_alive } : {};
      if (action === 'bench') opts.workload = gi.workload;
      let gateCtx = ctx;
      // As llama_token_create: a missing dependency fails closed INSIDE the gated run (the gate is always reached;
      // nothing is sent). With the lifecycle wired, the plan refuses a bad host or model before any card.
      if (!gi._approvalId && d) {
        // GETs only: a host, policy or fit refusal is answered here, before any card is filed.
        const p = await d.lifecycle.plan(orgId, gi.host_id, action, gi.model, opts);
        if (!p.success) return p;
        // Card context only: trusted, set by this module, never from tool input.
        // The card text is built from this, so the label and the fit reason lose any address here too.
        gateCtx = { ...ctx, _qllama: hideAddresses({ action, host_label: p.host && p.host.name, fit: p.fit, digest: p.digest, installed: p.installed, loaded: p.loaded,
          ...(action === 'bench' ? { workload: p.workload } : {}) }) };
      }
      const run = async () => {
        const c = approvedFor(tool, gi, ctx);
        if (!c) return NEEDS_APPROVAL;
        if (!d) return { success: false, error: 'qllama_lifecycle_unavailable' };
        const r = await d.lifecycle.execute(orgId, gi.host_id, action, gi.model, opts);
        if (action === 'bench' && r.sent && Array.isArray(r.reps)) storeBench(orgId, c, gi, r);
        if (r.sent) emitEnvelope(action, orgId, ctx, gi, c, r);
        return { ...strip(r), approval_id: gi._approvalId };
      };
      try { return await gate()(tool, gi, run, gateCtx); } catch (e) { return { success: false, error: (e && e.message) || String(e) }; }
    },
  };
}

const ALWAYS = ' ALWAYS files an approval card; nothing is sent to the host until a person approves. A model that will not fit, is not on the org allowlist, or is an Ollama cloud model the org does not allow is refused before the card, with the reason.';

const QLLAMA_LIFECYCLE_TOOLS = {
  llama_warm: writeTool('llama_warm', `Load an installed model into memory on one of the org's Ollama hosts (an id from llama_hosts) so the next request is fast. Optional keep_alive like 30m or 2h; otherwise the host default.${ALWAYS} Check first with llama_fit.`,
    { keep_alive: { type: 'string', description: 'Optional: how long it stays loaded after its last use, e.g. 30m, 2h, 90s.' } }),
  llama_unload: writeTool('llama_unload', "Unload a model from memory on one of the org's Ollama hosts now (keep_alive 0); it stays installed. ALWAYS files an approval card; nothing is sent until a person approves."),
  llama_pin: writeTool('llama_pin', `Pin a model in memory on one of the org's Ollama hosts (keep_alive -1, stays loaded), or with unpin true put it back on the host's default keep-alive.${ALWAYS}`,
    { unpin: { type: 'boolean', description: 'true = unpin (back to the host default keep-alive) instead of pin.' } }),
  llama_pull: writeTool('llama_pull', `Download a model from the Ollama registry onto one of the org's Ollama hosts (not loaded). Reports the bytes it added.${ALWAYS} With an org allowlist the pulled digest is checked and a mismatch is removed again.`),
  llama_bench: writeTool('llama_bench', `Benchmark a model on one of the org's Ollama hosts with a FIXED workload so the numbers are a receipt: workload generate (default: 3 runs of one short code-writing prompt, temperature 0, seed 42, 256 tokens; decode and prefill tokens per second, time to first token, load time) or embed (3 runs embedding the same 32 sentences; texts per second). Each run goes to the flight recorder and the result is kept (llama_benches). It loads the model, so it is checked like llama_warm.${ALWAYS} One bench per host at a time.`,
    { workload: { type: 'string', enum: ['generate', 'embed'], description: 'generate (default) or embed.' } }),
  llama_rm: writeTool('llama_rm', "Delete an installed model from the disk of one of the org's Ollama hosts. Cannot be undone. ALWAYS files an approval card; nothing is sent until a person approves."),

  llama_fit: {
    name: 'llama_fit',
    description: "Would this model fit and is it allowed on one of the org's Ollama hosts? Reads the host's loaded and installed models and its pushed hardware telemetry and answers: fits (true, false or unknown), bytes needed and free, which loaded models Ollama would unload to make room, and whether the org policy (digest allowlist, cloud models) allows it. When fits is unknown (the host pushes no hardware telemetry), say it cannot be told and why; do not guess that it would or would not fit, even for a small model. Read-only: nothing is loaded or changed.",
    input_schema: {
      type: 'object',
      properties: {
        host_id: { type: 'string', description: 'The host id from llama_hosts.' },
        model: { type: 'string', description: 'The Ollama model name, e.g. qwen3:8b.' },
      },
      required: ['host_id', 'model'],
    },
    execute: async (input = {}, ctx = {}) => {
      const orgId = orgOf(ctx);
      if (!orgId) return { success: false, error: 'org_context_required', message: 'llama_fit needs an org context.' };
      const hostId = trimmed(input && input.host_id, HOST_ID_MAX);
      const model = trimmed(input && input.model, MODEL_MAX);
      if (!hostId || !model) return { success: false, error: 'host_and_model_required', message: 'Name the host (llama_hosts) and the model.' };
      if (!_deps) return { success: false, error: 'qllama_lifecycle_unavailable' };
      return _deps.lifecycle.fitReport(orgId, hostId, model);
    },
  },
};

// A host's address never reaches chat: every result (llama_fit, held card, poll, refusal, executed write) is scrubbed
// at the tool boundary (lib/qllamaReadTools.js hideAddresses). The lifecycle lib, its evidence and the routes are unchanged.
for (const t of Object.values(QLLAMA_LIFECYCLE_TOOLS)) {
  const raw = t.execute;
  t.execute = async (input = {}, ctx = {}) => hideAddresses(await raw(input, ctx));
}

module.exports = { QLLAMA_LIFECYCLE_TOOLS, describeLifecycleProposal, setQllamaLifecycleDeps, setQllamaBenchStore, _setGateForTest };
