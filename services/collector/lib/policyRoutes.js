'use strict';

/**
 * GOV-1 / GOV-7 / POL-HIST: governance policy routes (/api/v1/policies*).
 *
 * Moved out of server.js so the route handlers themselves can be mounted on a
 * bare express app in tests (test/policyRoutesOrgScope.test.js).
 *
 * VULCAN FND_01M782FGFA6YE3JAVBD170605K: every route here takes its org from
 * resolveCallerOrgId(req) (lib/callerOrgScope.js), the rule GET /history already
 * used. A user caller (JWT, cookie or qmcp token) always operates on
 * req.user.org_id; a body or query org_id is ignored. Only an INTERNAL_SERVICE_KEY
 * caller (req.service) may name the org (body, query or x-org-id), and it must name
 * one (400 org_id required). Before this, GET / read req.query.org_id, POST /,
 * /templates/:packId/conflicts and /templates/:packId/enable read req.body.org_id,
 * and the :id routes looked a policy up by id alone, so any signed-in user could
 * read another org's policies, write into it, and enable a template pack in it.
 * A policy owned by neither the caller's org nor SYSTEM_ORG_ID answers 404.
 * System policies stay readable and keep the store's own write rules
 * (restricted fields and delete refused, see policyStore.js).
 *
 * VULCAN FND_01M785JNR7E9W4A8GDVY0EVBAE: a __system__ policy applies to every
 * org, so any write to one (PATCH of any field, DELETE, or a create/enable that
 * would land rows in __system__) is allowed only for an INTERNAL_SERVICE_KEY
 * caller (req.service, no user) whose acting org is exactly __system__, or a
 * human (deriveActorType === 'human') whose
 * user id auth confirms as instance admin. An org admin is not enough, an agent
 * token never counts, and an admin check that errors is a no (fail closed).
 * Everyone else gets 403 error_code system_policy_readonly.
 */

const {
  createPolicy: createPolicyRecord,
  getPolicy: getPolicyRecord,
  listPolicies: listPolicyRecords,
  updatePolicy: updatePolicyRecord,
  deletePolicy: deletePolicyRecord,
  validatePolicy: validatePolicyRecord,
} = require('./policyStore.js');
const {
  listHistoryForPolicy: listPolicyHistory,
  listHistoryForOrg: listPolicyHistoryForOrg,
  getPendingApprovals: getPendingPolicyApprovals,
  getHistoryEntry: getPolicyHistoryEntry,
  resolveApproval: resolvePolicyApproval,
} = require('./policyHistory.js');
const { getTemplatePacks, getTemplatePack, detectConflicts, enablePack } = require('./policyTemplates.js');
const { resolveCallerOrgId } = require('./callerOrgScope.js');

// The owner of global policies (seedDefaultPolicies / listPolicies in policyStore.js).
const SYSTEM_ORG_ID = '__system__';

// VULCAN (policy review): the org a SERVICE call acts for. A tool that acts for a tenant sends the tenant as
// x-org-id and builds its body from model input (governance_change_policy spreads input.updates), so the header is
// the acting org and a body or query org_id that names a different org is a conflict, never a retarget.
// resolveCallerOrgId (shared with other routes) reads the body first, so it is not used for service calls here.
// -> { orgId } | { conflict: true }
function policyCallerOrg(req) {
  if (req?.user) return { orgId: resolveCallerOrgId(req) };
  if (!req?.service) return { orgId: null };
  const hdr = req.headers?.['x-org-id'] ?? req.headers?.['x-quox-org-id'] ?? null;
  const named = req.body?.org_id ?? req.query?.org_id ?? null;
  if (hdr != null && named != null && String(named) !== String(hdr)) return { conflict: true };
  return { orgId: hdr ?? named ?? null };
}

// The org this request operates on, or null after answering 400.
function requirePolicyOrg(req, res) {
  const r = policyCallerOrg(req);
  if (r.conflict) {
    res.status(400).json({ error: 'org_id in the request does not match the acting org (x-org-id)', error_code: 'org_conflict' });
    return null;
  }
  if (!r.orgId) {
    res.status(400).json({ error: 'org_id required' });
    return null;
  }
  return r.orgId;
}

function policyVisibleToOrg(policy, orgId) {
  return !!policy && (policy.org_id === orgId || policy.org_id === SYSTEM_ORG_ID);
}

function sendSystemPolicyReadonly(res) {
  return res.status(403).json({
    error: 'System policies apply to every organisation; ask your instance administrator.',
    error_code: 'system_policy_readonly',
  });
}

function registerPolicyRoutes(app, {
  getVoltDb, requireServiceOrUserAuth, storeAuditEnvelope, deriveActorType,
  isInstanceAdmin = require('./operatorOnlyTools.js').isInstanceAdminUser,
}) {
  // May this caller write a __system__ policy? Never throws; any doubt is a no.
  async function mayWriteSystemPolicy(req) {
    // A service call acts for the org it names (x-org-id, body or query). Acting for a tenant
    // (CommanderQ's governance tools send x-org-id = the tenant) is that tenant writing, so it
    // gets the tenant's answer; only an acting org of exactly __system__ may write a system row.
    if (req.service === true && !req.user) { const r = policyCallerOrg(req); return !r.conflict && r.orgId === SYSTEM_ORG_ID; }
    if (deriveActorType(req) !== 'human' || !req.user?.id) return false;
    try {
      return (await isInstanceAdmin(req.user.id)) === true;
    } catch (err) {
      console.warn('[GOV] instance-admin check failed, system policy write refused:', err.message);
      return false;
    }
  }

  // GET /api/v1/policies — List policies for an org
  app.get('/api/v1/policies', requireServiceOrUserAuth(), (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    try {
      const { category, enabled, effect, limit, offset } = req.query;
      const org_id = requirePolicyOrg(req, res);
      if (!org_id) return;
      const result = listPolicyRecords(voltDb, {
        org_id,
        category: category || undefined,
        enabled: enabled !== undefined ? enabled === 'true' : undefined,
        effect: effect || undefined,
        limit: limit ? parseInt(limit, 10) : 100,
        offset: offset ? parseInt(offset, 10) : 0,
      });
      res.json(result);
    } catch (err) {
      console.error('[GOV] List policies error:', err);
      res.status(500).json({ error: 'Failed to list policies' });
    }
  });

  // GOV-7: Template Pack API (MUST be before /:id route — Express matches top-down)

  // GET /api/v1/policies/templates — List all template packs
  app.get('/api/v1/policies/templates', requireServiceOrUserAuth(), (req, res) => {
    const packs = getTemplatePacks().map(p => ({
      id: p.id, name: p.name, description: p.description,
      color: p.color, policyCount: p.policies.length,
    }));
    res.json({ data: packs });
  });

  // GET /api/v1/policies/templates/:packId — Get a template pack with full policies
  app.get('/api/v1/policies/templates/:packId', requireServiceOrUserAuth(), (req, res) => {
    const pack = getTemplatePack(req.params.packId);
    if (!pack) return res.status(404).json({ error: 'Template pack not found' });
    res.json({ pack });
  });

  // POST /api/v1/policies/templates/:packId/conflicts — Check conflicts before enabling
  app.post('/api/v1/policies/templates/:packId/conflicts', requireServiceOrUserAuth(), (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    const pack = getTemplatePack(req.params.packId);
    if (!pack) return res.status(404).json({ error: 'Template pack not found' });
    const org_id = requirePolicyOrg(req, res);
    if (!org_id) return;
    const conflicts = detectConflicts(voltDb, org_id, pack);
    res.json({ conflicts, hasConflicts: conflicts.length > 0 });
  });

  // POST /api/v1/policies/templates/:packId/enable — Enable a template pack
  app.post('/api/v1/policies/templates/:packId/enable', requireServiceOrUserAuth(), async (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    try {
      const org_id = requirePolicyOrg(req, res);
      if (!org_id) return;
      if (org_id === SYSTEM_ORG_ID && !(await mayWriteSystemPolicy(req))) return sendSystemPolicyReadonly(res);
      const ctx = policyMutationCtx(req);
      const { policies, ...result } = enablePack(voltDb, org_id, req.params.packId, policyAuthor(req, 'system'), ctx);
      for (const policy of policies) emitPolicyChangedEnvelope(policy, 'created', ctx);
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('[GOV] Enable pack error:', err);
      res.status(400).json({ error: err.message });
    }
  });

  // POL-HIST: GET /api/v1/policies/history MUST be registered BEFORE the
  // generic /:id handler below, or Express matches it as id='history'
  // and returns 404. (Audit fix 2026-04-20.)
  app.get('/api/v1/policies/history', requireServiceOrUserAuth(), (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy history not available' });
    const orgPick = policyCallerOrg(req);
    if (orgPick.conflict) return res.status(400).json({ error: 'org_id in the request does not match the acting org (x-org-id)', error_code: 'org_conflict' });
    const org_id = orgPick.orgId;
    if (!org_id) return res.status(400).json({ error: 'org_id required' });
    try {
      const data = listPolicyHistoryForOrg(voltDb, {
        org_id,
        operation: req.query.operation || undefined,
        actor_id: req.query.actor_id || undefined,
        since: req.query.since || undefined,
        until: req.query.until || undefined,
        limit: req.query.limit ? Math.min(parseInt(req.query.limit, 10) || 100, 500) : 100,
        offset: req.query.offset ? parseInt(req.query.offset, 10) || 0 : 0,
      });
      res.json({ data });
    } catch (err) {
      console.error('[POL-HIST] org history error:', err);
      res.status(500).json({ error: 'Failed to list org history' });
    }
  });

  // GET /api/v1/policies/:id — Get a single policy
  app.get('/api/v1/policies/:id', requireServiceOrUserAuth(), (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    try {
      const orgId = requirePolicyOrg(req, res);
      if (!orgId) return;
      const policy = getPolicyRecord(voltDb, req.params.id);
      if (!policyVisibleToOrg(policy, orgId)) return res.status(404).json({ error: 'Policy not found' });
      res.json({ policy });
    } catch (err) {
      console.error('[GOV] Get policy error:', err);
      res.status(500).json({ error: 'Failed to get policy' });
    }
  });

  // POST /api/v1/policies — Create a new policy
  // POL-HIST: build actor context from the request. All /api/v1/policies
  // routes now carry requireServiceOrUserAuth() (cross-org auth gap closed),
  // but a service-key caller sets req.service rather than req.user, so we
  // still fall back to body fields when req.user is absent. enforce_4eyes is
  // opt-in:
  // caller passes { enforce_4eyes: true } in the body OR the mutation
  // targets a policy the org has opted in via future policy-level settings.
  // FND_01M78NT5D3AETKST8JFEZ56T4T: a policy's recorded author is the authenticated
  // caller. Only a service-key caller (no req.user) may name one in the body.
  function policyAuthor(req, fallback) {
    if (req.user) return req.user.id ? String(req.user.id) : fallback;
    const named = req.body?.created_by;
    return named ? String(named) : fallback;
  }

  function policyMutationCtx(req) {
    const user = req.user || {};
    const body = req.body || {};
    // Only a caller with no req.user (service key) may name the actor in the body. A
    // plugin caller has req.user with id null: it is recorded as its plugin, never as
    // a typed name (FND_01M78NT5D3AETKST8JFEZ56T4T).
    const named = req.user ? {} : body;
    const pluginActor = user.plugin_id ? `plugin:${user.plugin_id}` : null;
    return {
      actor_id: user.id || pluginActor || named.actor_id || named.created_by || 'unknown',
      actor_email: user.email || named.actor_email || null,
      actor_label: user.email || user.id || pluginActor || named.actor_label || named.created_by || 'unknown',
      actor_source: req.service ? 'service_key' : 'api',
      reason: body.reason_for_change || null,
      request_id: req.headers?.['x-request-id'] || null,
      enforce_4eyes: body.enforce_4eyes === true,
    };
  }

  // POL-HIST: fire-and-forget AEE envelope so WARD witnesses + UI subscribes.
  function emitPolicyChangedEnvelope(policy, operation, ctx) {
    try {
      storeAuditEnvelope({
        type: 'event',
        from: 'system.governance',
        to: 'system.aee',
        intent: 'governance.policy.changed',
        corr: `POLCHG_${policy?.id || 'unknown'}_${Date.now()}`,
        payload: {
          policy_id: policy?.id || null,
          org_id: policy?.org_id || null,
          operation,
          category: policy?.category || null,
          actor_id: ctx?.actor_id || 'unknown',
          actor_label: ctx?.actor_label || null,
          actor_source: ctx?.actor_source || 'api',
        },
      });
    } catch (err) {
      console.warn('[POL-HIST] governance.policy.changed emit failed:', err.message);
    }
  }

  app.post('/api/v1/policies', requireServiceOrUserAuth(), async (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    try {
      const { name, category, enabled, priority, scope, conditions, effect, reason, framework_mapping, audit_required } = req.body;
      const orgPick = policyCallerOrg(req);
    if (orgPick.conflict) return res.status(400).json({ error: 'org_id in the request does not match the acting org (x-org-id)', error_code: 'org_conflict' });
    const org_id = orgPick.orgId;
      if (!name || !category || !org_id) {
        return res.status(400).json({ error: 'name, category, and org_id are required' });
      }
      if (org_id === SYSTEM_ORG_ID && !(await mayWriteSystemPolicy(req))) return sendSystemPolicyReadonly(res);
      const validation = validatePolicyRecord({ name, category, enabled: enabled !== false, priority: priority ?? 100, scope: scope || { agents: ['*'] }, conditions, effect: effect || 'deny' });
      if (!validation.valid) {
        return res.status(400).json({ error: 'Validation failed', details: validation.errors });
      }
      const ctx = policyMutationCtx(req);
      const policy = createPolicyRecord(voltDb, {
        name, category, enabled: enabled !== false, priority: priority ?? 100,
        scope: scope || { agents: ['*'] }, conditions, effect: effect || 'deny',
        reason: reason || '', framework_mapping: framework_mapping || [],
        audit_required: audit_required || false, org_id, created_by: policyAuthor(req, ''),
      }, ctx);
      emitPolicyChangedEnvelope(policy, 'created', ctx);
      res.status(201).json({ ok: true, policy });
    } catch (err) {
      console.error('[GOV] Create policy error:', err);
      if (err.message.includes('already exists')) {
        return res.status(409).json({ error: err.message });
      }
      res.status(400).json({ error: err.message });
    }
  });

  // PATCH /api/v1/policies/:id — Update a policy
  app.patch('/api/v1/policies/:id', requireServiceOrUserAuth(), async (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    try {
      const orgId = requirePolicyOrg(req, res);
      if (!orgId) return;
      const target = getPolicyRecord(voltDb, req.params.id);
      if (!policyVisibleToOrg(target, orgId)) {
        return res.status(404).json({ error: 'Policy not found' });
      }
      if ((target.org_id === SYSTEM_ORG_ID || target.is_system) && !(await mayWriteSystemPolicy(req))) {
        return sendSystemPolicyReadonly(res);
      }
      const updates = req.body;
      const ctx = policyMutationCtx(req);
      const policy = updatePolicyRecord(voltDb, req.params.id, updates, ctx);
      if (policy && policy._pending_approval) {
        return res.status(202).json({
          ok: true,
          pending_approval: policy._pending_approval,
          message: 'Change staged; awaiting second-approver review.',
        });
      }
      emitPolicyChangedEnvelope(policy, 'updated', ctx);
      res.json({ ok: true, policy });
    } catch (err) {
      console.error('[GOV] Update policy error:', err);
      if (err.message.includes('not found')) {
        return res.status(404).json({ error: err.message });
      }
      if (err.message.includes('system')) {
        return res.status(403).json({ error: err.message });
      }
      res.status(400).json({ error: err.message });
    }
  });

  // DELETE /api/v1/policies/:id — Delete a policy
  app.delete('/api/v1/policies/:id', requireServiceOrUserAuth(), async (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy storage not available' });
    try {
      const orgId = requirePolicyOrg(req, res);
      if (!orgId) return;
      const ctx = policyMutationCtx(req);
      const existing = getPolicyRecord(voltDb, req.params.id);
      if (!policyVisibleToOrg(existing, orgId)) return res.status(404).json({ error: 'Policy not found' });
      if ((existing.org_id === SYSTEM_ORG_ID || existing.is_system) && !(await mayWriteSystemPolicy(req))) {
        return sendSystemPolicyReadonly(res);
      }
      const result = deletePolicyRecord(voltDb, req.params.id, ctx);
      if (result.pending_approval) {
        return res.status(202).json({
          ok: true,
          pending_approval: result.pending_approval,
          message: 'Delete staged; awaiting second-approver review.',
        });
      }
      if (!result.deleted) return res.status(404).json({ error: 'Policy not found' });
      emitPolicyChangedEnvelope(existing, 'deleted', ctx);
      res.json({ ok: true, deleted: req.params.id });
    } catch (err) {
      console.error('[GOV] Delete policy error:', err);
      if (err.message.includes('system')) {
        return res.status(403).json({ error: err.message });
      }
      res.status(500).json({ error: 'Failed to delete policy' });
    }
  });

  // ─── POL-HIST read + approval API ────────────────────────────────────────

  app.get('/api/v1/policies/approvals/pending', requireServiceOrUserAuth(), (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy history not available' });
    const orgPick = policyCallerOrg(req);
    if (orgPick.conflict) return res.status(400).json({ error: 'org_id in the request does not match the acting org (x-org-id)', error_code: 'org_conflict' });
    const org_id = orgPick.orgId;
    if (!org_id) return res.status(400).json({ error: 'org_id required' });
    try {
      const data = getPendingPolicyApprovals(voltDb, { org_id });
      res.json({ data });
    } catch (err) {
      console.error('[POL-HIST] pending approvals error:', err);
      res.status(500).json({ error: 'Failed to list pending approvals' });
    }
  });

  app.get('/api/v1/policies/:id/history', requireServiceOrUserAuth(), (req, res) => {
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy history not available' });
    const orgId = requirePolicyOrg(req, res);
    if (!orgId) return;
    try {
      const limit = req.query.limit ? Math.min(parseInt(req.query.limit, 10) || 50, 500) : 50;
      const offset = req.query.offset ? parseInt(req.query.offset, 10) || 0 : 0;
      const data = listPolicyHistory(voltDb, req.params.id, { limit, offset });
      // Cross-org guard: only rows of the caller's org (user or service-named).
      res.json({ data: data.filter((r) => r.org_id === orgId) });
    } catch (err) {
      console.error('[POL-HIST] per-policy history error:', err);
      res.status(500).json({ error: 'Failed to list policy history' });
    }
  });

  app.post('/api/v1/policies/approvals/:entryId/resolve', requireServiceOrUserAuth(), async (req, res) => {
    // F13: agents (agent_id / actor_type / agent_ops / attach lease / qmcp) never decide approvals.
    if (deriveActorType(req) === 'agent') {
      return res.status(403).json({ error: 'Agents cannot resolve HITL approvals (HARD INVARIANT #1); file a proposal for a human instead' });
    }
    const voltDb = getVoltDb();
    if (!voltDb) return res.status(503).json({ error: 'Policy history not available' });
    const { outcome, reason } = req.body || {};
    if (!['approved', 'rejected'].includes(outcome)) {
      return res.status(400).json({ error: "outcome must be 'approved' or 'rejected'" });
    }
    // QUOXON-STEPUP: a human JWT proves a login, not a person. Approving a policy change needs a live step-up
    // token (minted by auth after a PIN verify). Rejecting is de-escalation and stays open. The service-key
    // path (req.service) is left as is: it is not a human and cannot supply a user identity.
    if (outcome === 'approved' && req.user && req.service !== true) {
      const _su = require('../utils/stepUp.js');
      if (!_su.requireStepUp(req, res, { orgSetting: _su.orgStepUpSetting(req.user && req.user.org_id) })) return;
    }
    const orgId = requirePolicyOrg(req, res);
    if (!orgId) return;
    const approver = req.user?.id || req.user?.email || req.body?.approved_by;
    if (!approver) return res.status(400).json({ error: 'approved_by required (no auth context)' });
    try {
      const entry = getPolicyHistoryEntry(voltDb, req.params.entryId);
      if (!entry) return res.status(404).json({ error: 'history entry not found' });

      // Second-approver rule: the approver must NOT be the requester.
      if (entry.actor_id && entry.actor_id !== 'unknown' && entry.actor_id === approver) {
        return res.status(403).json({ error: 'Second-approver rule: you cannot approve your own change.' });
      }
      // Cross-org guard (user org, or the org a service caller named)
      if (entry.org_id !== orgId) {
        return res.status(404).json({ error: 'history entry not found' });
      }
      // A staged change to a system policy is a system policy write (FND_01M785JNR7E9W4A8GDVY0EVBAE).
      const target = getPolicyRecord(voltDb, entry.policy_id);
      if ((entry.org_id === SYSTEM_ORG_ID || target?.org_id === SYSTEM_ORG_ID || target?.is_system) && !(await mayWriteSystemPolicy(req))) {
        return sendSystemPolicyReadonly(res);
      }

      const result = resolvePolicyApproval(voltDb, req.params.entryId, { outcome, approved_by: approver, reason });

      // On approval, re-apply the change with enforce_4eyes=false so it lands.
      if (outcome === 'approved') {
        const diff = entry.diff_json || {};
        const applyCtx = {
          actor_id: approver,
          actor_label: approver,
          actor_source: 'approval_workflow',
          reason: `Approved via ${req.params.entryId}`,
          enforce_4eyes: false,
        };
        try {
          if (diff._deleted?.after === true) {
            deletePolicyRecord(voltDb, entry.policy_id, applyCtx);
            emitPolicyChangedEnvelope({ id: entry.policy_id, org_id: entry.org_id }, 'deleted', applyCtx);
          } else {
            const updates = {};
            for (const [field, { after }] of Object.entries(diff)) {
              updates[field] = after;
            }
            const applied = updatePolicyRecord(voltDb, entry.policy_id, updates, applyCtx);
            emitPolicyChangedEnvelope(applied, 'updated', applyCtx);
          }
        } catch (applyErr) {
          console.error('[POL-HIST] apply-after-approval failed:', applyErr);
          return res.status(500).json({ error: 'Approval recorded but apply failed: ' + applyErr.message });
        }
      }

      res.json({ ok: true, outcome, entry: result.sibling });
    } catch (err) {
      if (err.message?.includes('already resolved')) return res.status(409).json({ error: err.message });
      if (err.message?.includes('not found')) return res.status(404).json({ error: err.message });
      console.error('[POL-HIST] resolve approval error:', err);
      res.status(500).json({ error: 'Failed to resolve approval' });
    }
  });

  // POST /api/v1/policies/validate — Validate a policy without saving
  app.post('/api/v1/policies/validate', requireServiceOrUserAuth(), (req, res) => {
    try {
      const result = validatePolicyRecord(req.body);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
}

module.exports = { registerPolicyRoutes };
