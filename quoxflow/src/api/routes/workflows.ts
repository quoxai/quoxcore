/**
 * Workflow Routes
 *
 * CRUD operations for workflow management.
 */

import { Hono } from 'hono';
import { AppEnv } from '../types.js';
import { z } from 'zod';
import { WorkflowSchema, Workflow } from '../../core/workflow.js';
import { validateBody, validateQuery, validateParams, IdParamSchema, PaginationQuerySchema } from '../middleware/validation.js';
import { NotFoundError, ValidationError, ErrorCodes } from '../middleware/error-handler.js';
import { requireOrgScope } from '../middleware/org-scope.js';
import { WorkflowStore, StoredWorkflow } from '../stores/workflow-store.js';
import { ExecutionStore } from '../stores/execution-store.js';
import { EnvelopeStore } from '../../store/envelope-store.js';
import { ExecutorRegistry } from '../../executors/executor.interface.js';
import { ScheduleExecutor, validateScheduleConfig } from '../../executors/schedule.executor.js';
import { findTemplateReferenceProblems } from '../../expression/template.js';
import { EventBus } from '../../events/event-bus.js';
import type { WebhookRegistry } from './webhook-triggers.js';
import { WorkflowService } from '../services/workflow-service.js';
import { activateWorkflow } from '../../runtime/trigger-bootstrap.js';
import { envelopes, Intents } from '../../core/envelope.js';
import { BudgetEvaluator } from '../../budget/budget-evaluator.js';
import { BudgetScopeContext } from '../../pipeline/control-pipeline.js';
import { PolicyEvaluator } from '../../policy/evaluator.js';
import type { ApprovalEngine } from '../../approval/index.js';
import type { ReplayOnlyResolveParams } from '../../store/replay-only-flags-store.js';

// Request schemas
const ListWorkflowsQuerySchema = PaginationQuerySchema.extend({
  active: z
    .enum(['true', 'false'])
    .optional()
    .transform(v => (v === undefined ? undefined : v === 'true')),
});

const ImportN8nSchema = z.object({
  workflow: z.unknown(),
  options: z
    .object({
      generateIds: z.boolean().optional(),
      includePositions: z.boolean().optional(),
      // QUOXON (owner decision 2026-11-05): an imported workflow is stored inactive unless this is true.
      activate: z.boolean().optional(),
    })
    .optional(),
});

/**
 * QUOXON (owner decision 2026-11-05, "opt-in yes"): creating a workflow does NOT arm its schedule or trigger.
 * `activate: true` on the create body is the explicit opt-in that registers its triggers at once; without it the
 * workflow is stored inactive (the startup bootstrap only arms active rows) and is armed later by
 * POST /api/workflows/:id/activate. `activate` is a request option and is never stored in the definition.
 */
const CreateWorkflowSchema = WorkflowSchema.extend({
  activate: z.boolean().optional(),
});

const ImportObjectiveSchema = z.object({
  template: z.object({
    title: z.string(),
    description: z.string().optional(),
    max_tokens: z.number().optional(),
    max_tool_calls: z.number().optional(),
    max_duration_ms: z.number().optional(),
    team_id: z.string().nullable().optional(),
    checkpoint_after_each_task: z.boolean().optional(),
    require_approval_before_start: z.boolean().optional(),
    tasks: z.array(z.object({
      title: z.string(),
      agent_id: z.string(),
      prompt: z.string(),
      sequence_num: z.number(),
      depends_on_indices: z.array(z.number()),
      output_schema: z.string().nullable().optional(),
    })).min(1, 'Must contain at least one task'),
    variables: z.array(z.object({
      name: z.string(),
      type: z.string(),
      defaultValue: z.string(),
      label: z.string(),
    })).optional(),
  }),
  schedule: z.object({
    cron: z.string(),
    timezone: z.string().optional(),
  }).optional(),
  options: z.object({
    activate: z.boolean().optional(),
    includeApprovalGate: z.boolean().optional(),
  }).optional(),
});

// Response helpers
function success<T>(c: { json: (data: unknown, status?: number) => Response; get: (key: string) => unknown }, data: T, status = 200) {
  return c.json(
    {
      success: true,
      data,
      meta: {
        requestId: c.get('correlationId'),
        timestamp: new Date().toISOString(),
      },
    },
    status
  );
}

function paginated<T>(
  c: { json: (data: unknown, status?: number) => Response; get: (key: string) => unknown },
  data: T[],
  pagination: { total: number; limit: number; offset: number }
) {
  return c.json({
    success: true,
    data,
    pagination: {
      ...pagination,
      hasMore: pagination.offset + data.length < pagination.total,
    },
    meta: {
      requestId: c.get('correlationId'),
      timestamp: new Date().toISOString(),
    },
  });
}

/**
 * #1172: refuse to store a schedule trigger that could never fire: no pattern at all (neither
 * expression nor the cron alias activation also reads), or an unparseable one. Chat create_workflow, the CLI and the dashboard all write through here.
 */
function assertSchedulesFire(nodes: unknown): void {
  if (!Array.isArray(nodes)) return;
  const problems: Array<{ path: string; message: string }> = [];
  for (const n of nodes as Array<{ id?: string; type?: string; config?: unknown }>) {
    if (!n || n.type !== 'trigger:schedule') continue;
    const r = validateScheduleConfig(n.config);
    if (!r.valid) for (const message of r.errors || []) problems.push({ path: `nodes.${n.id ?? '?'}`, message });
  }
  if (problems.length) {
    throw new ValidationError(`Schedule trigger would never fire: ${problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`, { errors: problems });
  }
}


/**
 * #1190: the engine is the one workflow store, so it owns the step-type check the auth store used to make.
 * A node type no executor handles can never run; refuse it on create and update, naming the valid types.
 * Read at request time, so executors registered after startup (approval:gate, human:task, ...) count.
 */
const HTTP_GUESS_RE = /http|fetch|request|curl|url|web|get|ping|check/i;

function assertKnownNodeTypes(nodes: unknown, executors?: ExecutorRegistry): void {
  if (!executors || !Array.isArray(nodes)) return;
  const unknown = (nodes as Array<{ id?: string; type?: unknown }>)
    .filter((n) => n && typeof n.type === 'string' && !executors.has(n.type))
    .map((n) => ({ path: `nodes.${n.id ?? '?'}`, type: n.type as string }));
  if (unknown.length) {
    const valid = executors.getRegisteredTypes().sort();
    // QUOXON ev_mw2xvgfj_b1bcf2: a guessed HTTP step type got the bare list and the author then doubted any step could
    // make an HTTP request. Only for an HTTP-looking guess (keeps the message short otherwise): name the call step.
    const httpGuess = executors.has('call') && unknown.some((u) => HTTP_GUESS_RE.test(u.type));
    const httpHint = httpGuess ? ' HTTP request: "call" (output.status = status code).' : '';
    throw new ValidationError(
      `Unknown node type${unknown.length > 1 ? 's' : ''}: ${unknown.map((u) => `${u.path} "${u.type}"`).join(', ')}. No executor runs ${unknown.length > 1 ? 'them' : 'it'}.${httpHint} Valid types: ${valid.join(', ')}`,
      { unknown, valid_node_types: valid },
    );
  }
}

/**
 * quox#1540: the workflow's REAL trigger state after a create or update, so a caller (chat) reports it instead of
 * guessing. `active` is the stored flag; `schedules` are the registrations the live scheduler holds for this workflow
 * in this org (expression, timezone, next run); `stale` is true when a saved schedule expression differs from the one
 * the running trigger uses (update does not re-arm: deactivate then activate picks up the new graph).
 */
export interface TriggerState {
  active: boolean;
  armed: boolean;
  next_run_at: string | null;
  schedules: Array<{ node_id: string; expression: string; saved_expression: string | null; timezone: string; state: 'active' | 'paused'; next_run_at: string | null }>;
  stale: boolean;
  scheduler: 'quoxflow' | 'not_owned';
}

export function describeTriggerState(stored: StoredWorkflow, orgId: string, scheduleExecutor?: ScheduleExecutor): TriggerState {
  const savedExpr = new Map<string, string>();
  for (const n of stored.definition.nodes || []) {
    if (n.type === 'trigger:schedule') {
      const cfg = (n.config || {}) as { expression?: string; cron?: string };
      savedExpr.set(n.id, String(cfg.expression || cfg.cron || ''));
    }
  }
  const owned = process.env.QUOXFLOW_OWN_SCHEDULER === 'true' && !!scheduleExecutor;
  const regs = owned
    ? scheduleExecutor!.getActiveSchedules().filter(s => s.workflowId === stored.id && s.orgId === orgId)
    : [];
  const schedules = regs.map(s => ({
    node_id: s.nodeId,
    expression: s.expression,
    saved_expression: savedExpr.has(s.nodeId) ? savedExpr.get(s.nodeId)! : null,
    timezone: s.timezone,
    state: (s.active ? 'active' : 'paused') as 'active' | 'paused',
    next_run_at: s.nextRun ? s.nextRun.toISOString() : null,
  }));
  const nexts = schedules.map(s => s.next_run_at).filter((x): x is string => !!x).sort();
  const hasLiveTrigger = schedules.some(s => s.state === 'active') ||
    (stored.active && (stored.definition.nodes || []).some(n => n.type === 'trigger:webhook' || n.type === 'trigger:event'));
  return {
    active: stored.active,
    armed: stored.active && hasLiveTrigger,
    next_run_at: nexts[0] ?? null,
    schedules,
    stale: schedules.some(s => s.saved_expression !== null && s.saved_expression !== s.expression) ||
      [...savedExpr.keys()].some(id => stored.active && owned && !regs.some(r => r.nodeId === id)),
    scheduler: owned ? 'quoxflow' : 'not_owned',
  };
}

/**
 * QUOXON (SEER automation journey): refuse a template reference that can never resolve (unknown node,
 * a call output field that does not exist), naming the field path and the expression. Runtime still
 * fails the step for anything only provable at run time (TEMPLATE_UNRESOLVED).
 */
function assertTemplateRefs(nodes: unknown): void {
  const problems = findTemplateReferenceProblems(nodes);
  if (problems.length) {
    throw new ValidationError(
      `Unresolvable reference${problems.length > 1 ? 's' : ''}: ${problems.map((p) => p.message).join('; ')}. ` +
        'Read an earlier step as {{<nodeId>.output.<field>}} (a call step: output.status, statusText, headers, data) or the previous step as ${input.<field>}.',
      { errors: problems },
    );
  }
}

export function createWorkflowRoutes(deps: {
  workflowStore: WorkflowStore;
  workflowService: WorkflowService;
  // Optional trigger deps — when provided, triggers auto-register on workflow creation
  executionStore?: ExecutionStore;
  envelopeStore?: EnvelopeStore;
  executors?: ExecutorRegistry;
  scheduleExecutor?: ScheduleExecutor;
  eventBus?: EventBus;
  webhookRegistry?: WebhookRegistry;
  // R5.high-2: evaluators must flow into auto-activate so triggered executions are gated.
  budgetEvaluator?: BudgetEvaluator;
  budgetScopeResolver?: (workflowId: string, orgId?: string) => BudgetScopeContext | null;
  policyEvaluator?: PolicyEvaluator;
  // REPLAY-ONLY .A-1a: must flow into auto-activate so triggered executions
  // resolve context.effectiveReplayOnly.
  replayOnlyResolver?: (params: ReplayOnlyResolveParams) => Promise<boolean>;
  approvalEngine?: ApprovalEngine;
}) {
  const app = new Hono<AppEnv>();

  // POST /api/workflows - Create workflow
  app.post('/', validateBody(CreateWorkflowSchema), async c => {
    const orgId = requireOrgScope(c);
    const { activate, ...workflow } = c.get('validatedBody') as z.infer<typeof CreateWorkflowSchema>;
    const wantsArmed = activate === true;
    assertKnownNodeTypes(workflow.nodes, deps.executors);
    assertSchedulesFire(workflow.nodes);
    assertTemplateRefs(workflow.nodes);
    const stored = await deps.workflowStore.save(workflow as Workflow, { orgId, active: wantsArmed });

    // QF-MT WP3: null means this id already exists under a different org —
    // the write is rejected (never reassigns ownership). 404 hides row
    // existence, matching the by-id read/update/delete convention.
    if (!stored) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${workflow.id} not found`);
    }

    // Register triggers only on the explicit opt-in (owner decision 2026-11-05). An upsert of an existing row keeps
    // its own active flag, so a re-save of an already-armed workflow is not disarmed here.
    const hasTriggers = stored.definition.nodes.some(n => n.type.startsWith('trigger:'));
    if (wantsArmed && hasTriggers && deps.scheduleExecutor && deps.eventBus && deps.executionStore && deps.envelopeStore && deps.executors) {
      try {
        const result = await activateWorkflow({
          workflowId: stored.id,
          scope: orgId,
          workflowStore: deps.workflowStore,
          executionStore: deps.executionStore,
          envelopeStore: deps.envelopeStore,
          scheduleExecutor: deps.scheduleExecutor,
          eventBus: deps.eventBus,
          executors: deps.executors,
          // R5.high-2: budget + policy evaluators must reach trigger callbacks.
          budgetEvaluator: deps.budgetEvaluator,
          budgetScopeResolver: deps.budgetScopeResolver,
          policyEvaluator: deps.policyEvaluator,
          // REPLAY-ONLY .A-1a: same wiring for auto-activated trigger callbacks.
          replayOnlyResolver: deps.replayOnlyResolver,
          approvalEngine: deps.approvalEngine,
        });
        console.log(`[Workflows] Activated triggers on create (opt-in) for ${stored.id}: ${result.triggersRegistered} triggers`);
      } catch (err) {
        console.error(`[Workflows] Activate on create failed for ${stored.id}:`, err instanceof Error ? err.message : err);
      }
    }

    // quox#1540: answer with the state AFTER arming (stored was read before activateWorkflow ran).
    const fresh = (await deps.workflowStore.get(stored.id, orgId)) || stored;
    return success(c, { ...fresh, trigger_state: describeTriggerState(fresh, orgId, deps.scheduleExecutor) }, 201);
  });

  // GET /api/workflows - List workflows
  app.get('/', validateQuery(ListWorkflowsQuerySchema), async c => {
    const orgId = requireOrgScope(c);
    const { limit, offset, active } = c.get('validatedQuery') as z.infer<typeof ListWorkflowsQuerySchema>;
    const workflows = await deps.workflowStore.list(orgId, { limit, offset, active });
    const total = await deps.workflowStore.count(orgId, { active });
    return paginated(c, workflows, { total, limit, offset });
  });

  // GET /api/workflows/count — QSKL-AP-1: per-agent workflow count
  // Mounted before /:id to prevent 'count' being captured as a workflow ID.
  app.get('/count', async c => {
    const orgId = requireOrgScope(c);
    const agentId = c.req.query('agentId');
    const activeRaw = c.req.query('active');
    const active = activeRaw === 'true' ? true : activeRaw === 'false' ? false : undefined;
    const count = await deps.workflowStore.count(orgId, { active, agentId });
    return success(c, { count });
  });

  // POST /api/workflows/import-n8n - Import n8n workflow
  // Note: This must come before /:id to avoid matching 'import-n8n' as an ID
  app.post('/import-n8n', validateBody(ImportN8nSchema), async c => {
    const orgId = requireOrgScope(c);
    const { workflow: n8nWorkflow, options } = c.get('validatedBody') as z.infer<typeof ImportN8nSchema>;

    const result = await deps.workflowService.importN8n(n8nWorkflow, options);

    if (!result.success) {
      return c.json(
        {
          success: false,
          error: {
            code: ErrorCodes.IMPORT_ERROR,
            message: 'Failed to import n8n workflow',
            details: result.errors,
            requestId: c.get('correlationId'),
          },
          warnings: result.warnings,
          nodeMapping: result.nodeMapping,
        },
        400
      );
    }

    // Save the converted workflow: inactive unless the caller opted in (owner decision 2026-11-05).
    const wantsArmed = options?.activate === true;
    const stored = await deps.workflowStore.save(result.workflow!, { orgId, active: wantsArmed });

    // QF-MT WP3: see POST / above — cross-org id reuse rejected, 404 hides existence.
    if (!stored) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${result.workflow!.id} not found`);
    }

    let activated = false;
    let triggersRegistered = 0;
    if (wantsArmed && deps.executionStore && deps.envelopeStore && deps.executors && deps.scheduleExecutor && deps.eventBus) {
      const activationResult = await activateWorkflow({
        workflowStore: deps.workflowStore,
        scope: orgId,
        executionStore: deps.executionStore,
        envelopeStore: deps.envelopeStore,
        executors: deps.executors,
        scheduleExecutor: deps.scheduleExecutor,
        eventBus: deps.eventBus,
        workflowId: stored.id,
        budgetEvaluator: deps.budgetEvaluator,
        budgetScopeResolver: deps.budgetScopeResolver,
        policyEvaluator: deps.policyEvaluator,
        replayOnlyResolver: deps.replayOnlyResolver,
        approvalEngine: deps.approvalEngine,
      });
      activated = activationResult.success;
      triggersRegistered = activationResult.triggersRegistered;
    }
    const fresh = (await deps.workflowStore.get(stored.id, orgId)) || stored;

    return success(
      c,
      {
        workflow: fresh,
        warnings: result.warnings,
        nodeMapping: result.nodeMapping,
        activated,
        triggersRegistered,
      },
      201
    );
  });

  // POST /api/workflows/import-objective - Import objective template
  // Note: This must come before /:id to avoid matching as an ID
  app.post('/import-objective', validateBody(ImportObjectiveSchema), async c => {
    const orgId = requireOrgScope(c);
    const { template, schedule, options: importOptions } = c.get('validatedBody') as z.infer<typeof ImportObjectiveSchema>;

    const result = await deps.workflowService.importObjectiveTemplate(template, {
      schedule,
      includeApprovalGate: importOptions?.includeApprovalGate,
    });

    if (!result.success) {
      return c.json(
        {
          success: false,
          error: {
            code: ErrorCodes.IMPORT_ERROR,
            message: 'Failed to convert objective template',
            requestId: c.get('correlationId'),
          },
          warnings: result.warnings,
          nodeMapping: result.nodeMapping,
        },
        400
      );
    }

    // Save the converted workflow: inactive unless options.activate (owner decision 2026-11-05), so the startup
    // bootstrap never arms an import nobody asked to switch on.
    const stored = await deps.workflowStore.save(result.workflow, { orgId, active: importOptions?.activate === true });

    // QF-MT WP3: see POST / above — cross-org id reuse rejected, 404 hides existence.
    if (!stored) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${result.workflow.id} not found`);
    }

    // Optionally activate (register triggers)
    let activated = false;
    let triggersRegistered = 0;
    if (importOptions?.activate && deps.executionStore && deps.envelopeStore && deps.executors && deps.scheduleExecutor && deps.eventBus) {
      const activationResult = await activateWorkflow({
        workflowStore: deps.workflowStore,
        scope: orgId,
        executionStore: deps.executionStore,
        envelopeStore: deps.envelopeStore,
        executors: deps.executors,
        scheduleExecutor: deps.scheduleExecutor,
        eventBus: deps.eventBus,
        workflowId: stored.id,
        // R5.high-2: budget + policy evaluators must reach trigger callbacks.
        budgetEvaluator: deps.budgetEvaluator,
        budgetScopeResolver: deps.budgetScopeResolver,
        policyEvaluator: deps.policyEvaluator,
        // REPLAY-ONLY .A-1a: same wiring for import-activated trigger callbacks.
        replayOnlyResolver: deps.replayOnlyResolver,
        approvalEngine: deps.approvalEngine,
      });
      activated = activationResult.success;
      triggersRegistered = activationResult.triggersRegistered;
    }

    return success(
      c,
      {
        workflow: stored,
        warnings: result.warnings,
        nodeMapping: result.nodeMapping,
        activated,
        triggersRegistered,
      },
      201
    );
  });

  // GET /api/workflows/:id - Get workflow by ID
  app.get('/:id', validateParams(IdParamSchema), async c => {
    const { id } = c.get('validatedParams') as z.infer<typeof IdParamSchema>;
    const orgId = requireOrgScope(c);
    const workflow = await deps.workflowStore.get(id, orgId);

    if (!workflow) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${id} not found`);
    }

    return success(c, workflow);
  });

  // PUT /api/workflows/:id - Update workflow (metadata + definition)
  app.put('/:id', validateParams(IdParamSchema), async c => {
    const { id } = c.get('validatedParams') as z.infer<typeof IdParamSchema>;
    const orgId = requireOrgScope(c);
    const existing = await deps.workflowStore.get(id, orgId);

    if (!existing) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${id} not found`);
    }

    const body = await c.req.json();
    const updates: Partial<Workflow> = {};
    if (body.name !== undefined) updates.name = body.name;
    if (body.description !== undefined) updates.description = body.description;
    if (body.notes !== undefined) updates.notes = body.notes;

    // Definition updates: WEAVER's wb_emit and the dashboard's "Save" both
    // need this. Accept the full definition shape OR top-level
    // nodes/edges/variables/metadata so callers don't have to wrap. The
    // store's update() merges, so we hand it the canonical Workflow keys.
    if (body.definition !== undefined && body.definition !== null) {
      const def = body.definition as Partial<Workflow>;
      if (def.nodes !== undefined) updates.nodes = def.nodes;
      if (def.edges !== undefined) updates.edges = def.edges;
      if (def.variables !== undefined) updates.variables = def.variables;
      if (def.metadata !== undefined) {
        updates.metadata = { ...(existing.metadata || {}), ...def.metadata };
      }
    }
    if (body.nodes !== undefined) updates.nodes = body.nodes;
    if (body.edges !== undefined) updates.edges = body.edges;
    if (body.variables !== undefined) updates.variables = body.variables;

    const mergedMeta = { ...(existing.metadata || {}), ...(body.metadata || {}) };
    if (body.tags !== undefined) mergedMeta.tags = body.tags;
    if (body.metadata !== undefined || body.tags !== undefined) {
      updates.metadata = updates.metadata
        ? { ...updates.metadata, ...mergedMeta }
        : mergedMeta;
    }

    assertKnownNodeTypes(updates.nodes, deps.executors);
    assertSchedulesFire(updates.nodes);
    assertTemplateRefs(updates.nodes);
    const updated = await deps.workflowStore.update(id, orgId, updates);
    if (!updated) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${id} not found`);
    }
    return success(c, { ...updated, trigger_state: describeTriggerState(updated, orgId, deps.scheduleExecutor) });
  });

  // POST /api/workflows/:id/validate - Validate workflow
  app.post('/:id/validate', validateParams(IdParamSchema), async c => {
    const { id } = c.get('validatedParams') as z.infer<typeof IdParamSchema>;
    const orgId = requireOrgScope(c);
    const workflow = await deps.workflowStore.get(id, orgId);

    if (!workflow) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${id} not found`);
    }

    const validation = await deps.workflowService.validate(workflow.definition);
    return success(c, validation);
  });

  // DELETE /api/workflows/:id - Delete workflow
  app.delete('/:id', validateParams(IdParamSchema), async c => {
    const { id } = c.get('validatedParams') as z.infer<typeof IdParamSchema>;
    const orgId = requireOrgScope(c);
    const deleted = await deps.workflowStore.delete(id, orgId);

    if (!deleted) {
      throw new NotFoundError(ErrorCodes.WORKFLOW_NOT_FOUND, `Workflow ${id} not found`);
    }

    // A deleted workflow must not keep firing: unregister its live triggers. Only after the org-scoped
    // delete succeeded, so a caller can never unregister another org's workflow by id. (Found 2026-10-17:
    // deleted workflows kept their cron registration until the engine restarted.)
    try {
      deps.scheduleExecutor?.unregisterWorkflow(id);
      deps.eventBus?.unsubscribeWorkflow(id);
      deps.webhookRegistry?.unregisterWorkflow(id);
    } catch (err) {
      console.error(`[Workflows] Trigger cleanup after delete failed for ${id}:`, err instanceof Error ? err.message : err);
    }

    // AEE audit envelope
    try {
      if (deps.envelopeStore) await deps.envelopeStore.append(envelopes.event(Intents.LIFECYCLE.DELETED, c.get('correlationId'), { workflowId: id }), orgId);
    } catch { /* fire-and-forget */ }

    return success(c, { deleted: true });
  });

  return app;
}
