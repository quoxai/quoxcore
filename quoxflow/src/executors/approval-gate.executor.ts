/**
 * Approval Gate Executor
 *
 * Handles approval:gate nodes that pause workflow execution
 * pending human approval. Creates an ApprovalRequest via the
 * approval engine, then signals the pipeline to pause.
 *
 * Node type: approval:gate
 * Config:
 *   - approvers: string[] — who can approve (emails, groups, or '*' for anyone)
 *   - message: string — human-readable description of what's being approved
 *   - timeout_ms: number — optional timeout (default: engine default, 24h)
 *   - subject: QUOXPROPOSALS-P1 proposal revision subject { type:'proposal_revision', proposal_id,
 *     revision, round, action_hash }. With a subject, approvers must be ABSENT: nobody in QuoxFlow
 *     decides the gate, the collector's proposals decide() does. The gate is created first (claiming
 *     the round: one gate per org + proposal + revision + round), then the collector is read; a
 *     proposal no longer pending, or whose revision / round / action_hash moved, cancels the gate and
 *     fails the node proposal_subject_stale. The revision's action must carry action.quoxflow =
 *     { workflow_id, execution_id? } naming this workflow (and run), else proposal_subject_unbound.
 *     The run org is context.orgId only. The gate expiry is clamped to the revision's expires_at.
 */

import { NodeExecutor, ExecutorResult } from './executor.interface.js';
import { Node } from '../core/workflow.js';
import { ExecutionContext } from '../core/execution.js';
import { Envelope, Intents } from '../core/envelope.js';
import { ApprovalEngine, ApprovalSubjectSchema, ApprovalSubjectConflictError, type ApprovalSubject } from '../approval/index.js';
import { proposalBindingProblem, type ProposalsReader } from './lib/proposals-reader.js';
import { collectorUnreachableFailure } from './lib/collector-client.js';

interface ApprovalGateConfig {
  approvers: string[];
  message?: string;
  timeout_ms?: number;
  subject?: unknown;
}

export class ApprovalGateExecutor implements NodeExecutor {
  readonly nodeTypes = ['approval:gate'];
  private approvalEngine: ApprovalEngine;
  private proposalsReader?: ProposalsReader;

  constructor(options: { approvalEngine: ApprovalEngine; proposalsReader?: ProposalsReader }) {
    this.approvalEngine = options.approvalEngine;
    this.proposalsReader = options.proposalsReader;
  }

  async execute(
    node: Node,
    input: unknown,
    context: ExecutionContext
  ): Promise<ExecutorResult> {
    const config = node.config as unknown as ApprovalGateConfig;
    if (config.subject !== undefined) {
      return this.executeSubjectGate(node, input, context, config);
    }
    const factory = context.envelopes;
    const emitted: Envelope[] = [];

    // Create the approval request
    const approval = await this.approvalEngine.createApproval({
      correlationId: context.correlationId,
      workflowId: context.workflow.id,
      workflowName: context.workflow?.name,
      executionId: context.id,
      nodeId: node.id,
      trigger: {
        policyId: 'workflow',
        ruleId: node.id,
        condition: config.message || `Approval required at node ${node.name ?? node.id}`,
      },
      approvers: config.approvers,
      timeoutMs: config.timeout_ms,
      metadata: {
        message: config.message,
        nodeName: node.name ?? node.id,
        pipelineInput: input,
        // P8.F HITL-ORGID-PLUMB: prefer first-class context.orgId (set at execution time),
        // then fall back to variables/input/config for legacy compatibility.
        orgId: context.orgId
          || context.getVariables()?.orgId
          || (input as Record<string, unknown>)?.orgId
          || (config as unknown as Record<string, unknown>)?.orgId,
      },
    });

    // Emit approval requested envelope
    const approvalEnv = factory.event(
      Intents.APPROVAL.REQUESTED,
      context.correlationId,
      {
        nodeId: node.id,
        nodeName: node.name ?? node.id,
        approvalId: approval.id,
        approvers: config.approvers,
        message: config.message,
        expiresAt: approval.expiresAt,
      }
    );
    emitted.push(approvalEnv);

    return {
      success: true,
      output: {
        approvalId: approval.id,
        status: 'pending',
        approvers: config.approvers,
        message: config.message,
        expiresAt: approval.expiresAt,
      },
      envelopes: emitted,
      paused: true,
      pauseReason: config.message || 'Awaiting human approval',
      metadata: {
        approvalId: approval.id,
        pausedNodeId: node.id,
      },
    };
  }

  /**
   * QUOXPROPOSALS-P1: a gate decided by the collector's proposals decide(), never by a QuoxFlow approver.
   */
  private async executeSubjectGate(
    node: Node,
    input: unknown,
    context: ExecutionContext,
    config: ApprovalGateConfig
  ): Promise<ExecutorResult> {
    const fail = (code: string, message: string, details?: unknown): ExecutorResult => ({
      success: false,
      output: null,
      error: { code, message, ...(details !== undefined ? { details } : {}) },
      envelopes: [],
    });

    const problems = this.subjectConfigErrors(config);
    if (problems.length > 0) return fail('VALIDATION_ERROR', problems.join('; '));
    const subject = ApprovalSubjectSchema.parse(config.subject) as ApprovalSubject;

    // VULCAN FIND 2: the run's own org only. A trigger payload or variable orgId never stands in for it.
    const orgId = context.orgId;
    if (!this.proposalsReader || typeof orgId !== 'string' || !orgId) {
      return fail(
        'proposal_subject_unverifiable',
        !this.proposalsReader
          ? 'No collector proposals reader is configured, so a proposal gate cannot be verified'
          : 'A proposal gate needs the run org to read the proposal from the collector'
      );
    }

    // 1. Create the gate first: it claims the round (one gate per org + proposal + revision + round).
    let approval;
    try {
      approval = await this.approvalEngine.createApproval({
        correlationId: context.correlationId,
        workflowId: context.workflow.id,
        workflowName: context.workflow?.name,
        executionId: context.id,
        nodeId: node.id,
        trigger: {
          policyId: 'proposal',
          ruleId: node.id,
          condition: config.message || `Proposal ${subject.proposal_id} revision ${subject.revision} round ${subject.round}`,
        },
        approvers: [],
        timeoutMs: config.timeout_ms,
        subject,
        metadata: {
          message: config.message,
          nodeName: node.name ?? node.id,
          pipelineInput: input,
          orgId,
          // the human-facing item is the proposal itself (the collector surface), never a QuoxFlow inbox twin
          suppress_inbox: true,
        },
      });
    } catch (err) {
      if (err instanceof ApprovalSubjectConflictError) return fail(err.code, err.message);
      throw err;
    }

    // 2. Read the collector. Anything but the exact pending revision/round/action cancels the gate.
    const cancelGate = async () => {
      try { await this.approvalEngine.cancel(approval.id, orgId); } catch { /* already not pending */ }
    };
    let view;
    try {
      view = await this.proposalsReader.getProposal(orgId, subject.proposal_id);
    } catch (err) {
      await cancelGate();
      const unreachable = collectorUnreachableFailure(err);
      if (unreachable) return fail(unreachable.code, unreachable.message, unreachable.details);
      return fail('proposal_subject_unverifiable', `Could not read proposal ${subject.proposal_id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const state = view ? (view.effective_state ?? view.state) : null;
    if (!view || view.state !== 'pending' || state !== 'pending'
      || view.current_revision !== subject.revision || view.current_round !== subject.round
      || view.action_hash !== subject.action_hash) {
      await cancelGate();
      return fail(
        'proposal_subject_stale',
        `Proposal ${subject.proposal_id} is not pending at revision ${subject.revision} round ${subject.round} with the expected action`,
        { current: view ? { state, revision: view.current_revision, round: view.current_round, action_hash: view.action_hash } : null }
      );
    }

    // VULCAN FIND 1: the proposal must name THIS workflow (and this run, when it names one).
    const unbound = proposalBindingProblem(view.action, context.workflow.id, context.id);
    if (unbound) {
      await cancelGate();
      return fail('proposal_subject_unbound', `Proposal ${subject.proposal_id} is not bound to this run: ${unbound}`);
    }

    // 3. Never outlive the revision: clamp the gate expiry to its expires_at when that is earlier.
    let expiresAt = approval.expiresAt;
    if (typeof view.expires_at === 'number' && view.expires_at < new Date(expiresAt).getTime()) {
      expiresAt = (await this.approvalEngine.clampExpiry(approval.id, new Date(view.expires_at).toISOString())).expiresAt;
    }

    const approvalEnv = context.envelopes.event(
      Intents.APPROVAL.REQUESTED,
      context.correlationId,
      {
        nodeId: node.id,
        nodeName: node.name ?? node.id,
        approvalId: approval.id,
        approvers: [],
        subject,
        message: config.message,
        expiresAt,
      }
    );

    return {
      success: true,
      output: {
        approvalId: approval.id,
        status: 'pending',
        approvers: [],
        subject,
        message: config.message,
        expiresAt,
      },
      envelopes: [approvalEnv],
      paused: true,
      pauseReason: config.message || `Awaiting the proposal decision for ${subject.proposal_id}`,
      metadata: {
        approvalId: approval.id,
        pausedNodeId: node.id,
      },
    };
  }

  private subjectConfigErrors(config: ApprovalGateConfig): string[] {
    const errors: string[] = [];
    if (config.approvers !== undefined) {
      errors.push('approvers must be absent when subject is set: the proposals decision authority decides a proposal gate');
    }
    const parsed = ApprovalSubjectSchema.safeParse(config.subject);
    if (!parsed.success) {
      errors.push(`subject is invalid: ${parsed.error.issues.map(i => `${i.path.join('.') || 'subject'}: ${i.message}`).join(', ')}`);
    }
    return errors;
  }

  validate(node: Node): { valid: boolean; errors?: string[] } {
    const config = node.config as unknown as ApprovalGateConfig;
    if (config.subject !== undefined) {
      const subjectErrors = this.subjectConfigErrors(config);
      return { valid: subjectErrors.length === 0, errors: subjectErrors.length > 0 ? subjectErrors : undefined };
    }
    const errors: string[] = [];

    if (!config.approvers || !Array.isArray(config.approvers) || config.approvers.length === 0) {
      errors.push('approvers is required and must be a non-empty array');
    }

    return {
      valid: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
    };
  }
}
