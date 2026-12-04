'use strict';
/**
 * LAZY-AI-CLI: the collector endpoints behind `quox provider install claude-code|codex`.
 *
 *   GET  /api/v1/providers/cli                 which vendor CLIs this server has (any signed-in caller)
 *   GET  /api/v1/providers/cli/:tool/plan      source, exact package + version, download size (instance admin)
 *   POST /api/v1/providers/cli/:tool/install   start an install job of the planned version (instance admin) -> 202
 *   GET  /api/v1/providers/cli/jobs/:id        the job's state (the requester's org only)
 *
 * The binary lands in the collector container, which every org on this instance shares, so the gate is a HUMAN
 * instance admin confirmed by auth (same rule as plugin backends, FND_01M4SZ7NNV4NZ57ZM6J34NZ57Z): an org admin
 * of a self-signup org must not install software on a shared server. Agents never reach this route directly;
 * the CLI turns an agent's run into an approval card a person decides.
 *
 * Every install is audited (AEE, witnessed downstream) at start and at finish. Jobs live in memory: they are a
 * progress handle for one process; the durable record is the audit trail plus the binary on the volume.
 */
const { TOOLS } = require('../lib/providerCli/installer.js');

const MAX_JOBS = 50;

const APPROVAL_MAX_AGE_MS = 60 * 60 * 1000;

function createProviderCliHandlers({ installer, audit = () => {}, refreshClaudeProbe = async () => {}, checkInstanceAdmin, newId, getDecision = async () => null, now = () => new Date().toISOString() }) {
  const jobs = new Map();
  const usedApprovals = new Set();
  // An agent's run reaches here only after a person answered Yes on its approval card. Re-read that card from the
  // inbox (the asker's view, as this caller) instead of trusting the CLI: Yes, the card for THIS install, recent, once.
  async function approvalOk(req, id, tool) {
    if (usedApprovals.has(id)) return 'that approval was already used';
    let d = null;
    try { d = await getDecision(req, id); } catch { d = null; }
    if (!d) return 'the approval card could not be read';
    if (d.state !== 'answered' || String(d.answer?.option || '').toLowerCase() !== 'y') return 'the approval card was not answered Yes';
    if (d.title !== `Install ${TOOLS[tool].name} on this server?`) return 'the approval card is for a different install';
    const at = Date.parse(d.answer?.at || '');
    if (!Number.isFinite(at) || Date.now() - at > APPROVAL_MAX_AGE_MS) return 'the approval is more than an hour old';
    return null;
  }
  const remember = (job) => {
    jobs.set(job.id, job);
    while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value);
  };
  const safeAudit = (env) => { try { audit({ type: 'intent', to: 'audit.system', ...env }); } catch { /* audit failure never blocks */ } };

  async function gate(req, res) {
    let v;
    try { v = await checkInstanceAdmin(req); } catch { v = 'unavailable'; }
    if (v === 'yes') return true;
    if (v === 'unavailable') res.status(503).json({ error: 'admin_check_unavailable', message: 'Could not confirm you are an instance admin right now. Try again in a moment.' });
    else res.status(403).json({ error: 'instance_admin_required', message: 'Only an instance admin can install software on this server.' });
    return false;
  }
  const toolOf = (req, res) => {
    const id = String(req.params?.tool || '');
    if (!TOOLS[id]) { res.status(400).json({ error: 'unknown_tool', message: `Use one of: ${Object.keys(TOOLS).join(', ')}` }); return null; }
    return id;
  };

  async function status(req, res) {
    try {
      const tools = await Promise.all(Object.keys(TOOLS).map((id) => installer.status(id)));
      return res.json({ ok: true, tools });
    } catch (e) {
      return res.status(500).json({ error: 'status_failed', message: e.message });
    }
  }

  async function plan(req, res) {
    const id = toolOf(req, res); if (!id) return;
    if (!(await gate(req, res))) return;
    const p = await installer.plan(id);
    if (!p.ok) return res.status(502).json({ error: 'registry_unavailable', message: p.error });
    return res.json(p);
  }

  async function install(req, res) {
    const id = toolOf(req, res); if (!id) return;
    if (!(await gate(req, res))) return;
    const approvalId = req.body?.approval_id ? String(req.body.approval_id) : null;
    if (approvalId) {
      const why = await approvalOk(req, approvalId, id);
      if (why) return res.status(403).json({ error: 'approval_invalid', message: `Not installed: ${why}.` });
      usedApprovals.add(approvalId);
    }
    const p = await installer.plan(id);
    if (!p.ok) return res.status(502).json({ error: 'registry_unavailable', message: p.error });
    const orgId = req.user?.org_id || null;
    const by = req.user?.id || 'unknown';
    const job = { id: newId(), org_id: orgId, tool: id, state: 'running', started_at: now(), plan: p };
    remember(job);
    const base = { org_id: orgId, tool: id, package: p.package, version: p.version, source: p.source, job_id: job.id, requested_by: by, approval_id: approvalId };
    safeAudit({ from: `human.${by}`, intent: 'quox.provider.cli.install', corr: job.id, payload: { ...base, download_mb: p.downloadMb ?? null } });
    (async () => {
      let r;
      try { r = await installer.install(id, { version: p.version }); } catch (e) { r = { ok: false, error: e.message }; }
      if (r.ok) { try { await refreshClaudeProbe(); } catch { /* the probe re-reads on its own within seconds */ } }
      Object.assign(job, { state: r.ok ? 'done' : 'failed', ok: !!r.ok, version: r.version || null, path: r.path || null, error: r.ok ? null : r.error, finished_at: now() });
      safeAudit({ from: 'service.collector', intent: r.ok ? 'quox.provider.cli.installed' : 'quox.provider.cli.install_failed', corr: job.id, payload: { ...base, ok: !!r.ok, installed_version: r.version || null, error: r.ok ? null : String(r.error || '').slice(0, 500) } });
    })();
    return res.status(202).json({ ok: true, job_id: job.id, plan: p });
  }

  async function job(req, res) {
    const j = jobs.get(String(req.params?.id || ''));
    if (!j || j.org_id !== (req.user?.org_id || null)) return res.status(404).json({ error: 'not_found' });
    const { plan: p, ...rest } = j;
    return res.json({ ...rest, package: p?.package, planned_version: p?.version });
  }

  return { status, plan, install, job };
}

module.exports = { createProviderCliHandlers };
