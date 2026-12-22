/**
 * BROWSERQ P1 S3: one Act plane tool call, answered as a `quox.browser/v1` envelope.
 *
 * Calls executeActTool by default: a tool on the collector's person-only route (ACT_ROUTE_TOOLS) goes to
 * POST /api/v1/browser/act/execute, any other tool (session open's browser_navigate, extract --kind text's
 * browser_extract) stays on executeGovernedTool (POST /api/v1/tools/execute). The body is mapped through
 * fromToolResult, a thrown error through fromError (a 403 human_required gets its own plain message). Exactly ONE call: the CLI never retries, because a
 * lost answer on a write (`screencap_timeout`, client timeout) is outcome `unknown` and a retry could do it twice.
 *
 * The tool input carries `session_id` and the verb's own fields only, never an org field: the collector derives the
 * org from the caller and namespaces the session to it (screencapExecute.js orgSessionId).
 */

import { executeGovernedTool, readTurnToken, toolExecTimeoutMs } from '../commands/tool.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { browserOrgId } from './org.js';
import { envelope, failure, fromError, fromToolResult } from './contract.js';

export const ACT_PLANE = 'act';
export const ACT_ENGINE = 'screencap-puppeteer';

import { ACT_ROUTE_TOOLS } from './actRouteTools.js';

export { ACT_ROUTE_TOOLS };
const ACT_ROUTE_TOOL_SET = new Set(ACT_ROUTE_TOOLS);

/**
 * One Act tool call through POST /api/v1/browser/act/execute (person only). Same call shape as executeGovernedTool.
 * The body is tool_name, input and reason only: never an org, user, agent or session field (the collector takes all of
 * them from the verified token). A chat turn's QUOX_AUTH_TOKEN is sent as the bearer, never swapped for a stored
 * person session, so the collector refuses it (403 human_required) rather than a chat turn acting as the person.
 */
export async function executeActRoute({ client, auth }, name, input, { reason } = {}) {
  const turnToken = readTurnToken(process.env) || null;
  if (!turnToken) auth.requireAuth();
  const body = { tool_name: name, input };
  if (reason) body.reason = String(reason);
  const ep = resolveEndpoint('browser.act.execute');
  return client.post(ep.path, {
    service: ep.service,
    body,
    timeout: toolExecTimeoutMs(process.env),
    ...(turnToken ? { noAuth: true, noActAs: true, headers: { Authorization: `Bearer ${turnToken}` } } : {}),
  });
}

/** The person route for an Act route tool, else the governed tools/execute path (unchanged). */
export function executeActTool(ctx, name, input, opts = {}) {
  return ACT_ROUTE_TOOL_SET.has(name) ? executeActRoute(ctx, name, input, opts) : executeGovernedTool(ctx, name, input, opts);
}

export const HUMAN_REQUIRED_MESSAGE = 'this needs a signed-in person; agent tokens are refused';

/** True only for a thrown HTTP 403 whose body (or lifted code) says human_required. Status is checked first. */
export function isHumanRequired(err) {
  if (!err || err.status !== 403) return false;
  const bodyCode = err.body && typeof err.body === 'object' ? err.body.error : undefined;
  return bodyCode === 'human_required' || err.code === 'human_required';
}

function orgOf(auth, program) {
  return browserOrgId({ auth, program });
}

/**
 * Run one Act tool. Returns an envelope (ok) or failure; never throws.
 * @param {{client, auth, program}} ctx
 * @param {{verb: string, tool: string, effect: string, input: object, reason?: string, sessionId?: string|null, requestedUrl?: string|null}} call
 */
export async function runActTool(ctx, { verb, tool, effect, input, reason, sessionId = null, requestedUrl = null }, { executeTool = executeActTool, now = Date.now } = {}) {
  const started = now();
  let env;
  try {
    const raw = await executeTool(ctx, tool, input, reason ? { reason } : {});
    env = fromToolResult(raw, { verb, tool, effect, sessionId });
  } catch (err) {
    env = isHumanRequired(err)
      ? failure({
        verb, plane: ACT_PLANE, engine: ACT_ENGINE, code: 'human_required', outcome: 'refused',
        message: HUMAN_REQUIRED_MESSAGE, hint: 'run it as yourself (quox --as self ...), not from an agent or chat turn',
        execution: { effect },
      })
      : fromError(err, { verb, plane: ACT_PLANE, engine: ACT_ENGINE, effect });
  }
  env.execution = {
    ...env.execution,
    engine: ACT_ENGINE,
    tool,
    effect,
    session_id: sessionId,
    org_id: env.execution.org_id ?? orgOf(ctx.auth, ctx.program),
    requested_url: requestedUrl,
    elapsed_ms: Math.max(0, now() - started),
  };
  return env;
}

/** The `--dry-run` answer: the resolved call, nothing sent. */
export function dryRunEnvelope({ verb, tool, effect, input, reason, sessionId }) {
  return envelope({
    verb, plane: ACT_PLANE, engine: ACT_ENGINE,
    data: { dry_run: true, tool, input, effect, session_id: sessionId ?? null, reason: reason ?? null },
    execution: { tool, effect, session_id: sessionId ?? null },
    warnings: ['dry run: nothing was sent to the collector; the element was not checked'],
  });
}

/** A usage error caught before any call (exit 2 through CODE_EXIT). */
export function usageFailure({ verb, code = 'bad_args', message, hint = null, tool = null, effect = null, sessionId = null }) {
  return failure({
    verb, plane: ACT_PLANE, engine: ACT_ENGINE, code, message, hint, outcome: 'failed',
    execution: { tool, effect, session_id: sessionId },
  });
}
