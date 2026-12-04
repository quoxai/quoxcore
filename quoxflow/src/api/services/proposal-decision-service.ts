/**
 * QUOXPROPOSALS-P1: apply a collector proposal decision to the QuoxFlow gate waiting on it.
 *
 * The collector's proposals decide() (quox-dashboard services/collector/lib/proposals/decision.js) is the
 * ONLY decision writer for a proposal revision. QuoxFlow never decides one itself: it reads the receipt
 * decide() wrote (GET /api/v1/proposals/:id/receipts), checks the operation id derives from that receipt
 * and the receipt's action_hash equals the gate's, then applies it through ApprovalEngine.applyProposalDecision
 * (a fenced pending write stamping the operation + receipt ids) and resumes the run through
 * ExecutionService.resumeDecidedByProposals (the governed resume tail: compare-and-set, so it runs once).
 *
 * Two callers share applyReceiptToGate:
 *   POST /api/internal/proposal-decisions   (the collector's push, service key only)
 *   the reconcile sweep                      (pull fallback: a lost push, a superseded round, a crash
 *                                             between the approval write and the resume)
 */
import crypto from 'node:crypto';
import type { ApprovalEngine } from '../../approval/approval-engine.js';
import type { ApprovalRequest } from '../../approval/types.js';
import type { ExecutionStore } from '../stores/execution-store.js';
import type { WorkflowStore } from '../stores/workflow-store.js';
import type { ExecutionService } from './execution-service.js';
import { proposalBindingProblem, ProposalsReadError, type ProposalsReader, type ProposalReceipt, type ProposalView } from '../../executors/lib/proposals-reader.js';
import type { PauseState } from '../../pipeline/control-pipeline.js';
import { SYSTEM_SCOPE } from '../middleware/org-scope.js';
import { Cron } from 'croner';
import { CollectorUnreachableError } from '../../executors/lib/collector-client.js';

/**
 * True when a reconcile failure is a dependency outage (the collector timed out, was unreachable during a
 * rebuild, dropped the connection, or answered 5xx / 408 / 429), not a defect of the gate. An outage is
 * counted on the tick and backed off by the loop, but never counts toward retiring the gate: collector
 * rebuilds take 10-15 minutes several times a day. Anything else (a gate-specific 4xx answer, a receipt that
 * does not decide the gate, a gate with no org) is a gate failure and still retires after maxItemFailures.
 */
export function isDependencyOutage(err: unknown): boolean {
  if (err instanceof CollectorUnreachableError) return true;
  if (err instanceof ProposalsReadError) return err.status >= 500 || err.status === 408 || err.status === 429;
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return err instanceof TypeError && err.message === 'fetch failed';
}

/**
 * The collector's deterministic operation id for a receipt, copied exactly from quox-dashboard
 * services/collector/lib/proposals/decision.js (origin/main ef979ac76):
 *   function operationIdFor(receiptId) {
 *     return `op_${S.sha256(`quox.proposals.dispatch:${receiptId}`).slice(0, 32)}`;
 *   }
 * where S.sha256 (store.js) is crypto.createHash('sha256').update(s).digest('hex').
 * The collector only writes a dispatch outbox row (with this id) for an approve; the id is derived the same
 * way for a reject so one rule identifies every decision.
 */
export function operationIdFor(receiptId: string): string {
  return `op_${crypto.createHash('sha256').update(`quox.proposals.dispatch:${receiptId}`).digest('hex').slice(0, 32)}`;
}

export type ProposalDecisionOutcome =
  | { ok: true; status: 'applied' | 'already_applied'; approvalId: string; executionStatus: string | null }
  | { ok: false; httpStatus: 404 | 409 | 410; error: 'no_gate' | 'action_mismatch' | 'conflict' | 'expired' | 'unbound'; message: string };

export interface ReconcileTick {
  scanned: number;
  applied: number;
  cancelled: number;
  finished: number;
  failures: number;
  /** failures that were dependency outages (isDependencyOutage); included in `failures`, never retire a gate */
  outages: number;
  retired: number;
}

export interface ProposalDecisionServiceDeps {
  approvalEngine: ApprovalEngine;
  executionStore: ExecutionStore;
  workflowStore: WorkflowStore;
  executionService: ExecutionService;
  reader: ProposalsReader;
  now?: () => number;
  /** consecutive failures of one gate before the sweep retires it (stops retrying). Default 5. */
  maxItemFailures?: number;
  /** how far back the finish-paused pass looks at decided gates. Default 24h. */
  finishWindowMs?: number;
}

const refused = (httpStatus: 404 | 409 | 410, error: 'no_gate' | 'action_mismatch' | 'conflict' | 'expired' | 'unbound', message: string): ProposalDecisionOutcome =>
  ({ ok: false, httpStatus, error, message });

export class ProposalDecisionService {
  private readonly now: () => number;
  private readonly maxItemFailures: number;
  private readonly finishWindowMs: number;
  /** per-gate consecutive sweep failures, and gates the sweep stopped retrying (they still expire normally) */
  private readonly itemFailures = new Map<string, number>();
  private readonly retired = new Set<string>();

  constructor(private readonly deps: ProposalDecisionServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.maxItemFailures = deps.maxItemFailures ?? 5;
    this.finishWindowMs = deps.finishWindowMs ?? 86_400_000;
  }

  /**
   * The collector's push: find the gate this operation decides (by reading receipts), verify, apply, resume.
   * A repeat of an applied operation answers already_applied and never resumes twice.
   */
  async applyOperation(input: { operationId: string; orgId: string }): Promise<ProposalDecisionOutcome> {
    const { operationId, orgId } = input;
    const done = await this.deps.approvalEngine.getByDecisionOperationId(operationId, orgId);
    if (done) return this.alreadyApplied(done);

    const gates = await this.deps.approvalEngine.listSubjectGates(orgId, { statuses: ['pending', 'expired'] });
    const byProposal = new Map<string, ApprovalRequest[]>();
    for (const g of gates) {
      const list = byProposal.get(g.subject!.proposal_id) ?? [];
      list.push(g);
      byProposal.set(g.subject!.proposal_id, list);
    }
    for (const [proposalId, group] of byProposal) {
      const receipts = await this.deps.reader.listReceipts(orgId, proposalId);
      if (!receipts) continue;
      for (const gate of group) {
        const receipt = receiptForRound(receipts, gate);
        if (receipt && operationIdFor(receipt.receipt_id) === operationId) {
          return this.applyReceiptToGate(gate, receipt, orgId);
        }
      }
    }

    // A concurrent apply of the same operation may have landed while the receipts were read.
    const raced = await this.deps.approvalEngine.getByDecisionOperationId(operationId, orgId);
    if (raced) return this.alreadyApplied(raced);
    return refused(404, 'no_gate', `No gate in org ${orgId} waits on a receipt for operation ${operationId}`);
  }

  /** Verify one receipt against one gate, then apply it and resume the run. Shared by push and sweep. */
  async applyReceiptToGate(gate: ApprovalRequest, receipt: ProposalReceipt, orgId: string): Promise<ProposalDecisionOutcome> {
    const subject = gate.subject;
    if (!subject) return refused(409, 'conflict', `Approval ${gate.id} has no proposal subject`);
    if (gate.orgId !== orgId || (receipt.org_id !== undefined && receipt.org_id !== orgId)
      || receipt.proposal_id !== subject.proposal_id || receipt.revision !== subject.revision || receipt.round !== subject.round
      || (receipt.verb !== 'approve' && receipt.verb !== 'reject')) {
      return refused(409, 'conflict', `Receipt ${receipt.receipt_id} does not decide gate ${gate.id}`);
    }
    if (receipt.action_hash !== subject.action_hash) {
      return refused(409, 'action_mismatch', `Receipt ${receipt.receipt_id} authorises a different action than gate ${gate.id} holds`);
    }
    const operationId = operationIdFor(receipt.receipt_id);
    if (gate.status !== 'pending') {
      if (gate.decisionOperationId === operationId) return this.alreadyApplied(gate);
      if (gate.status === 'expired') return refused(410, 'expired', `Gate ${gate.id} expired before the decision arrived`);
      return refused(409, 'conflict', `Gate ${gate.id} is already ${gate.status}`);
    }
    if (Date.parse(gate.expiresAt) <= this.now()) {
      return refused(410, 'expired', `Gate ${gate.id} expired before the decision arrived`);
    }

    // VULCAN FIND 1: re-check, before anything is decided, that the proposal still names this gate's
    // workflow (and run, when it names one) and that the run is that workflow's, in the gate's org.
    const unbound = await this.bindingProblem(gate, orgId);
    if (unbound) return refused(409, 'unbound', `Gate ${gate.id} is not bound to the proposal's run: ${unbound}`);

    let out: { applied: boolean; approval: ApprovalRequest };
    try {
      out = await this.deps.approvalEngine.applyProposalDecision(gate.id, {
        decision: receipt.verb === 'approve' ? 'approved' : 'denied',
        approver: `proposals:${receipt.decided_by}`,
        operationId,
        receiptId: receipt.receipt_id,
        comment: receipt.comment ?? undefined,
        metadata: { via: 'proposals', receipt_id: receipt.receipt_id, operation_id: operationId, reason_code: receipt.reason_code ?? null },
      }, orgId);
    } catch (err) {
      return refused(409, 'conflict', err instanceof Error ? err.message : String(err));
    }
    if (!out.applied) {
      if (out.approval.decisionOperationId === operationId) return this.alreadyApplied(out.approval);
      return refused(409, 'conflict', `Gate ${gate.id} was decided or closed elsewhere (${out.approval.status})`);
    }
    const executionStatus = await this.resumeGate(out.approval);
    return { ok: true, status: 'applied', approvalId: out.approval.id, executionStatus };
  }

  /** null when the gate, its run and the proposal's action.quoxflow binding all agree, else why not. */
  private async bindingProblem(gate: ApprovalRequest, orgId: string): Promise<string | null> {
    const subject = gate.subject!;
    const view = await this.deps.reader.getProposal(orgId, subject.proposal_id);
    if (!view) return 'the collector no longer has the proposal';
    if (view.current_revision !== subject.revision || view.current_round !== subject.round || view.action_hash !== subject.action_hash) {
      return 'the proposal moved to another revision, round or action';
    }
    const problem = proposalBindingProblem(view.action, gate.workflowId, gate.executionId);
    if (problem) return problem;
    const run = await this.deps.executionStore.get(gate.executionId, SYSTEM_SCOPE);
    if (!run) return `run ${gate.executionId} not found`;
    if (run.workflowId !== gate.workflowId) return `run ${run.id} belongs to workflow ${run.workflowId}, not ${gate.workflowId}`;
    if (run.orgId !== gate.orgId) return `run ${run.id} is not in the gate's org`;
    return null;
  }

  private async alreadyApplied(approval: ApprovalRequest): Promise<ProposalDecisionOutcome> {
    const run = await this.deps.executionStore.get(approval.executionId, SYSTEM_SCOPE);
    return { ok: true, status: 'already_applied', approvalId: approval.id, executionStatus: run?.status ?? null };
  }

  /**
   * Resume the run paused on a decided gate. Returns the run status after the attempt. Safe to call any
   * number of times: resumeDecidedByProposals moves the run with a compare-and-set.
   */
  private async resumeGate(approval: ApprovalRequest): Promise<string | null> {
    const run = await this.deps.executionStore.get(approval.executionId, SYSTEM_SCOPE);
    if (!run) return null;
    if (run.status !== 'paused') return run.status;
    if (run.workflowId !== approval.workflowId) {
      console.error(`[proposals] gate ${approval.id} names workflow ${approval.workflowId} but run ${run.id} is ${run.workflowId}; not resumed`);
      return run.status;
    }
    const workflow = await this.deps.workflowStore.get(run.workflowId, SYSTEM_SCOPE);
    if (!workflow) {
      console.error(`[proposals] gate ${approval.id} decided but workflow ${run.workflowId} is gone; run ${run.id} stays paused`);
      return run.status;
    }
    const result = await this.deps.executionService.resumeDecidedByProposals(run.id, workflow.definition, approval.id, {
      approved: approval.status === 'approved',
      approver: approval.resolvedBy ?? 'proposals:unknown',
      reason: approval.resolution?.comment,
      variables: {
        proposal: { operation_id: approval.decisionOperationId, receipt_id: approval.decisionReceiptId, action_hash: approval.subject?.action_hash },
      },
    }, { async: true });
    if (result.success) return 'running';
    const now = await this.deps.executionStore.get(run.id, SYSTEM_SCOPE);
    return now?.status ?? null;
  }

  /**
   * One reconcile pass. Pending subject gates: a receipt for the gate's round is applied (same path as the
   * push); a proposal whose round moved on, expired or is gone cancels the gate; a still-pending one is left
   * alone. Decided gates (with an operation id, within the finish window) whose run is still paused are
   * resumed. A gate that fails maxItemFailures times in a row is retired: never retried by this process again
   * (it still expires through the expiry sweep).
   */
  async reconcileOnce(): Promise<ReconcileTick> {
    const tick: ReconcileTick = { scanned: 0, applied: 0, cancelled: 0, finished: 0, failures: 0, outages: 0, retired: 0 };
    const now = this.now();
    const pending = await this.deps.approvalEngine.listSubjectGates(SYSTEM_SCOPE, { statuses: ['pending'] });
    const pendingIds = new Set(pending.map(g => g.id));
    for (const id of this.retired) if (!pendingIds.has(id)) this.retired.delete(id);
    for (const id of this.itemFailures.keys()) if (!pendingIds.has(id)) this.itemFailures.delete(id);

    for (const gate of pending) {
      tick.scanned++;
      if (this.retired.has(gate.id)) { tick.retired++; continue; }
      if (Date.parse(gate.expiresAt) <= now) continue; // the expiry sweep owns it
      const orgId = gate.orgId;
      const subject = gate.subject!;
      try {
        if (!orgId) throw new Error(`gate ${gate.id} has no org`);
        const receipts = await this.deps.reader.listReceipts(orgId, subject.proposal_id);
        const receipt = receipts ? receiptForRound(receipts, gate) : undefined;
        if (receipt) {
          const out = await this.applyReceiptToGate(gate, receipt, orgId);
          if (!out.ok) throw new Error(`${out.error}: ${out.message}`);
          if (out.status === 'applied') tick.applied++;
        } else {
          const view = receipts === null ? null : await this.deps.reader.getProposal(orgId, subject.proposal_id);
          if (roundIsOver(view, gate)) {
            await this.deps.approvalEngine.cancel(gate.id, SYSTEM_SCOPE);
            tick.cancelled++;
          }
        }
        this.itemFailures.delete(gate.id);
      } catch (err) {
        tick.failures++;
        if (isDependencyOutage(err)) {
          // A dependency outage says nothing about this gate: count it, leave its failure streak alone.
          tick.outages++;
          console.error(`[proposals] reconcile of gate ${gate.id} hit a collector outage (not counted toward retirement): ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        const count = (this.itemFailures.get(gate.id) ?? 0) + 1;
        console.error(`[proposals] reconcile of gate ${gate.id} failed (${count}/${this.maxItemFailures}): ${err instanceof Error ? err.message : String(err)}`);
        if (count >= this.maxItemFailures) {
          this.retired.add(gate.id);
          this.itemFailures.delete(gate.id);
          console.error(`[proposals] gate ${gate.id} retired from reconcile after ${count} consecutive failures`);
        } else {
          this.itemFailures.set(gate.id, count);
        }
      }
    }

    const decided = await this.deps.approvalEngine.listSubjectGates(SYSTEM_SCOPE, {
      statuses: ['approved', 'denied'],
      resolvedSince: new Date(now - this.finishWindowMs).toISOString(),
    });
    for (const gate of decided) {
      if (!gate.decisionOperationId) continue;
      try {
        const run = await this.deps.executionStore.get(gate.executionId, SYSTEM_SCOPE);
        const pauseState = (run?.metadata as Record<string, unknown> | undefined)?.pauseState as PauseState | undefined;
        if (run?.status !== 'paused' || pauseState?.approvalId !== gate.id) continue;
        tick.scanned++;
        const status = await this.resumeGate(gate);
        if (status === 'running') tick.finished++;
        else throw new Error(`run ${run.id} did not resume (status ${status})`);
      } catch (err) {
        tick.failures++;
        if (isDependencyOutage(err)) tick.outages++;
        console.error(`[proposals] finishing decided gate ${gate.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return tick;
  }
}

/**
 * The receipt that decides this gate's round. Only approve and reject decide; a defer, delegate or modify
 * receipt (QUOXPROPOSALS-P5) is a status change on the proposal and may precede the deciding one in the
 * same round, so it is skipped rather than taken as the round's receipt.
 */
function receiptForRound(receipts: ProposalReceipt[], gate: ApprovalRequest): ProposalReceipt | undefined {
  const s = gate.subject!;
  return receipts.find(r => r.proposal_id === s.proposal_id && r.revision === s.revision && r.round === s.round
    && (r.verb === 'approve' || r.verb === 'reject'));
}

/**
 * True when the gate's round can no longer be decided: the proposal is gone, moved to another revision or
 * round, or expired / superseded. A proposal shown decided AT this round is NOT over: its receipt may simply
 * have landed after the receipts read, and the next pass applies it.
 */
function roundIsOver(view: ProposalView | null, gate: ApprovalRequest): boolean {
  const s = gate.subject!;
  if (!view) return true;
  if (view.current_revision !== s.revision || view.current_round !== s.round) return true;
  const state = view.effective_state ?? view.state;
  return state === 'expired' || state === 'superseded';
}

// ============================================================================
// Reconcile loop (house loop rule: failure accounting, capped backoff, retirement)
// ============================================================================

export interface ProposalReconcileLoopStats {
  ticks: number;
  progressTicks: number;
  emptyTicks: number;
  failedTicks: number;
  skippedForBackoff: number;
  /** consecutive successful ticks with nothing to do; drives the empty-tick backoff */
  consecutiveZeroProgress: number;
  /** consecutive ticks that failed (a gate read failed or timed out, or the tick threw); drives the failure backoff */
  consecutiveFailedTicks: number;
  lastError: string | null;
  lastTick: ReconcileTick | null;
}

export interface ProposalReconcileLoop {
  tick(): Promise<void>;
  stats: ProposalReconcileLoopStats;
  skipTicksRemaining(): number;
}

/**
 * Wraps reconcileOnce with the house loop rules. A tick with failures is counted as failed, distinct from an
 * empty tick (nothing to do), and the two back off separately:
 *   - an empty tick (no progress, no failures) skips 1, 2, 4 ... ticks, capped at maxBackoffTicks;
 *   - a failed tick without progress (a collector read failed or timed out, or the tick threw) retries on the
 *     next tick, then skips 1, 2 ... capped at maxFailureBackoffTicks. It never grows the empty-tick backoff:
 *     a timed-out read says nothing about whether there is work, and growing the empty backoff from it is what
 *     left a rejected gate open for 10 minutes instead of 1 (quoxai/quoxflow#40).
 * Progress resets both. A gate that keeps failing is still retired by reconcileOnce (maxItemFailures).
 */
export function createProposalReconcileLoop(opts: {
  service: Pick<ProposalDecisionService, 'reconcileOnce'>;
  maxBackoffTicks?: number;
  maxFailureBackoffTicks?: number;
  onTick?: (stats: ProposalReconcileLoopStats) => void;
}): ProposalReconcileLoop {
  const maxBackoffTicks = opts.maxBackoffTicks ?? 8;
  const maxFailureBackoffTicks = opts.maxFailureBackoffTicks ?? 2;
  const stats: ProposalReconcileLoopStats = {
    ticks: 0, progressTicks: 0, emptyTicks: 0, failedTicks: 0, skippedForBackoff: 0,
    consecutiveZeroProgress: 0, consecutiveFailedTicks: 0, lastError: null, lastTick: null,
  };
  let skip = 0;
  const backOff = () => {
    stats.consecutiveFailedTicks = 0;
    stats.consecutiveZeroProgress++;
    skip = Math.min(2 ** (stats.consecutiveZeroProgress - 1), maxBackoffTicks);
  };
  const failureBackOff = () => {
    stats.consecutiveFailedTicks++;
    skip = Math.min(stats.consecutiveFailedTicks - 1, maxFailureBackoffTicks);
  };

  async function tick(): Promise<void> {
    stats.ticks++;
    if (skip > 0) {
      skip--;
      stats.skippedForBackoff++;
      opts.onTick?.({ ...stats });
      return;
    }
    try {
      const t = await opts.service.reconcileOnce();
      stats.lastTick = t;
      const progress = t.applied + t.cancelled + t.finished;
      if (t.failures > 0) {
        stats.failedTicks++;
        stats.lastError = `${t.failures} gate(s) failed`;
      }
      if (progress > 0) {
        stats.progressTicks++;
        stats.consecutiveZeroProgress = 0;
        stats.consecutiveFailedTicks = 0;
        skip = 0;
        console.log(`[ProposalReconcile] applied=${t.applied} cancelled=${t.cancelled} finished=${t.finished} failures=${t.failures} outages=${t.outages ?? 0} retired=${t.retired}`);
      } else if (t.failures > 0) {
        failureBackOff();
        console.error(`[ProposalReconcile] failed tick: failures=${t.failures} outages=${t.outages ?? 0} retired=${t.retired} consecutive=${stats.consecutiveFailedTicks}, retry in ${skip + 1} tick(s)`);
      } else {
        stats.emptyTicks++;
        backOff();
      }
    } catch (err) {
      stats.failedTicks++;
      stats.lastError = err instanceof Error ? err.message : String(err);
      failureBackOff();
      console.error(`[ProposalReconcile] tick failed (consecutive=${stats.consecutiveFailedTicks}, retry in ${skip + 1} tick(s)): ${stats.lastError}`);
    }
    opts.onTick?.({ ...stats });
  }

  return { tick, stats, skipTicksRemaining: () => skip };
}

/**
 * Register the reconcile sweep beside the approval expiry sweep. Always on, every minute: there is no env-only
 * owner switch (house rule) and QuoxFlow has no settings store to hang one on; the loop already backs off on
 * zero progress and retires a gate that keeps failing. The sweep only applies receipts the collector wrote.
 */
export function scheduleProposalReconcileSweep(opts: {
  service: Pick<ProposalDecisionService, 'reconcileOnce'>;
  schedule?: string;
  maxBackoffTicks?: number;
}): { cron: Cron; loop: ProposalReconcileLoop; stop: () => void } {
  const schedule = opts.schedule ?? '* * * * *';
  const loop = createProposalReconcileLoop({ service: opts.service, maxBackoffTicks: opts.maxBackoffTicks });
  const cron = new Cron(schedule, { timezone: 'UTC', protect: true }, () => loop.tick());
  console.log(`[ProposalReconcile] sweep scheduled at '${schedule}' (UTC)`);
  return { cron, loop, stop: () => cron.stop() };
}
