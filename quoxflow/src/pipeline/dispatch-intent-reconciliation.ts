/**
 * Dispatch Intent Reconciliation, QUOXTRUST-B3
 *
 * Boot-time crash-recovery counterpart to control-pipeline.ts's
 * dispatchExecutor(): a process that crashes between recording a
 * `quox.flow.dispatch.intent` envelope (durably appended BEFORE an outward
 * executor's external effect: HTTP call, agent/team invoke, HITL-approval
 * creation, ...) and recording its `quox.flow.dispatch.settled` outcome
 * leaves that effect in an honestly unknown state: it may or may not have
 * fired.
 *
 * This NEVER re-runs the effect. It only records, once and durably, the
 * fact that the outcome is unknown, the same "distinguish an uncertain
 * outcome from a clean failure" guarantee server.ts's existing
 * executionStore.failStale() crash-recovery pass provides for whole
 * executions, extended down to individual outward dispatches.
 */

import { EnvelopeStore } from '../store/envelope-store.js';
import { envelopes as envelopeFactory, Intents } from '../core/envelope.js';
import { SYSTEM_SCOPE } from '../api/middleware/org-scope.js';
import type { Logger } from '../logger.js';

/**
 * Finds every dispatch-intent envelope older than `olderThanMs` with no
 * correlated dispatch-settled/outcome_unknown envelope (via
 * EnvelopeStore.findUnsettledDispatchIntents), and appends exactly one
 * `quox.flow.dispatch.outcome_unknown` envelope for each, into the same org
 * the intent was recorded under.
 *
 * Idempotent across repeated calls (e.g. every server boot): once an
 * outcome_unknown has been appended for an intent, that intent no longer
 * matches findUnsettledDispatchIntents() on a subsequent call, so it is
 * never reconciled twice.
 *
 * Returns the number of intents reconciled this call (0 is not a failure,
 * it means nothing was unsettled).
 */
export async function reconcileUnsettledDispatchIntents(
  store: EnvelopeStore,
  olderThanMs: number,
  logger?: Logger
): Promise<number> {
  const unsettled = await store.findUnsettledDispatchIntents(olderThanMs);

  for (const record of unsettled) {
    const payload = record.envelope.payload as {
      nodeId?: string;
      execId?: string;
      inputDigest?: string;
    };
    const outcomeEnv = envelopeFactory.create({
      to: 'quox.audit',
      type: 'event',
      intent: Intents.DISPATCH.OUTCOME_UNKNOWN,
      corr: record.envelope.corr,
      payload: {
        nodeId: payload.nodeId,
        execId: payload.execId,
        corr: record.envelope.id,
        inputDigest: payload.inputDigest,
      },
    });
    await store.append(outcomeEnv, record.orgId ?? SYSTEM_SCOPE);
  }

  if (unsettled.length > 0) {
    logger?.warn(
      `Recorded outcome_unknown for ${unsettled.length} unsettled dispatch intent(s) from a prior crash, the effect may or may not have fired; it was NOT re-run`,
      { count: unsettled.length }
    );
  }

  return unsettled.length;
}

export interface DispatchIntentReconcileStats {
  state: 'running' | 'done' | 'failed';
  reconciled: number;
  failures: number;
  lastError: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export type DispatchIntentReconcileResult =
  | { ok: true; reconciled: number }
  | { ok: false; error: string };

/**
 * quoxai/quoxflow#38: run reconcileUnsettledDispatchIntents in the background so boot never waits on it.
 * The scan behind it (findUnsettledDispatchIntents) can take minutes on a large envelopes table, and
 * awaiting it before listen left the server deaf (no /health, no routes) for that long after every restart.
 *
 * Returns at once. `done` always resolves, never rejects: a failure is counted in `stats` and logged at error,
 * so it can never crash boot or surface as an unhandled rejection. No route needs the reconcile to have
 * finished: it only appends outcome_unknown envelopes for intents older than the threshold left by the
 * PRIOR process (whose executions failStale() has already marked failed before listen); intents this
 * process records are younger than the threshold when the scan's cutoff is fixed, so they are never touched.
 */
export function startDispatchIntentReconcile(
  store: EnvelopeStore,
  olderThanMs: number,
  logger?: Logger
): { done: Promise<DispatchIntentReconcileResult>; stats: DispatchIntentReconcileStats } {
  const stats: DispatchIntentReconcileStats = {
    state: 'running', reconciled: 0, failures: 0, lastError: null,
    startedAt: new Date().toISOString(), finishedAt: null,
  };
  const t0 = Date.now();
  const done = (async (): Promise<DispatchIntentReconcileResult> => {
    try {
      const reconciled = await reconcileUnsettledDispatchIntents(store, olderThanMs, logger);
      stats.reconciled = reconciled;
      stats.state = 'done';
      stats.finishedAt = new Date().toISOString();
      logger?.info(`Dispatch-intent reconcile finished in background: ${reconciled} outcome_unknown recorded in ${Date.now() - t0}ms`, { reconciled });
      return { ok: true, reconciled };
    } catch (err) {
      stats.failures++;
      stats.lastError = err instanceof Error ? err.message : String(err);
      stats.state = 'failed';
      stats.finishedAt = new Date().toISOString();
      logger?.error(`Dispatch-intent reconcile failed after ${Date.now() - t0}ms (boot continues; next boot retries, the pass is idempotent): ${stats.lastError}`, { failures: stats.failures });
      return { ok: false, error: stats.lastError };
    }
  })();
  return { done, stats };
}
