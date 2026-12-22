/**
 * Browser Executor
 *
 * Handles browser automation nodes. Every node runs through the collector tool
 * gate (/api/internal/tools/execute, agent 'browser-q', the run's org), so the
 * hat gate, approval gate, licence and receipts apply (BROWSERQ-S9, VULCAN
 * FND_01M7DFW9GM2NS96SM9685PY449). Single actions call one browser_* tool; a full
 * objective drives the governed browser_objective_* tools (see executeObjective).
 * Nothing here calls the screencap service directly.
 *
 * Node types:
 *   browser:navigate    — Navigate to a URL and return page info
 *   browser:screenshot  — Take a screenshot of the current page
 *   browser:extract     — Extract structured data from a page
 *   browser:fill_form   — Fill a web form with field values
 *   browser:objective   — Execute a full multi-step browser objective
 */

import { ulid } from 'ulid';
import { NodeExecutor, ExecutorResult } from './executor.interface.js';
import { Node } from '../core/workflow.js';
import { ExecutionContext } from '../core/execution.js';
import { Envelope, Intents } from '../core/envelope.js';
import { processValue } from '../expression/engine.js';
import { captureToolArgs, captureToolResult } from './lib/tool-envelope.js';
import { combineAbortSignals } from './lib/abort-utils.js';
import { collectorFetch, collectorUnreachableFailure, resolveCollectorRetry, type CollectorRetryOptions } from './lib/collector-client.js';
import type { EvidenceStore } from '../evidence/types.js';
// SSRF protection: reuse the same guard the `call` executor uses (blocks
// loopback, link-local/metadata, and RFC1918 unless allowlisted via
// QUOXFLOW_ALLOWED_PRIVATE). Without this, a workflow author (or anything
// that can write node config) could point browser:navigate/browser:objective
// at the screencap service's internal network and use it as an SSRF proxy —
// the `call` executor already blocks this path, but browser nodes forwarded
// resolvedConfig.url straight through with no check.
import { validateUrl } from './call.executor.js';

const DEFAULT_TIMEOUT_MS = 120000;
const OBJECTIVE_POLL_INTERVAL_MS = 3000;
const OBJECTIVE_MAX_WAIT_MS = 300000;

interface BrowserConfig {
  url?: string;
  action?: string;
  selector?: string;
  format?: string;
  fields?: Record<string, string>;
  full_page?: boolean;
  intent?: string;
  credential_id?: string;
  needs_login?: boolean;
  steps?: Array<{ action: string; description: string; params: Record<string, unknown>; needs_hitl?: boolean }>;
  session_id?: string;
  org_id?: string;
  timeout_ms?: number;
}

/** A browser node failure carrying its own error code (org missing, governance deny, approval hold). */
class BrowserNodeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const BODY_SNIPPET_MAX = 200;

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** The approval id of a call the collector held for a human, or '' when held without one, or null when not held. */
function heldApprovalId(status: number, r: unknown): string | null {
  const o = isObj(r) ? r : {};
  const approval = isObj(o._approval) ? o._approval : null;
  const id = o.approvalId ?? o.approval_id ?? approval?.id;
  if (typeof id === 'string' && id) return id;
  if (status === 202 || o.status === 'pending_approval' || o.status === 'held' || approval?.status === 'pending') return '';
  return null;
}

function resultErrorText(r: Record<string, unknown>): string {
  const e = r.error;
  if (typeof e === 'string' && e.trim()) return e.trim().slice(0, BODY_SNIPPET_MAX);
  if (isObj(e) && typeof e.message === 'string') return e.message.slice(0, BODY_SNIPPET_MAX);
  if (typeof r.message === 'string' && r.message.trim()) return r.message.trim().slice(0, BODY_SNIPPET_MAX);
  return 'no error text';
}

interface BrowserExecutorOptions {
  collectorUrl?: string;
  serviceKey?: string;
  retry?: Partial<CollectorRetryOptions>;
  evidenceStore?: EvidenceStore;
  inlineMaxBytes?: number;
  binaryMaxBytes?: number;
  /** Poll interval for browser:objective status (default 3000 ms). */
  objectivePollIntervalMs?: number;
}

/** The objective a collector browser_objective_* result carries, inside or outside the untrusted page boundary. */
function objectiveOf(r: unknown): Record<string, any> | null {
  if (!isObj(r)) return null;
  if (isObj(r.objective)) return r.objective;
  const fields = isObj(r.untrusted) && isObj(r.untrusted.fields) ? r.untrusted.fields : null;
  return fields && isObj(fields.objective) ? fields.objective : null;
}

/** Sleep that ends early (rejecting) when the run is cancelled. */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(t); reject(signal!.reason ?? new Error('aborted')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class BrowserExecutor implements NodeExecutor {
  readonly nodeTypes = [
    'browser:navigate',
    'browser:screenshot',
    'browser:extract',
    'browser:fill_form',
    'browser:objective',
  ];
  readonly hasExternalEffect = true;
  private collectorUrl: string;
  private serviceKey: string;
  private retryOpts: CollectorRetryOptions;
  private evidenceStore?: EvidenceStore;
  private inlineMaxBytes?: number;
  private binaryMaxBytes?: number;
  private objectivePollIntervalMs: number;

  constructor(options?: BrowserExecutorOptions) {
    // Same source as ToolCallExecutor: the collector's internal tool endpoint, service key auth.
    this.collectorUrl = options?.collectorUrl || process.env.COLLECTOR_URL || 'http://collector:9848';
    this.serviceKey = options?.serviceKey || process.env.INTERNAL_SERVICE_KEY || '';
    this.retryOpts = resolveCollectorRetry(options?.retry);
    this.evidenceStore = options?.evidenceStore;
    this.inlineMaxBytes = options?.inlineMaxBytes;
    this.binaryMaxBytes = options?.binaryMaxBytes;
    this.objectivePollIntervalMs = options?.objectivePollIntervalMs ?? OBJECTIVE_POLL_INTERVAL_MS;
  }

  /** AEE-FULL-P2: post-construction wiring for the singleton export (server.ts). */
  setEvidenceStore(store: EvidenceStore): void {
    this.evidenceStore = store;
  }

  async execute(node: Node, input: unknown, context: ExecutionContext): Promise<ExecutorResult> {
    const config = (node as any).config as BrowserConfig || {};
    const exprContext = context.createExpressionContext(node.id, input);
    const envelopes: Envelope[] = [];
    const factory = context.envelopes;

    // Resolve expressions in config
    const resolvedConfig: BrowserConfig = {};
    for (const [key, value] of Object.entries(config)) {
      if (typeof value === 'string') {
        resolvedConfig[key as keyof BrowserConfig] = processValue(value, exprContext) as any;
      } else {
        resolvedConfig[key as keyof BrowserConfig] = value as any;
      }
    }

    // BROWSERQ-S9: every browser node goes through the collector gate for the RUN's org only. A node
    // config org_id never picks the tenant (a trusted service caller names the org in the body).
    const runOrgId = context.orgId;
    const sessionId = resolvedConfig.session_id || `wf_${context.correlationId}_${node.id}`;
    const toolName = node.type; // e.g. 'browser:navigate', 'browser:screenshot'
    const startedAt = new Date().toISOString();

    // Build capture context for tool.* envelopes
    const captureCtx = {
      evidenceStore: this.evidenceStore,
      correlationId: context.correlationId,
      envelopeId: ulid(),
      workflowId: context.workflow.id,
      executionId: context.id,
      nodeId: node.id,
      orgId: context.orgId, // QF-MT WP5: the run's org
      caps: { inlineMaxBytes: this.inlineMaxBytes, binaryMaxBytes: this.binaryMaxBytes },
    };

    // Capture args and emit tool.invoked
    const invokedEnvelopeId = ulid();
    const argsCaptured = await captureToolArgs(
      { nodeType: node.type, config: resolvedConfig },
      { ...captureCtx, envelopeId: invokedEnvelopeId }
    );
    const invokedEnv = factory.event(
      'quox.flow.tool.invoked',
      context.correlationId,
      {
        nodeId: node.id,
        nodeName: node.name ?? node.id,
        nodeType: node.type,
        tool: toolName,
        args: argsCaptured.value,
        args_truncated: argsCaptured.truncated,
        args_size_bytes: argsCaptured.size_bytes,
        ...(argsCaptured.full_sha256 !== undefined ? { args_full_sha256: argsCaptured.full_sha256 } : {}),
        startedAt,
      }
    );
    envelopes.push(invokedEnv);

    // Emit start envelope (NODE.STARTED)
    const taskEnv = factory.task(
      'browser', Intents.NODE.STARTED, context.correlationId,
      { nodeId: node.id, nodeType: node.type, config: resolvedConfig },
    );
    envelopes.push(taskEnv);

    try {
      let result: unknown;

      switch (node.type as string) {
        case 'browser:navigate':
          if (resolvedConfig.url) await validateUrl(resolvedConfig.url);
          result = await this.executeAction('browser_navigate', {
            url: resolvedConfig.url,
            session_id: sessionId,
          }, runOrgId, context.cancellationSignal);
          break;

        case 'browser:screenshot':
          result = await this.executeAction('browser_screenshot', {
            full_page: resolvedConfig.full_page ?? true,
            session_id: sessionId,
          }, runOrgId, context.cancellationSignal);
          break;

        case 'browser:extract':
          result = await this.executeAction('browser_extract', {
            format: resolvedConfig.format || 'text',
            selector: resolvedConfig.selector,
            session_id: sessionId,
          }, runOrgId, context.cancellationSignal);
          break;

        case 'browser:fill_form':
          result = await this.executeAction('browser_fill_form', {
            fields: resolvedConfig.fields || {},
            submit: false,
            session_id: sessionId,
          }, runOrgId, context.cancellationSignal);
          break;

        case 'browser:objective':
          if (resolvedConfig.url) await validateUrl(resolvedConfig.url);
          result = await this.executeObjective(resolvedConfig, runOrgId, sessionId, context.cancellationSignal);
          break;

        default:
          throw new Error(`Unknown browser node type: ${node.type}`);
      }

      const durationMs = Date.now() - new Date(startedAt).getTime();

      // Capture result and emit tool.completed
      const completedEnvelopeId = ulid();
      const resultCaptured = await captureToolResult(result, { ...captureCtx, envelopeId: completedEnvelopeId });
      const toolCompletedEnv = factory.event(
        'quox.flow.tool.completed',
        context.correlationId,
        {
          nodeId: node.id,
          nodeName: node.name ?? node.id,
          nodeType: node.type,
          tool: toolName,
          toolSuccess: true,
          cost_usd_micro: 0,
          result: resultCaptured.value,
          result_truncated: resultCaptured.truncated,
          result_size_bytes: resultCaptured.size_bytes,
          result_type: resultCaptured.type,
          ...(resultCaptured.full_sha256 !== undefined ? { result_full_sha256: resultCaptured.full_sha256 } : {}),
          ...(resultCaptured.too_large ? { result_too_large: true } : {}),
          duration_ms: durationMs,
        }
      );
      envelopes.push(toolCompletedEnv);

      // Emit NODE.COMPLETED
      const resultEnv = factory.result(
        taskEnv, Intents.NODE.COMPLETED,
        { nodeId: node.id, output: result },
      );
      envelopes.push(resultEnv);

      return { success: true, output: result, envelopes };
    } catch (err: any) {
      const unreachable = collectorUnreachableFailure(err);
      const errorCode = unreachable ? 'COLLECTOR_UNREACHABLE' : err instanceof BrowserNodeError ? err.code : 'BROWSER_ERROR';
      // Emit tool.failed
      const toolFailedEnv = factory.event(
        'quox.flow.tool.failed',
        context.correlationId,
        {
          nodeId: node.id,
          nodeName: node.name ?? node.id,
          nodeType: node.type,
          tool: toolName,
          ...unreachable?.details,
          error_code: errorCode,
          error_message: err.message,
        }
      );
      envelopes.push(toolFailedEnv);

      const errorEnv = factory.error(taskEnv, Intents.NODE.FAILED, {
        code: errorCode,
        message: err.message,
        details: { nodeType: node.type },
      });
      envelopes.push(errorEnv);

      return {
        success: false,
        output: null,
        error: { code: errorCode, message: err.message, ...(unreachable ? { details: unreachable.details } : {}) },
        envelopes,
      };
    }
  }

  /**
   * Execute a single browser action through the collector tool gate, exactly as
   * ToolCallExecutor does: hat gate, approval gate, licence and receipts all apply.
   * No run org means no call: an org-less browser run is refused before anything runs.
   * A governance deny or an approval hold is a failed node, never a success.
   */
  private async executeAction(toolId: string, input: Record<string, unknown>, runOrgId: string | undefined, cancellationSignal?: AbortSignal): Promise<unknown> {
    if (!runOrgId) {
      throw new BrowserNodeError('BROWSER_ORG_REQUIRED', `${toolId} refused: the workflow run has no org, and browser actions never run org-less`);
    }
    const res = await collectorFetch(`${this.collectorUrl}/api/internal/tools/execute`, () => ({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Service-Key': this.serviceKey,
      },
      body: JSON.stringify({
        tool: toolId,
        input: { ...input, org_id: runOrgId },
        // browser-q is the agent the collector grants browser_* tools to; quoxflow holds none (agentTools.js), so the hat + RBAC gate judges the browser agent.
        agent_id: 'browser-q',
        org_id: runOrgId,
      }),
      signal: combineAbortSignals(AbortSignal.timeout(DEFAULT_TIMEOUT_MS), cancellationSignal),
    }), { retry: this.retryOpts, signal: cancellationSignal });

    const text = await res.text();
    let body: unknown = undefined;
    try { body = text ? JSON.parse(text) : undefined; } catch { body = undefined; }

    // Held first: the collector answers a require_approval hold with _governanceDenied + pending + approvalId.
    const held = heldApprovalId(res.status, body);
    if (held !== null) {
      throw new BrowserNodeError('BROWSER_APPROVAL_HELD', `${toolId} is held for approval${held ? ` (approval ${held})` : ''}; nothing ran`);
    }
    if (isObj(body) && body._governanceDenied) {
      throw new BrowserNodeError('BROWSER_GOVERNANCE_DENIED', `${toolId} denied by governance (${res.status}): ${resultErrorText(body)}`);
    }
    if (!res.ok) {
      throw new Error(`Collector ${toolId} failed (${res.status}): ${text.substring(0, BODY_SNIPPET_MAX)}`);
    }
    if (body === undefined) {
      throw new Error(`Collector ${toolId} returned a non-JSON body (${res.status}): ${text.substring(0, BODY_SNIPPET_MAX)}`);
    }
    if (isObj(body) && body.success === false) {
      throw new Error(`${toolId} failed: ${resultErrorText(body)}`);
    }
    return body;
  }

  /**
   * Execute a full browser objective through the collector's governed browser_objective_* tools,
   * then poll browser_objective_get until it settles, pauses (HITL), or the node timeout passes.
   * No steps: browser_objective_run (create + LLM plan + start, keeps credential_id / needs_login).
   * Explicit steps: browser_objective_create, browser_objective_plan, browser_objective_execute.
   * A run cancellation stops polling and asks the collector to cancel the objective (best effort).
   */
  private async executeObjective(config: BrowserConfig, runOrgId: string | undefined, sessionId: string, cancellationSignal?: AbortSignal): Promise<unknown> {
    const intent = config.intent || `Browser automation: ${config.url}`;
    let objectiveId: unknown;

    if (config.steps?.length) {
      const created = await this.executeAction('browser_objective_create', {
        url: config.url,
        intent,
        credential_id: config.credential_id || null,
        needs_login: config.needs_login || false,
      }, runOrgId, cancellationSignal);
      objectiveId = objectiveOf(created)?.id ?? (isObj(created) ? created.objective_id : undefined);
      if (typeof objectiveId !== 'string' || !objectiveId) throw new Error('browser_objective_create returned no objective id');
      await this.executeAction('browser_objective_plan', { objective_id: objectiveId, steps: config.steps }, runOrgId, cancellationSignal);
      await this.executeAction('browser_objective_execute', { objective_id: objectiveId, session_id: sessionId }, runOrgId, cancellationSignal);
    } else {
      const started = await this.executeAction('browser_objective_run', {
        url: config.url,
        intent,
        credential_id: config.credential_id || null,
        needs_login: config.needs_login || false,
      }, runOrgId, cancellationSignal);
      objectiveId = isObj(started) ? (started.objective_id ?? objectiveOf(started)?.id) : undefined;
      if (typeof objectiveId !== 'string' || !objectiveId) throw new Error('browser_objective_run returned no objective id');
    }
    const id = objectiveId;

    // Poll for completion
    const deadline = Date.now() + (config.timeout_ms || OBJECTIVE_MAX_WAIT_MS);
    let status = 'running';
    let finalObjective: any = null;

    try {
      while (Date.now() < deadline && (status === 'running' || status === 'planned')) {
        await abortableSleep(this.objectivePollIntervalMs, cancellationSignal);
        const got = await this.executeAction('browser_objective_get', { objective_id: id }, runOrgId, cancellationSignal);
        finalObjective = objectiveOf(got) || finalObjective;
        status = finalObjective?.status || 'unknown';
        if (status === 'paused') break; // HITL gate
      }
    } catch (err) {
      if (cancellationSignal?.aborted) {
        // The objective runs on in the background; stop it through the same governed gate.
        await this.executeAction('browser_objective_cancel', { objective_id: id }, runOrgId).catch(() => undefined);
        throw new Error(`browser:objective ${id} cancelled with the run; a collector cancel was requested`);
      }
      throw err;
    }

    return {
      objective_id: id,
      status,
      completed: status === 'completed',
      paused: status === 'paused',
      steps_completed: finalObjective?.steps?.filter((s: any) => s.status === 'completed').length || 0,
      total_steps: finalObjective?.steps?.length || 0,
      results: finalObjective?.results || null,
    };
  }

  validate(node: Node): { valid: boolean; errors?: string[] } {
    const config = (node as any).config as BrowserConfig || {};
    const errors: string[] = [];

    const nodeType = node.type as string;
    if (nodeType === 'browser:navigate' && !config.url) {
      errors.push('browser:navigate requires a url');
    }
    if (nodeType === 'browser:objective' && !config.url && !config.intent) {
      errors.push('browser:objective requires url or intent');
    }
    if (nodeType === 'browser:fill_form' && (!config.fields || Object.keys(config.fields).length === 0)) {
      errors.push('browser:fill_form requires fields');
    }

    return { valid: errors.length === 0, errors: errors.length > 0 ? errors : undefined };
  }
}

export const browserExecutor = new BrowserExecutor();
