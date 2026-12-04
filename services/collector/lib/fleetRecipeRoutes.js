/**
 * Fleet recipe routes (BASTION-JANUS P3).
 *
 *   GET    /api/v1/fleet/recipes             any authenticated caller, org-scoped (built-ins + own)
 *   GET    /api/v1/fleet/recipes/:name       same
 *   POST   /api/v1/fleet/recipes             HUMAN org admin/owner/operator only
 *   DELETE /api/v1/fleet/recipes/:name       HUMAN org admin/owner/operator only; built-ins refused
 *   POST   /api/v1/fleet/recipes/run         { recipe, hosts[], params, reason?, session_label? }
 *
 * NO PARALLEL ENFORCEMENT PATH: run renders the recipe and hands each resulting command to the
 * collector's own POST /api/v1/tools/execute handler (injected as `toolsExecute`, the same function
 * object server.js mounts on that route) as an ssh_exec call, with the caller's own req (identity,
 * headers, org) unchanged. Everything that decides whether it may run lives there: turn gates, role
 * cap, hat enforcement, the shared read allowlist, standing grants, the HITL card bound to host +
 * command (one card for up to 25 hosts), step-up PIN, toolResume, tool_approvals and AEE receipts.
 * This file never talks to the Bastion, never mints a grant and never decides an approval.
 *
 * Org always comes from the verified caller via resolveCallerOrgId (the tools/execute rule): a user
 * JWT is locked to its own org; only a service key may name one in the body or query.
 */

'use strict';

const fr = require('./fleetRecipes.js');
const { resolveCallerOrgId } = require('./toolExecuteOrgScope.js');

const MAX_HOSTS = 25;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const MANAGE_ROLES = new Set(['owner', 'admin', 'operator']);

function callerOrg(req, named) {
  return resolveCallerOrgId({ isServiceKeyAuth: !req.user, bodyOrgId: typeof named === 'string' && named ? named : undefined, user: req.user });
}

/** A real human (never a service key, never an agent-operated session) holding admin, owner or operator. */
function defaultCanManage(req) {
  if (!req || req.service === true || !req.user) return false;
  const { isNonHumanPrincipal } = require('../utils/actorType');
  if (isNonHumanPrincipal(req)) return false;
  return MANAGE_ROLES.has(String(req.user.dashboardRole || '').toLowerCase());
}

function actorOf(req) { return String((req.user && (req.user.id || req.user.sub)) || 'unknown'); }

function normaliseHosts(raw) {
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : null);
  if (!list) return { error: 'hosts is required: an array (or comma list) of 1-25 host names' };
  const hosts = [...new Set(list.map((h) => (typeof h === 'string' ? h.trim() : h)).filter((h) => h !== ''))];
  if (hosts.length < 1 || hosts.length > MAX_HOSTS) return { error: `hosts must name 1-${MAX_HOSTS} hosts` };
  for (const h of hosts) if (typeof h !== 'string' || !HOST_RE.test(h)) return { error: `bad host name ${JSON.stringify(String(h).slice(0, 40))}` };
  return { hosts };
}

/**
 * Call an Express handler that answers with res.status(..).json(..) and capture the answer.
 * The sub-request inherits EVERYTHING from the caller's req (user, service flag, headers, ip);
 * only the body is replaced with the ssh_exec call.
 */
function callThrough(handler, req, body) {
  return new Promise((resolve, reject) => {
    const sub = Object.create(req);
    sub.body = body;
    let status = 200;
    const res = {
      status(code) { status = code; return res; },
      json(payload) { resolve({ status, body: payload }); return res; },
    };
    Promise.resolve()
      .then(() => handler(sub, res))
      .then(() => resolve({ status: 500, body: { success: false, error: 'tools/execute returned no response' } }), reject);
  });
}

function summary(recipe) {
  return {
    name: recipe.name, title: recipe.title, description: recipe.description, risk: recipe.risk,
    detached: recipe.detached, builtin: recipe.builtin === true, command_count: recipe.commands.length,
    params: recipe.params,
  };
}

function registerFleetRecipeRoutes(app, { auth, toolsExecute, isRead, allowance, canManage = defaultCanManage }) {
  if (typeof toolsExecute !== 'function') throw new Error('registerFleetRecipeRoutes needs the tools/execute handler');
  const pre = [auth(), ...(typeof allowance === 'function' ? [allowance] : [])];

  app.get('/api/v1/fleet/recipes', ...pre, (req, res) => {
    const orgId = callerOrg(req, req.query && req.query.org_id);
    if (!orgId) return res.status(400).json({ success: false, error: 'org_required' });
    try {
      const recipes = fr.listRecipes(orgId).map(summary);
      return res.json({ success: true, recipes, count: recipes.length });
    } catch (e) { return res.status(503).json({ success: false, error: 'fleet recipe store unavailable' }); }
  });

  app.post('/api/v1/fleet/recipes/run', ...pre, async (req, res) => {
    const b = req.body || {};
    const orgId = callerOrg(req, b.org_id);
    if (!orgId) return res.status(400).json({ success: false, error: 'org_required' });
    if (typeof b.recipe !== 'string' || !b.recipe) return res.status(400).json({ success: false, error: 'recipe is required' });
    const h = normaliseHosts(b.hosts);
    if (h.error) return res.status(400).json({ success: false, error: h.error });
    let recipe;
    try { recipe = fr.getRecipe(orgId, b.recipe); } catch (e) { return res.status(503).json({ success: false, error: 'fleet recipe store unavailable' }); }
    if (!recipe) return res.status(404).json({ success: false, error: `no recipe named ${b.recipe} in this org` });
    let plan;
    try { plan = fr.planRun(recipe, b.params || {}, { isRead }); } catch (e) { return res.status(400).json({ success: false, error: e.message }); }

    const why = `fleet recipe ${recipe.name} (${recipe.risk}): ${recipe.title}`
      + (typeof b.reason === 'string' && b.reason.trim() ? ` | ${b.reason.trim()}` : '');
    const baseBody = {
      tool_name: 'ssh_exec',
      reason: why.slice(0, 500),
      ...(typeof b.session_label === 'string' && b.session_label ? { session_label: b.session_label } : {}),
      // tools/execute honours a body org ONLY for a service key and requires it there; a user JWT is locked.
      ...(!req.user ? { org_id: orgId } : {}),
    };
    const inputFor = (command) => (h.hosts.length === 1 ? { host: h.hosts[0], command } : { hosts: h.hosts, command });
    const run = {
      name: recipe.name, risk: recipe.risk, builtin: recipe.builtin === true, mode: plan.mode, hosts: h.hosts,
      commands_sha256: plan.commands_sha256, ...(plan.detached ? { detached: plan.detached } : {}),
    };

    const steps = [];
    try {
      for (const command of plan.commands) {
        const step = { command, ...(await callThrough(toolsExecute, req, { ...baseBody, input: inputFor(command) })) };
        steps.push(step);
        // The gate refused the caller outright (e.g. VULCAN's operator boundary): the next line would be refused too.
        if (step.body && step.body.refused === true) break;
      }
    } catch (e) {
      return res.status(500).json({ success: false, error: 'recipe run failed before a result came back', recipe_run: run });
    }

    const approvalIds = steps.map((s) => s.body && (s.body.approvalId || (s.body._approval && s.body._approval.id))).filter(Boolean);
    const held = steps.some((s) => s.body && s.body.pending === true);
    const failed = steps.some((s) => s.status >= 400 || (s.body && s.body.success === false && s.body.pending !== true));
    fr._emitForRoutes('quox.fleet.recipe.run', orgId, actorOf(req), {
      name: recipe.name, risk: recipe.risk, builtin: recipe.builtin === true, mode: plan.mode,
      host_count: h.hosts.length, commands_sha256: plan.commands_sha256, call_count: steps.length,
      outcome: failed ? 'failed' : (held ? 'held' : 'ran'), approval_ids: approvalIds,
      ...(plan.detached ? { unit: plan.detached.unit } : {}),
    });

    if (plan.mode === 'script') {
      const s = steps[0];
      const body = s.body && typeof s.body === 'object' && !Array.isArray(s.body) ? s.body : { result: s.body };
      return res.status(s.status).json({ ...body, recipe_run: run });
    }
    const firstBad = steps.find((s) => s.status >= 400);
    return res.status(firstBad ? firstBad.status : 200).json({
      success: !failed && !held,
      ...(held ? { pending: true } : {}),
      recipe_run: run,
      steps: steps.map((s) => ({ command: s.command, status: s.status, ...(s.body && typeof s.body === 'object' ? s.body : { result: s.body }) })),
    });
  });

  app.get('/api/v1/fleet/recipes/:name', ...pre, (req, res) => {
    const orgId = callerOrg(req, req.query && req.query.org_id);
    if (!orgId) return res.status(400).json({ success: false, error: 'org_required' });
    let recipe;
    try { recipe = fr.getRecipe(orgId, String(req.params.name)); } catch (e) { return res.status(503).json({ success: false, error: 'fleet recipe store unavailable' }); }
    if (!recipe) return res.status(404).json({ success: false, error: 'not_found' });
    const { org_id: _o, ...visible } = recipe;
    return res.json({ success: true, recipe: visible });
  });

  app.post('/api/v1/fleet/recipes', ...pre, (req, res) => {
    if (!canManage(req)) return res.status(403).json({ success: false, error: 'Only a human org admin or operator can add a fleet recipe' });
    const orgId = callerOrg(req);
    if (!orgId) return res.status(400).json({ success: false, error: 'org_required' });
    const v = fr.validateRecipe(req.body || {});
    if (v.error) return res.status(400).json({ success: false, error: v.error });
    let out;
    try { out = fr.addRecipe(orgId, v.ok, actorOf(req)); } catch (e) { return res.status(503).json({ success: false, error: 'fleet recipe store unavailable' }); }
    if (out.error === 'name_reserved') return res.status(409).json({ success: false, error: `${v.ok.name} is a built-in recipe name` });
    if (out.error === 'recipe_exists') return res.status(409).json({ success: false, error: `a recipe named ${v.ok.name} already exists in this org; remove it first` });
    const { org_id: _o, ...visible } = out.recipe;
    return res.status(201).json({ success: true, recipe: visible });
  });

  app.delete('/api/v1/fleet/recipes/:name', ...pre, (req, res) => {
    if (!canManage(req)) return res.status(403).json({ success: false, error: 'Only a human org admin or operator can remove a fleet recipe' });
    const orgId = callerOrg(req);
    if (!orgId) return res.status(400).json({ success: false, error: 'org_required' });
    let out;
    try { out = fr.removeRecipe(orgId, String(req.params.name), actorOf(req)); } catch (e) { return res.status(503).json({ success: false, error: 'fleet recipe store unavailable' }); }
    if (out && out.error === 'builtin_immutable') return res.status(403).json({ success: false, error: 'built-in recipes cannot be removed' });
    if (!out) return res.status(404).json({ success: false, error: 'not_found' });
    return res.json({ success: true, removed: out.recipe.name });
  });
}

module.exports = { registerFleetRecipeRoutes, callThrough, normaliseHosts };
