/**
 * QUOXPROPOSALS-P1: POST /api/internal/proposal-decisions, the collector's push after its proposals decide()
 * wrote a receipt. Service key ONLY (a user or agent JWT is refused 403).
 *
 * Body: { operation_id, org_id }. QuoxFlow does not take the decision from the body: it reads the receipts
 * for the waiting gate from the collector, requires operation_id to derive from the receipt for the gate's
 * revision + round, and requires the receipt's action_hash to equal the gate's. Then it applies and resumes.
 *
 * The org goes through the shared org-scope check: a service caller that sends X-Org-Id acts for that org
 * only, so a body org_id naming another org is 400 org_mismatch. Without X-Org-Id the body org_id is used.
 *
 * 200 { status: 'applied' | 'already_applied', approval_id, execution_status }
 * 400 invalid body | org_mismatch, 404 no_gate, 409 action_mismatch | conflict, 410 expired
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { AppEnv } from '../types.js';
import { resolveOrgScope } from '../middleware/org-scope.js';
import type { ProposalDecisionService } from '../services/proposal-decision-service.js';

const BodySchema = z.object({
  operation_id: z.string().regex(/^op_[0-9a-f]{32}$/),
  org_id: z.string().min(1).max(255),
});

export function createProposalDecisionRoutes(deps: { service: ProposalDecisionService }) {
  const app = new Hono<AppEnv>();

  app.post('/', async (c) => {
    const user = c.get('user');
    if (!user || user.type !== 'service') {
      return c.json({ error: 'service_key_required', message: 'Only the collector (service key) can apply a proposal decision' }, 403);
    }
    let body: unknown;
    try { body = await c.req.json(); } catch { body = undefined; }
    const parsed = BodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: 'invalid_input', message: 'body must be { operation_id: op_<32 hex>, org_id }' }, 400);
    }
    const scope = resolveOrgScope(c);
    if (scope.kind === 'org' && scope.orgId !== parsed.data.org_id) {
      return c.json({ error: 'org_mismatch', message: 'org_id does not match the X-Org-Id this service call acts for' }, 400);
    }
    const out = await deps.service.applyOperation({ operationId: parsed.data.operation_id, orgId: parsed.data.org_id });
    if (!out.ok) {
      return c.json({ error: out.error, message: out.message }, out.httpStatus);
    }
    return c.json({ status: out.status, approval_id: out.approvalId, execution_status: out.executionStatus }, 200);
  });

  return app;
}
