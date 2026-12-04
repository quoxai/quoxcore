import { PolicyStore } from '../policy/types.js';
import { ApprovalEngine } from '../approval/index.js';
import { EvidenceStore } from '../evidence/index.js';
import { EnvelopeStore } from '../store/envelope-store.js';
import type { ExecutionStore } from './stores/execution-store.js';

export interface AuthUser {
  user_id: string;
  email?: string;
  org_id?: string;
  role?: string;
  /** VULCAN: the login session the token belongs to; a step-up token must be bound to the same session. */
  session_id?: string;
  type: 'access' | 'service';
  /** quoxflow#14: the token is an agent principal (attach lease, resident identity, plugin). Set by the
   * auth middleware from the credential's markers, never self-asserted in a request body. */
  isAgent?: boolean;
  /** VULCAN: for an agent token held through an attach lease, the PERSON holding it (holder_user_id). */
  holderUserId?: string;
}

export type AppVariables = {
  correlationId: string;
  policyStore: PolicyStore;
  approvalEngine: ApprovalEngine;
  evidenceStore: EvidenceStore;
  envelopeStore: EnvelopeStore;
  validatedQuery: unknown;
  validatedParams: unknown;
  validatedBody: unknown;
  user: AuthUser;
  /** VULCAN: set for /api/approvals so approve can find who started the run (self-approval refusal). */
  executionStore: ExecutionStore;
};

export type AppEnv = { Variables: AppVariables };
