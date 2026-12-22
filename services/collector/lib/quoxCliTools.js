'use strict';
/**
 * QUOXON-ASK lane J: the conversation can run any real quox CLI leaf for the caller.
 * Owner, 2026-10-14: "nobody is going to learn 846 commands ... lets make it do everything."
 *
 * One capability, two registered names, so every existing name-keyed governance layer
 * applies natively and nothing re-decides authorization inline (/quoxify: no parallel
 * enforcement path):
 *   quox_cli        READ leaves only. In the Default hat. D3 classes it a read.
 *   quox_cli_write  WRITE leaves, always through the shared approval gate
 *                   (AGENT_ALWAYS_PROPOSE_TOOLS), which lets a direct human ask for THIS
 *                   change run with no card (J2, approvalGate.quoxCliDirectAuthorizes);
 *                   IMMEDIATE leaves (safety estop) run at once. Privileged hats only.
 *                   D3 classes it a write.
 * NEVER leaves are refused by both, with the reason.
 *
 * Identity: the caller's own bearer and org (ctx.token, ctx.orgId), in a private temp
 * profile, never the service key, never a model-supplied org (lib/quoxCli/runner.js).
 * Validation: the CLI's own command tree (lib/quoxCli/validate.js). Policy:
 * lib/quoxCli/policy.js. Output: capped and redacted (lib/quoxCli/redact.js).
 *
 * An approved write executes on the caller's NEXT turn (re-invoked with _approvalId),
 * because only a live turn carries the caller's bearer; the async inbox resume leaves the
 * grant unclaimed for it (toolResume.js CALLER_SESSION_RESUME_TOOLS). The grant stays
 * bound to the approved input, the tool, the org and the user who asked, and runs once.
 *
 * Evidence, per call (executed, refused or held): a content-free receipt on the
 * mandatory channel (system.tools: leaf, option names, argv digest, class, caller, org,
 * exit code, duration) and the full argv on the transcript channel (audit.system), both
 * WARD-witnessed by storeAuditEnvelope. Output is never witnessed.
 */

const crypto = require('node:crypto');
const { loadTree, loadPolicy, classifyLeaf, classifyCall, classifyPositionalRead } = require('./quoxCli/policy.js');
const { buildCall, displayCommand } = require('./quoxCli/validate.js');
const { runCli } = require('./quoxCli/runner.js');
const { redactOutput, scrubString } = require('./quoxCli/redact.js');
const { hideAddresses } = require('./qllamaReadTools.js');

// QLLAMA live finding 2026-11-23 (proof case qllama-provider-test-scratch, dry run): a chat answer repeated a local
// model host's LAN address, because `quox llama hosts` (and status/models/ps) print each host's origin URL and that
// reached the model through quox_cli unscrubbed. llama and provider leaf results get the same hideAddresses scrub the
// llama_* chat tools use; every other leaf is unchanged.
const ADDRESS_SCRUBBED_LEAF = /^(?:llama|provider)(?: |$)/;

const READ_TOOL = 'quox_cli';
const WRITE_TOOL = 'quox_cli_write';
const STDERR_RETURN = 2000;

let _storeAuditEnvelope = () => {};
/** Wire in the server's storeAuditEnvelope (WARD-witnessed). Call once at startup. */
function setQuoxCliAuditFn(fn) {
  if (typeof fn === 'function') _storeAuditEnvelope = fn;
}

// One quox_cli call at a time per turn (keyed by the conversation/session).
const inFlight = new Set();
function turnKey(ctx) {
  return String(ctx.conversationId || ctx.session_id || ctx.turnId || `${ctx.orgId}:${ctx.userId || ''}`);
}

/**
 * Why the turn's bearer must not be forwarded, or null when it is the caller's own
 * session token for this org. A pre-flight only: the services verify the token on every
 * request the CLI makes; this stops the wrong KIND of bearer ever reaching the CLI.
 *  - a service key that arrived as the bearer (POST /api/v1/tools/execute service callers);
 *  - anything that is not a JWT;
 *  - the Claude CLI turn token (aud quox:tools-execute, lib/turnToken.js): it is scoped to
 *    tool execution, not the caller's whole session, so the CLI cannot act on it;
 *  - a token bound to another org than the turn's.
 */
function callerBearerProblem(ctx) {
  const token = String(ctx.token || '');
  const serviceKeys = [process.env.INTERNAL_SERVICE_KEY, process.env.QUOX_SERVICE_KEY].filter(Boolean);
  if (serviceKeys.includes(token)) return 'quox_cli never uses a service key; it runs only with a signed-in user\'s own session.';
  const parts = token.split('.');
  if (parts.length !== 3) return 'quox_cli needs a signed-in user\'s session token.';
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')); } catch { return 'quox_cli needs a signed-in user\'s session token.'; }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (aud.includes('quox:tools-execute')) {
    // QUOXON-ASK J2: tools/execute swaps a live turn's token for the caller's held bearer
    // (lib/turnBearerStore.js). Reaching here means the turn has ended or expired.
    return 'quox_cli could not run: the conversation turn that asked for it has ended or expired. Ask again.';
  }
  // VULCAN FND_01M7DSFWKJ0K0ZBYZE400W39PR: an expired (or about to expire) session never reaches the CLI, which would
  // only come back with a bare 401. The collector holds no refresh token, so it cannot renew it: say so plainly.
  if (Number.isFinite(Number(claims.exp)) && Number(claims.exp) * 1000 <= Date.now() + EXPIRY_SKEW_MS) return SESSION_EXPIRED;
  if (claims.org_id && String(claims.org_id) !== String(ctx.orgId)) return 'Your session token is for a different organization than this conversation; quox_cli runs only in the conversation\'s organization.';
  return null;
}

// A CLI run that outlives the token fails mid-call, so a token this close to expiry counts as expired.
const EXPIRY_SKEW_MS = 30000;

/** True only when the caller's token exp has REALLY passed (no margin): for explaining a failed run after the fact. */
function bearerExpiredNow(ctx) {
  try {
    const claims = JSON.parse(Buffer.from(String(ctx.token || '').split('.')[1] || '', 'base64url').toString('utf8'));
    return Number.isFinite(Number(claims.exp)) && Number(claims.exp) * 1000 <= Date.now();
  } catch { return false; }
}
const SESSION_EXPIRED = 'Your session has expired, so quox_cli did not run it. Sign in again, then ask again.';
// Only Quox's OWN refusal text: a connector's "token has expired" or an upstream 401 is someone else's credential,
// and telling the person to sign in to Quox again would be wrong (VULCAN second review).
const UNAUTHENTICATED = /Valid JWT or service key required/i;

function stripControl(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) if (!k.startsWith('_')) out[k] = v;
  return out;
}

/** The full argv: forced --json (and --yes for an approved or immediate write), globally and at the leaf when it declares its own. */
function fullArgv(built, cls) {
  const leafArgv = [...built.leafArgv];
  const pathLen = built.leaf.path.length;
  const leafHas = (long) => built.leaf.options.some((o) => o.long === long);
  const injectAtLeaf = [];
  if (leafHas('--json') && !leafArgv.includes('--json')) injectAtLeaf.push('--json');
  const runsNonInteractive = cls.class === 'write' || cls.class === 'immediate';
  if (runsNonInteractive && leafHas('--yes') && !leafArgv.includes('--yes')) injectAtLeaf.push('--yes');
  leafArgv.splice(pathLen, 0, ...injectAtLeaf);
  return ['--json', ...(runsNonInteractive ? ['--yes'] : []), ...leafArgv];
}

function witness({ toolName, ctx, built, cls, argv, disposition, exitCode = null, durationMs = null, truncated = false, outputBytes = null, approvalId = null, approvedBy = null, reason = null }) {
  const common = {
    tool: toolName,
    leaf: built ? `quox ${built.pathKey}` : null,
    class: cls ? cls.class : null,
    class_source: cls ? cls.source : null,
    disposition,
    caller: ctx.userId || null,
    org: ctx.orgId || null,
    agent: ctx.agentId || null,
    conversation: ctx.conversationId || ctx.session_id || null,
    exit_code: exitCode,
    duration_ms: durationMs,
    ...(approvalId ? { approval_id: approvalId } : {}),
    // quox#1748: the human who approved it, from the stored approval row (never tool input).
    ...(approvedBy ? { approved_by: String(approvedBy) } : {}),
    ...(reason ? { reason: String(reason).slice(0, 200) } : {}),
  };
  try {
    // Mandatory, content-free: what ran, never what it said.
    _storeAuditEnvelope({
      intent: `quox.cli.${disposition}`,
      from: `agent.${ctx.agentId || 'quox'}`,
      to: 'system.tools',
      org_id: ctx.orgId || null,
      corr: ctx.conversationId || ctx.session_id || undefined,
      payload: {
        ...common,
        option_names: argv ? argv.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]) : [],
        argv_sha256: argv ? crypto.createHash('sha256').update(JSON.stringify(argv)).digest('hex') : null,
        output_bytes: outputBytes,
        truncated,
      },
    });
    // The exact command line, on the transcript channel (follows the org privacy setting).
    if (argv) {
      _storeAuditEnvelope({
        intent: `quox.cli.${disposition}.argv`,
        from: `agent.${ctx.agentId || 'quox'}`,
        to: 'audit.system',
        org_id: ctx.orgId || null,
        corr: ctx.conversationId || ctx.session_id || undefined,
        payload: { ...common, argv: ['quox', ...argv] },
      });
    }
  } catch (err) {
    console.warn('[quox_cli] evidence emit failed (non-fatal):', err && err.message);
  }
}

/** The last line(s) of a CLI failure worth showing: an error JSON's message, else the text tail. */
function failureText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i !== -1 && j > i) {
    try {
      const o = JSON.parse(s.slice(i, j + 1));
      const m = o && ((typeof o.message === 'string' && o.message) || (typeof o.error === 'string' && o.error) || (o.error && typeof o.error.message === 'string' && o.error.message));
      if (m) return String(m);
    } catch { /* not JSON: use the text */ }
  }
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^at\s/.test(l));
  return lines.slice(-3).join(' ').replace(/^(?:Error|error):\s*/, '');
}

// WAZ 2026-12-13 (kuma-whats-down ev_mxliw0mb_d1eef0): a leaf whose non-zero exit IS its answer. `kuma down` exits 3
// when any monitor is not up and still prints the full list; that is the reply to "what's down?", not a failure.
// Exit 2 (Kuma could not be read, state unknown) is not listed, so it stays a failure.
const ANSWER_EXIT = {
  'kuma down': { 3: 'Exit code 3 means at least one monitor is not up: the output lists them.' },
};

/**
 * quox#882: a failed run always says which command, how it ended and why, so the model and
 * the tool.finished receipt never read an empty "failed".
 */
function failureReason(built, r, secrets, { sessionLapsed = false } = {}) {
  const cmd = `quox ${built.pathKey}`;
  if (r.timedOut) return `${cmd} ran past its time limit (${Math.round((r.durationMs || 0) / 1000)} s) and was stopped.`;
  if (r.error) return `${cmd} could not start: ${scrubString(String(r.error), secrets).slice(0, 300)}`;
  // VULCAN FND_01M7DSFWKJ0K0ZBYZE400W39PR: the Quox session lapsed during the run (Quox's own refusal text, or the
  // token's exp has really passed by now); say that, not the raw 401 text.
  if (sessionLapsed || UNAUTHENTICATED.test(`${r.stderr || ''}\n${r.stdout || ''}`)) return `${cmd} could not run: ${SESSION_EXPIRED}`;
  const how = r.exitCode != null ? `exited with code ${r.exitCode}` : `was stopped by ${r.signal || 'a signal'}`;
  const why = scrubString(failureText(r.stderr) || failureText(r.stdout), secrets).slice(0, 400);
  return `${cmd} ${how}: ${why || 'no output'}`;
}

// SDK-TEAM 2026-11-15 (fleet/fleet-tools-count ev_mwid2jur_8f6d0d): the cap note said "narrow the query (--limit,
// filters)" for every leaf, and fleet tools has no --limit (its narrowing option is --summary), so the model sent
// args {"limit":...} and was refused. Name only the narrowing options this leaf really has.
const NARROWING_OPTION = /^--(?:summary|limit|select|fields|status|state|since|until|days|category|kind|type|host|query|search|filter|tag|folder|top)$/;
function truncatedNote(built, bytes) {
  const head = `Output stopped at ${Math.round(bytes / 1024)} KB`;
  const opts = (built.leaf.options || []).map((o) => o.long).filter((l) => l && NARROWING_OPTION.test(l));
  if (!opts.length) return `${head}; quox ${built.pathKey} has no option to narrow it, so answer from what is shown and say the list was cut short.`;
  const summary = opts.includes('--summary')
    ? ` For totals and counts, run quox_cli with input ${JSON.stringify({ path: built.pathKey.split(' '), args: { summary: true } })}.`
    : '';
  return `${head}; narrow it with this command's own options: ${opts.join(', ')}.${summary}`;
}

function refuse(toolName, ctx, { built = null, cls = null, argv = null, error, reason, extra = {} }) {
  witness({ toolName, ctx, built, cls, argv, disposition: 'refused', reason: reason || error });
  return { success: false, refused: true, error, ...extra };
}

/**
 * Plan one call without running it: validation, class and the exact argv. Shared by
 * execute and by the approval card (approvalGate.buildAgentGateProposal).
 */
function planCall(input, { tree = loadTree(), policy = loadPolicy() } = {}) {
  const built = buildCall(stripControl(input), { tree });
  if (!built.ok) {
    // VULCAN: a real leaf refused because it touches the server filesystem. A never leaf keeps
    // its own plain reason (the floor speaks first); either way there is no closer command to suggest.
    if (built.fsLeaf) {
      const floorCls = classifyLeaf(built.pathKey, { tree, policy });
      if (floorCls.class === 'never') return { ok: false, leafRefused: true, reason: floorCls.reason, error: `quox ${built.pathKey} is not available from a conversation: ${floorCls.reason}.` };
      return { ok: false, leafRefused: true, reason: 'server_filesystem', error: built.error };
    }
    // quox#1998: a path that names a command GROUP (["signal","items"]) stays refused, but names the group's
    // runnable leaves (never-class ones left out) so the next call is a real command, not a give-up.
    if (built.unknownPath) {
      const prefix = `${built.unknownPath} `;
      const groupLeaves = Object.keys(tree.leaves).filter((k) => k.startsWith(prefix)).sort()
        .sort((a, b) => Number(b.endsWith(' list')) - Number(a.endsWith(' list')))
        .map((leaf) => ({ leaf, cls: classifyLeaf(leaf, { tree, policy }) }))
        .filter(({ cls }) => cls.class !== 'never')
        .slice(0, 12)
        .map(({ leaf, cls }) => ({ leaf, class: cls.class, description: (tree.leaves[leaf] && tree.leaves[leaf].description) || '' }));
      if (groupLeaves.length) {
        return { ok: false, groupLeaves, error: `quox ${built.unknownPath} is a command group, not a runnable command. Call one of: ${groupLeaves.map(({ leaf }) => `quox ${leaf}`).join(', ')}.` };
      }
    }
    return { ok: false, error: built.error };
  }
  const leafCls = classifyLeaf(built.pathKey, { tree, policy });
  if (built.help) {
    // --help only prints the leaf's usage: a read on any leaf except a never one (the floor stands).
    if (leafCls.class === 'never') return { ok: true, built, cls: leafCls, argv: [...built.leafArgv] };
    return { ok: true, built, cls: { class: 'read', reason: 'prints the command\'s help only', source: 'help' }, argv: [...built.leafArgv] };
  }
  // CONTENT-OPS 2026-12-07: a write leaf whose action is a positional (brand rules list|why) runs as a read only in
  // its provable read forms; classifyCall still re-escalates on a mutating option word.
  const posCls = classifyPositionalRead(leafCls, built.pathKey, built.leafArgv.slice(built.pathKey.split(' ').length));
  const cls = classifyCall(posCls, built.leafArgv, built.pathKey);
  return { ok: true, built, cls, argv: fullArgv(built, cls) };
}

// CONTACTS-Q 11-28 (ev_mx0nab4z_56aef3): a bare writing group action (`contacts settings`, no arguments) only prints,
// so a read call runs the group's read child (show, list, status) instead of refusing. Any argument refuses. Shared by
// execute and cliLeafOf, so the turn evidence names the leaf that really ran.
function groupReadChild(built, deps = {}) {
  if (!built || !built.ok || !built.leaf || !built.leaf.has_subcommands) return null;
  if (built.leafArgv.length !== built.pathKey.split(' ').length) return null;
  const tree = deps.tree || loadTree();
  const child = ['show', 'list', 'status'].map((c) => `${built.pathKey} ${c}`).find((k) => tree.leaves[k]);
  if (!child) return null;
  const childPlan = planCall({ path: child.split(' ') }, deps);
  return childPlan.ok && childPlan.cls.class === 'read' ? child : null;
}

async function executeQuoxCli(toolName, input, ctx = {}, deps = {}) {
  const run = deps.runCli || runCli;
  const gate = deps.withApprovalGate || ((...a) => require('./approvalGate.js').withApprovalGate(...a));
  const store = deps.toolApprovalStore || require('./toolApprovalStore.js');

  if (!ctx.orgId || !ctx.token) {
    return refuse(toolName, ctx, { error: 'quox_cli runs as the signed-in user: it needs a user session with an organization, and never uses a service key.', reason: 'no_user_session' });
  }
  const bearerProblem = callerBearerProblem(ctx);
  if (bearerProblem) return refuse(toolName, ctx, { error: bearerProblem, reason: 'bearer_refused' });
  const plan = planCall(input || {}, deps);
  if (!plan.ok && plan.leafRefused) return refuse(toolName, ctx, { error: plan.error, reason: plan.reason });
  if (!plan.ok) {
    // J2: answer a wrong guess with the closest real commands (lib/quoxCli/candidates.js).
    let candidates = plan.groupLeaves || [];
    if (!candidates.length) try {
      const ask = [...((input && input.path) || []), ...((input && input.positional) || [])].join(' ');
      candidates = require('./quoxCli/candidates.js').rankCandidateLeaves(ask, { k: 5, ctx }).candidates.map(({ leaf, class: cls, description }) => ({ leaf, class: cls, description }));
    } catch { /* suggestions are best-effort */ }
    return refuse(toolName, ctx, { error: plan.error, reason: 'invalid', extra: candidates.length ? { candidates } : {} });
  }
  const { built, cls, argv } = plan;
  const cmd = displayCommand(argv);
  // quox#2142 (VULCAN 2026-12-07): defence in depth only. An owner-only leaf is refused before the CLI runs unless the
  // caller is the org owner on a direct, human call; the server's 403 owner_only stays the authority, and the route gate
  // is untouched.
  { const op = require('./quoxCli/policy.js');
    if (op.isOwnerOnly(built.pathKey) && !op.ownerOnlyVisible(ctx)) {
      return refuse(toolName, ctx, { built, cls, argv, error: `quox ${built.pathKey} is only for the org owner on their own login. Use the open list command instead (for run requests: quox run-request list).`, reason: 'owner_only', extra: { reason: 'owner_only' } });
    } }

  if (cls.class === 'never') {
    return refuse(toolName, ctx, { built, cls, argv, error: `quox ${built.pathKey} is not available from a conversation: ${cls.reason}.`, reason: cls.reason });
  }
  if (toolName === READ_TOOL && cls.class !== 'read') {
    const readChild = groupReadChild(built, deps);
    if (readChild) return executeQuoxCli(toolName, { path: readChild.split(' ') }, ctx, deps);
    return refuse(toolName, ctx, {
      built, cls, argv,
      error: `quox ${built.pathKey} changes state (${cls.reason}). Use quox_cli_write with the same input; it asks for your approval first${cls.class === 'immediate' ? ' (an emergency stop runs at once)' : ''}.`,
      reason: 'needs_write_tool',
      extra: { use_tool: WRITE_TOOL },
    });
  }
  if (toolName === WRITE_TOOL && cls.class === 'read') {
    return refuse(toolName, ctx, { built, cls, argv, error: `quox ${built.pathKey} only reads. Use quox_cli with the same input.`, reason: 'needs_read_tool', extra: { use_tool: READ_TOOL } });
  }

  const execute = async (approvalId = null, approvedBy = null) => {
    // VULCAN FND_01M7DSFWKJ0K0ZBYZE400W39PR: an approved write runs later than the pre-flight above, so the held
    // bearer is checked again here, right before the spawn.
    const lateProblem = callerBearerProblem(ctx);
    if (lateProblem) return refuse(toolName, ctx, { built, cls, argv, error: lateProblem, reason: 'bearer_refused' });
    const key = turnKey(ctx);
    if (inFlight.has(key)) {
      return refuse(toolName, ctx, { built, cls, argv, error: 'Another quox_cli call is still running in this turn. Wait for its result, then call again.', reason: 'concurrent_call' });
    }
    inFlight.add(key);
    try {
      const r = await run({ argv, token: ctx.token, orgId: ctx.orgId, ...(deps.runOptions || {}) });
      const secrets = [ctx.token];
      const red = redactOutput(r.stdout, { exactSecrets: secrets, truncated: r.truncated });
      const disposition = r.timedOut ? 'timed_out' : 'executed';
      witness({ toolName, ctx, built, cls, argv, disposition, exitCode: r.exitCode, durationMs: r.durationMs, truncated: r.truncated, outputBytes: red.bytes, approvalId, approvedBy });
      // The runner SIGKILLs the child at the output cap (truncated, no exit code): that is a
      // complete-enough read with a narrow-it note, not a failure (quox#882: `voice calls` failed first, then
      // the model retried narrower).
      const cappedByRunner = r.truncated && r.exitCode == null && r.signal === 'SIGKILL';
      const answerNote = r.exitCode != null && !r.timedOut && !r.error ? (ANSWER_EXIT[built.pathKey] || {})[r.exitCode] : null;
      const ok = (r.exitCode === 0 || cappedByRunner || Boolean(answerNote)) && !r.timedOut && !r.error;
      const failure = ok ? null : failureReason(built, r, secrets, { sessionLapsed: bearerExpiredNow(ctx) });
      const scrubLeaf = ADDRESS_SCRUBBED_LEAF.test(built.pathKey) ? hideAddresses : (x) => x;
      return scrubLeaf({
        success: ok,
        command: cmd,
        class: cls.class,
        exit_code: r.exitCode,
        duration_ms: r.durationMs,
        output: red.output,
        format: red.format,
        ...(() => { if (!ok) return {}; const cp = require('./countPhrase.js').countPhraseFor(built.pathKey, red.output); return cp ? { count_phrase: cp } : {}; })(),
        ...(r.truncated ? { truncated: true, note: truncatedNote(built, red.bytes) } : (answerNote ? { note: answerNote } : {})),
        ...(failure ? { error: failure } : {}),
        ...(!ok && r.stderr ? { stderr: scrubString(r.stderr, secrets).slice(0, STDERR_RETURN) } : {}),
        ...(approvalId ? { _approval: { id: approvalId, status: 'approved' } } : {}),
      });
    } finally {
      inFlight.delete(key);
    }
  };

  if (cls.class === 'read' || cls.class === 'immediate') return execute();

  // WRITE: the shared approval gate decides; this closure runs only once a human approved.
  const approvalId = input && input._approvalId ? String(input._approvalId) : null;
  const result = await gate(WRITE_TOOL, input, async () => {
    let approvedBy = null;
    if (approvalId) {
      const row = store.getByApprovalId(approvalId);
      if (row && row.user_id && ctx.userId && String(row.user_id) !== String(ctx.userId)) {
        return refuse(toolName, ctx, { built, cls, argv, error: 'This approval was given for another person\'s request; it runs only in their session.', reason: 'approval_user_mismatch' });
      }
      approvedBy = row && row.caller_approved_by && row.caller_approved_by !== 'approver' ? row.caller_approved_by : null;
    }
    return execute(approvalId, approvedBy);
  }, ctx);
  if (result && result.pending) {
    witness({ toolName, ctx, built, cls, argv, disposition: 'held', approvalId: result.approvalId || (result._approval && result._approval.id) || null });
    return {
      ...result,
      command: cmd,
      class: 'write',
      message: `${result.message || 'Approval required.'} Nothing has run. Once it is approved, call quox_cli_write again with the same input plus _approvalId to run it once, as you.`,
    };
  }
  return result;
}

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'array', items: { type: 'string' }, description: 'The command words, e.g. ["inbox","list"] for `quox inbox list`. To learn a command\'s options, send args {"help":true} alone (works on any command that is not refused).' },
    args: { type: 'object', description: 'Named flags by long name without dashes, e.g. {"status":"pending","limit":5}; true for a bare flag.' },
    positional: { type: 'array', items: { type: 'string' }, description: 'Positional arguments in order, e.g. an id.' },
  },
  required: ['path'],
};

const QUOX_CLI_TOOLS = {
  [READ_TOOL]: {
    name: READ_TOOL,
    description: 'The READ tool: run a quox CLI command that reads, as the signed-in user, in this org, and get its JSON output. A change the user asks for goes through quox_cli_write instead (it runs as them or files their approval card), so this tool never means you are read-only. Use it for anything the CLI can read that no dedicated tool covers; prefer a dedicated tool when one exists. Commands that change state are refused here (use quox_cli_write). Answer straight from the JSON it returns and never post-process it with a shell (no jq, grep, python, cat, sed, awk or pipes). Large output: use --select/--summary, never a shell pipe. They go on the quox tool exec call itself, beside --args and never inside args (they are not quox CLI options); otherwise narrow with the command\'s own options.',
    input_schema: INPUT_SCHEMA,
    execute: (input, ctx) => executeQuoxCli(READ_TOOL, input, ctx || {}),
  },
  [WRITE_TOOL]: {
    name: WRITE_TOOL,
    description: 'Run a quox CLI command that changes state, as the signed-in user, in this org. When the user asked for this change themselves it runs at once; otherwise it files an approval card first and runs once after approval (an emergency stop runs at once). Use it when the user asks for a change and no dedicated tool does it. It already runs as them: do not ask who they are, and use the names they gave (slot, session, host) as given. Answer straight from the JSON it returns and never post-process it with a shell (no jq, grep, python, cat, sed, awk or pipes). Large output: use --select/--summary, never a shell pipe. They go on the quox tool exec call itself, beside --args and never inside args (they are not quox CLI options); otherwise narrow with the command\'s own options.',
    input_schema: { ...INPUT_SCHEMA, properties: { ...INPUT_SCHEMA.properties, _approvalId: { type: 'string', description: 'After approval: the approval id, to run the approved command.' } } },
    execute: (input, ctx) => executeQuoxCli(WRITE_TOOL, input, ctx || {}),
  },
};

/** The approval card for quox_cli_write: the exact command line, what it does, who it runs as. */
function describeProposal(input, ctx = {}) {
  const agentLabel = String(ctx.agentId || 'agent').toUpperCase();
  const plan = planCall(input || {});
  if (!plan.ok) {
    return { targetId: 'quox CLI', reason: '', title: `${agentLabel} proposes a quox CLI command`, bodyMd: `**${agentLabel}** proposes a quox CLI command that did not validate (${plan.error}). Deny it.` };
  }
  const cmd = displayCommand(plan.argv);
  const longestTicks = Math.max(2, ...(cmd.match(/`+/g) || ['']).map((t) => t.length));
  const fence = '`'.repeat(longestTicks + 1);
  const what = plan.built.leaf.description || `quox ${plan.built.pathKey}`;
  const bodyMd = `**${agentLabel}** asks to run this command for you:\n\n${fence}\n${cmd}\n${fence}\n\n`
    + `- What it does: ${what}\n- Why it needs approval: ${plan.cls.reason}\n`
    + '- Runs once, as you, in this organization, non-interactively (--yes). Nothing has run yet.\n\n'
    + 'Approve to let it run on your next message in that conversation, or deny it.';
  return { targetId: `quox ${plan.built.pathKey}`, reason: '', title: `${agentLabel} proposes: quox ${plan.built.pathKey}`, bodyMd };
}

const SECRET_FLAG = /(token|secret|password|passwd|key|pin|otp|credential|auth|bearer|jwt|cookie)/i;
/** One masked line for a card: `quox contacts add-id C1 --email x`. Never throws. */
function summarizeWriteCall(input) {
  const inp = input && typeof input === 'object' ? input : {};
  const plan = planCall(inp);
  const q = (a) => (/^[A-Za-z0-9_./:@,+-]+$/.test(a) ? a : JSON.stringify(a));
  if (!plan.ok) {
    const words = [...(Array.isArray(inp.path) ? inp.path : []), ...(Array.isArray(inp.positional) ? inp.positional : [])].map(String);
    return words.length ? displayCommand(words) : null;
  }
  const path = [], pos = [], flags = [];
  let afterDash = false;
  for (const raw of plan.built.leafArgv) {
    const a = String(raw);
    if (afterDash) { pos.push(a); continue; }
    if (a === '--') { afterDash = true; continue; }
    const m = a.match(/^(--[^=]+)(?:=([\s\S]*))?$/);
    if (m) flags.push(m[2] === undefined ? m[1] : `${m[1]} ${SECRET_FLAG.test(m[1]) ? '[hidden]' : q(m[2])}`);
    else if (!flags.length) path.push(a);
    else pos.push(a);
  }
  return ['quox', ...path, ...pos.map(q), ...flags].join(' ');
}

// SITE-CLI coverage wave: the resolved leaf path of a quox_cli / quox_cli_write input (the command words only, never
// positionals or option values), for the turn evidence. null when the input does not resolve to a leaf.
function cliLeafOf(input, { tree, tool } = {}) {
  try {
    if (!input || typeof input !== 'object') return null;
    const built = buildCall(stripControl(input), { tree: tree || loadTree() });
    if (!built || !built.ok || typeof built.pathKey !== 'string') return null;
    if (tool === READ_TOOL && classifyCall(classifyLeaf(built.pathKey, { tree: tree || loadTree() }), built.leafArgv, built.pathKey).class !== 'read') {
      const child = groupReadChild(built, tree ? { tree } : {});
      if (child) return child;
    }
    return built.pathKey;
  } catch { return null; }
}

// cli_args (WEB-TERMINAL 2026-12-20): the argument values of a quox_cli call that a proof case may bind to (the id the
// user asked about), for tool.started. An ALLOWLIST of value shapes, never "everything except": a value is kept only when
// the whole string is an identifier this codebase mints (the input_ids shapes, plus the 24-hex terminal session id that
// recordings are keyed by). The value after a secret-named flag is never kept, id-shaped or not. At most 10, de-duplicated.
const CLI_ARG_ID_SHAPES = [...require('./toolInputIds.js').ID_SHAPES, /^[0-9a-f]{24}$/];
const CLI_ARG_SECRET_FLAG = /secret|token|passw|pwd|key|auth|cookie|credential|session|bearer|private|signature/i;
function cliArgsFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  const out = [];
  let flag = null;
  for (const raw of argv) {
    if (out.length >= 10) break;
    const w = String(raw);
    if (w.startsWith('-')) {
      const eq = w.indexOf('=');
      flag = eq > 0 ? null : w;
      if (eq > 0 && !CLI_ARG_SECRET_FLAG.test(w.slice(0, eq))) { const v = w.slice(eq + 1); if (CLI_ARG_ID_SHAPES.some((re) => re.test(v)) && !out.includes(v)) out.push(v); }
      continue;
    }
    const secret = flag && CLI_ARG_SECRET_FLAG.test(flag);
    flag = null;
    if (!secret && w.length <= 80 && CLI_ARG_ID_SHAPES.some((re) => re.test(w)) && !out.includes(w)) out.push(w);
  }
  return out.length ? out : null;
}
function cliArgsOf(input, { tree } = {}) {
  try {
    if (!input || typeof input !== 'object') return null;
    const built = buildCall(stripControl(input), { tree: tree || loadTree() });
    if (!built || !built.ok || typeof built.pathKey !== 'string' || !Array.isArray(built.leafArgv)) return null;
    return cliArgsFromArgv(built.leafArgv.slice(built.pathKey.split(' ').length));
  } catch { return null; }
}

module.exports = {
  cliLeafOf,
  cliArgsOf,
  _cliArgsFromArgv: cliArgsFromArgv,
  summarizeWriteCall,
  QUOX_CLI_TOOLS,
  READ_TOOL,
  WRITE_TOOL,
  executeQuoxCli,
  callerBearerProblem,
  planCall,
  describeProposal,
  setQuoxCliAuditFn,
  _inFlight: inFlight,
};
