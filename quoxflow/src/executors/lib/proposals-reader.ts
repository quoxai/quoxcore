/**
 * QUOXPROPOSALS-P1: read-only client for the collector's proposals surface (quox-dashboard
 * services/collector/lib/proposals/routes.js):
 *   GET /api/v1/proposals/:id            -> { proposal: { id, state, effective_state, current_revision,
 *                                             current_round, action_hash, expires_at (ms or null), ... } }
 *   GET /api/v1/proposals/:id/receipts   -> { receipts: [{ receipt_id, proposal_id, revision, round, verb,
 *                                             action_hash, decided_by, ... }] }
 * Every call goes through the shared collector client (collectorFetch) with the service key and X-Org-Id.
 * QuoxFlow never writes a decision to the collector; it only reads what decide() wrote.
 */
import { collectorFetch, type CollectorRetryOptions } from './collector-client.js';

export interface ProposalView {
  id: string;
  state: string;
  /** a pending proposal past its current revision's expiry reads 'expired' here */
  effective_state?: string;
  current_revision: number;
  current_round: number;
  action_hash: string | null;
  /** epoch milliseconds, or null for no expiry */
  expires_at: number | null;
  /** the current revision's action (action_json): the exact operation a decision authorises. A QuoxFlow-gated
   * proposal carries action.quoxflow = { workflow_id, execution_id? } naming the run it authorises. */
  action?: unknown;
}

/**
 * QUOXPROPOSALS-P1 (VULCAN FIND 1): null when the proposal action binds the given workflow (and run, when it
 * names one), else the reason it does not. A gate subject is author-written, so without this binding a
 * same-org workflow could copy a pending proposal's subject and run its own nodes on the human's approval.
 */
export function proposalBindingProblem(action: unknown, workflowId: string, executionId: string): string | null {
  if (!action || typeof action !== 'object') return 'the proposal action is not an object';
  const binding = (action as Record<string, unknown>).quoxflow;
  if (!binding || typeof binding !== 'object') return 'the proposal action carries no quoxflow binding';
  const b = binding as Record<string, unknown>;
  if (typeof b.workflow_id !== 'string' || b.workflow_id !== workflowId) {
    return `the proposal authorises workflow ${JSON.stringify(b.workflow_id ?? null)}, not ${workflowId}`;
  }
  if (b.execution_id !== undefined && b.execution_id !== null && b.execution_id !== executionId) {
    return `the proposal authorises run ${JSON.stringify(b.execution_id)}, not ${executionId}`;
  }
  return null;
}

export interface ProposalReceipt {
  org_id?: string;
  receipt_id: string;
  proposal_id: string;
  revision: number;
  round: number;
  /** approve/reject decide a gate; defer/delegate/modify (QUOXPROPOSALS-P5) are status receipts that never do */
  verb: 'approve' | 'reject' | 'defer' | 'delegate' | 'modify';
  action_hash: string;
  decided_by: string;
  comment?: string | null;
  reason_code?: string | null;
  decided_at?: number;
}

export interface ProposalsReader {
  /** null when the collector answers 404 (no such proposal in this org) */
  getProposal(orgId: string, proposalId: string): Promise<ProposalView | null>;
  /** null when the collector answers 404 */
  listReceipts(orgId: string, proposalId: string): Promise<ProposalReceipt[] | null>;
}

/** Any non-2xx other than 404. An error body is never parsed as data. */
export class ProposalsReadError extends Error {
  constructor(readonly status: number, readonly path: string) {
    super(`collector proposals read failed: GET ${path} answered ${status}`);
    this.name = 'ProposalsReadError';
  }
}

export function createProposalsReader(opts: {
  collectorUrl: string;
  serviceKey: string;
  retry?: CollectorRetryOptions;
  timeoutMs?: number;
}): ProposalsReader {
  const base = opts.collectorUrl.replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? 10_000;

  async function getJson(orgId: string, path: string): Promise<unknown | null> {
    const res = await collectorFetch(
      `${base}${path}`,
      () => ({
        method: 'GET',
        headers: { 'X-Service-Key': opts.serviceKey, 'X-Org-Id': orgId, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      }),
      opts.retry ? { retry: opts.retry } : {},
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new ProposalsReadError(res.status, path);
    return res.json();
  }

  return {
    async getProposal(orgId, proposalId) {
      const body = await getJson(orgId, `/api/v1/proposals/${encodeURIComponent(proposalId)}`) as { proposal?: ProposalView } | null;
      return body?.proposal ?? null;
    },
    async listReceipts(orgId, proposalId) {
      const body = await getJson(orgId, `/api/v1/proposals/${encodeURIComponent(proposalId)}/receipts`) as { receipts?: ProposalReceipt[] } | null;
      if (body === null) return null;
      return Array.isArray(body.receipts) ? body.receipts : [];
    },
  };
}
