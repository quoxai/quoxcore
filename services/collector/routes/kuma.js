/**
 * kuma: org-scoped Uptime Kuma monitor management routes (NQ-KUMA P2).
 *
 *   GET    /api/v1/kuma/board                 (?limit=1..100 beats, default 50; ?fresh=1 org admin only) heartbeat bars, ping and 24h/30d uptime per monitor for `quox kuma board` (NQ-KUMA-11; read)
 *   GET    /api/v1/kuma/monitors              list   (read)
 *   GET    /api/v1/kuma/monitors/:id          one    (read)
 *   GET    /api/v1/kuma/status                (?fresh=1 bypasses the 30s cache) live state from the ORG's vault Kuma (NQ-KUMA-3; falls back to the status page only with no credential; `source` says which). ?down=1 for not-up only
 *   POST   /api/v1/kuma/monitors              add    (write, HIGH)
 *   PATCH  /api/v1/kuma/monitors/:id          edit   (write, HIGH)
 *   POST   /api/v1/kuma/monitors/:id/pause    pause  (write, MEDIUM)
 *   POST   /api/v1/kuma/monitors/:id/resume   resume (write, MEDIUM)
 *   POST   /api/v1/kuma/monitors/:id/wire-alerts   attach the default Quox alert (write, MEDIUM)
 *   DELETE /api/v1/kuma/monitors/:id          delete (write, HIGH)
 *   POST   /api/v1/kuma/diagnose              why is it down (NQ-KUMA P5; read-only checks, org member)
 *   POST   /api/v1/kuma/hooks/:hookId/connect   register the hook in Kuma as a default webhook notification (admin, human; MEDIUM, approval-gated)
 *   GET    /api/v1/kuma/incidents/:id         one incident including its diagnosis and (WAZ P7) the Wazuh picture for its host
 *   GET    /api/v1/kuma/coverage              fleet + domains vs monitors (NQ-KUMA P6)
 *   POST   /api/v1/kuma/coverage/propose      file gated add proposals for unwatched items (admin, human)
 *   POST   /api/v1/kuma/sla                   generate a signed uptime report (NQ-KUMA P7; read-only on Kuma, org member)
 *   GET    /api/v1/kuma/sla                   list this org's reports
 *   GET    /api/v1/kuma/sla/:id               the signed bundle (report, sha256, signature) for offline verify
 *   GET    /api/v1/kuma/sla/:id/verify        recompute the hash and check the signature
 *   GET    /api/v1/kuma/maintenance           maintenance windows (read; NQ-KUMA P8)
 *   POST   /api/v1/kuma/maintenance           open a one-off window (admin; approval-gated)
 *   POST   /api/v1/kuma/maintenance/:id/end   end a window early (admin; approval-gated)
 *   GET    /api/v1/kuma/status-incidents/:incidentId/draft    customer-safe status-page draft (read)
 *   POST   /api/v1/kuma/status-incidents/:incidentId/publish  post it to the status page (admin; HIGH, approval-gated)
 *   POST   /api/v1/kuma/status-incidents/resolve              unpin the status-page incident (admin; HIGH, approval-gated)
 *
 * The org is ALWAYS the authenticated principal's (req.user.org_id); a body or query org is
 * ignored. The Kuma credential is resolved from that org's vault per request (never cached
 * here). Writes go through the house approval gate (lib/approvalGate.js withApprovalGate, via
 * lib/uptimeKuma/kumaMonitors.js): the response is 202 awaiting_approval with the approval id,
 * and the effect (plus its AEE envelope) happens only after a human approves in the inbox.
 *
 * Writes also need a human admin/owner role. An internal service key carries no org, so it is
 * refused (org_required): agents reach Kuma through the kuma_* tools, not these routes.
 */

'use strict';

const express = require('express');
const { kumaRead, kumaWrite, WRITE_OPS } = require('../lib/uptimeKuma/kumaMonitors');
const alerts = require('../lib/uptimeKuma/kumaAlerts');
const diagnose = require('../lib/uptimeKuma/kumaDiagnose');
const coverage = require('../lib/uptimeKuma/kumaCoverage');
const slaReports = require('../lib/uptimeKuma/kumaSlaReports');
const maintenance = require('../lib/uptimeKuma/kumaMaintenance');
const statusIncident = require('../lib/uptimeKuma/kumaStatusIncident');
const { getOrgKumaStatus } = require('../lib/uptimeKuma/kumaLiveStatus');
const hookConnect = require('../lib/uptimeKuma/kumaHookConnect');
const { getOrgKumaBoard } = require('../lib/uptimeKuma/kumaBoard');

const STATUS_BY_CODE = {
  invalid_input: 400,
  not_found: 404,
  org_required: 403,
  lease_required: 403,
  not_configured: 422,
  vault_unavailable: 503,
  auth_failed: 502,
  unreachable: 502,
  timeout: 504,
  kuma_error: 502,
  store_unavailable: 503,
};

function orgOf(req) {
  const o = req.user && (req.user.org_id || req.user.orgId);
  return typeof o === 'string' && o ? o : null;
}

function ctxOf(req) {
  const u = req.user || {};
  return {
    orgId: orgOf(req),
    userId: u.id || null,
    actorAddress: u.email ? `human.${u.email}` : (u.id ? `human.${u.id}` : undefined),
    requestedBy: u.email || u.id || null,
  };
}

function send(res, result, { okStatus = 200 } = {}) {
  if (result && result.pending) {
    return res.status(202).json({
      status: 'awaiting_approval',
      approval_id: result.approvalId || null,
      inbox_item_id: result.inbox_item_id || null,
      message: result.message || 'Awaiting human approval before this change is applied.',
    });
  }
  if (result && result.success) {
    const { success, ...rest } = result;
    return res.status(okStatus).json(rest);
  }
  const code = result && result.error_code;
  return res.status(STATUS_BY_CODE[code] || 403).json({ error: (result && result.error) || 'refused', ...(code ? { error_code: code } : {}) });
}

function createKumaRouter(deps = {}) {
  const router = express.Router();

  function requireOrg(req, res, next) {
    if (!orgOf(req)) return res.status(403).json({ error: 'organisation required', error_code: 'org_required' });
    return next();
  }

  function requireAdmin(req, res, next) {
    const role = req.user && req.user.dashboardRole;
    if (role !== 'admin' && role !== 'owner') {
      return res.status(403).json({ error: 'admin role required to change Uptime Kuma monitors', error_code: 'admin_required' });
    }
    return next();
  }

  router.get('/status', requireOrg, async (req, res) => {
    const r = await getOrgKumaStatus(ctxOf(req), { onlyDown: /^(1|true)$/i.test(String(req.query.down || '')), fresh: /^(1|true)$/i.test(String(req.query.fresh || '')), deps });
    if (r && r.success === false) {
      const code = r.error_code || 'status_unavailable';
      return res.status(STATUS_BY_CODE[code] || 502).json({ success: false, error: r.error, error_code: code });
    }
    return res.json(r);
  });

  // NQ-KUMA-11: read-only, any org member (same scoping as /status). ?fresh=1 skips the 30s cache and opens a new
  // Kuma session, so only an org admin may ask for it (VULCAN); for anyone else it is ignored and the cache serves.
  router.get('/board', requireOrg, async (req, res) => {
    const role = req.user && req.user.dashboardRole;
    const fresh = (role === 'admin' || role === 'owner') && /^(1|true)$/i.test(String(req.query.fresh || ''));
    const r = await getOrgKumaBoard(ctxOf(req), { limit: req.query.limit, fresh, deps });
    if (!r || r.success === false) {
      const code = (r && r.error_code) || 'status_unavailable';
      return res.status(STATUS_BY_CODE[code] || 502).json({ success: false, error: (r && r.error) || 'Could not read Uptime Kuma', error_code: code });
    }
    return res.json(r);
  });

  router.get('/monitors', requireOrg, async (req, res) => {
    send(res, await kumaRead('list', {}, ctxOf(req), deps));
  });

  router.get('/monitors/:id', requireOrg, async (req, res) => {
    send(res, await kumaRead('get', { id: req.params.id }, ctxOf(req), deps));
  });

  router.post('/monitors', requireOrg, requireAdmin, async (req, res) => {
    send(res, await kumaWrite('add', { monitor: req.body }, ctxOf(req), deps), { okStatus: 201 });
  });

  router.patch('/monitors/:id', requireOrg, requireAdmin, async (req, res) => {
    send(res, await kumaWrite('edit', { id: req.params.id, changes: req.body }, ctxOf(req), deps));
  });

  router.post('/monitors/:id/pause', requireOrg, requireAdmin, async (req, res) => {
    send(res, await kumaWrite('pause', { id: req.params.id }, ctxOf(req), deps));
  });

  router.post('/monitors/:id/resume', requireOrg, requireAdmin, async (req, res) => {
    send(res, await kumaWrite('resume', { id: req.params.id }, ctxOf(req), deps));
  });

  router.post('/monitors/:id/wire-alerts', requireOrg, requireAdmin, async (req, res) => {
    send(res, await kumaWrite('wire-alerts', { id: req.params.id }, ctxOf(req), deps));
  });

  router.delete('/monitors/:id', requireOrg, requireAdmin, async (req, res) => {
    send(res, await kumaWrite('delete', { id: req.params.id }, ctxOf(req), deps));
  });

  // ---- NQ-KUMA P4: alert hooks (org admin, human) and incident reads ----
  const audit = (fn, intent, req, payload) => {
    try {
      const f = typeof fn === 'function' ? fn : null;
      if (!f) return;
      const c = ctxOf(req);
      f({ v: '1', ts: new Date().toISOString(), type: 'event', from: c.actorAddress || 'human.unknown', to: 'audit.kuma', intent,
        corr: `KUMA_HOOK_${Date.now()}`, reply_to: null, payload: { org_id: c.orgId, ...payload }, priority: 'normal', org_id: c.orgId });
    } catch (err) { console.error('[kuma] hook audit failed:', err && err.message); }
  };
  const requireHuman = (req, res, next) => {
    if (!(req.user && req.user.id)) return res.status(403).json({ error: 'a signed-in person is required to manage alert hooks', error_code: 'human_required' });
    return next();
  };
  const guarded = (fn) => (req, res) => {
    const fail = (err) => {
      console.error('[kuma] alerts route failed:', err && err.message);
      return res.status(503).json({ error: 'alert store unavailable', error_code: 'store_unavailable' });
    };
    try {
      const out = fn(req, res);
      return out && typeof out.then === 'function' ? out.catch(fail) : out;
    } catch (err) { return fail(err); }
  };

  router.get('/hooks', requireOrg, guarded((req, res) => {
    res.json({ hooks: alerts.listHooks(orgOf(req)) });
  }));

  router.post('/hooks', requireOrg, requireAdmin, requireHuman, guarded((req, res) => {
    const c = ctxOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const h = alerts.createHook(c.orgId, { label: body.label, createdBy: c.requestedBy });
    audit(deps.storeAuditEnvelope, 'quox.kuma.hook.create', req, { hook_id: h.hookId });
    // The only time the secret is ever shown.
    res.status(201).json({ hookId: h.hookId, secret: h.secret, path: h.path, label: h.label, created_at: h.created_at, secret_shown_once: true });
  }));

  router.delete('/hooks/:hookId', requireOrg, requireAdmin, requireHuman, guarded((req, res) => {
    const ok = alerts.deleteHook(orgOf(req), req.params.hookId);
    if (!ok) return res.status(404).json({ error: 'hook not found', error_code: 'not_found' });
    audit(deps.storeAuditEnvelope, 'quox.kuma.hook.delete', req, { hook_id: req.params.hookId });
    return res.json({ deleted: req.params.hookId });
  }));

  // NQ-KUMA-4 (quox#2217): register this hook in the org's Kuma as a default webhook notification. Held for human
  // approval (202) like every Kuma write; the hook secret is rotated into Kuma inside the approved effect and is
  // never in the request, the response or the card. Another org's hook id is a 404 with nothing filed.
  router.post('/hooks/:hookId/connect', requireOrg, requireAdmin, requireHuman, async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    send(res, await hookConnect.hookConnectWrite('connect', { hook_id: req.params.hookId, collector_url: b.collector_url, allow_http: b.allow_http === true }, ctxOf(req), deps));
  });

  router.get('/incidents', requireOrg, guarded(async (req, res) => {
    const open = ['1', 'true', 'yes'].includes(String(req.query.open || '').toLowerCase());
    await alerts.reconcileOrphanIncidents(orgOf(req), deps);
    res.json({ incidents: alerts.listIncidents(orgOf(req), { open, limit: req.query.limit }) });
  }));

  router.get('/incidents/:id', requireOrg, guarded((req, res) => {
    const org = orgOf(req);
    const inc = alerts.getIncident(org, req.params.id);
    if (!inc) return res.status(404).json({ error: 'incident not found', error_code: 'not_found' });
    const one = alerts.listIncidents(org, { limit: 200 }).find((i) => i.id === inc.id)
      || { id: inc.id, monitor_id: inc.monitor_id, monitor_name: inc.monitor_name, target: inc.target, opened_at: inc.opened_at, closed_at: inc.closed_at, open: !inc.closed_at, last_msg: inc.last_msg,
        wazuh: (() => { try { return inc.wazuh_context ? JSON.parse(inc.wazuh_context) : null; } catch { return null; } })() };
    return res.json({ incident: { ...one, diagnosis: alerts.getDiagnosis(org, inc.id) } });
  }));

  // NQ-KUMA P5: on-demand diagnosis. Read-only checks; the org is the principal's, never the body's.
  router.post('/diagnose', requireOrg, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const incidentId = typeof body.incident_id === 'string' ? body.incident_id.trim() : '';
    const monitorId = body.monitor_id !== undefined && body.monitor_id !== null ? String(body.monitor_id).trim() : '';
    if (!incidentId && !monitorId) return res.status(400).json({ error: 'incident_id or monitor_id is required', error_code: 'invalid_input' });
    try {
      const d = await diagnose.diagnoseByRef(orgOf(req), { incidentId: incidentId || undefined, monitorId: monitorId || undefined }, { trigger: 'manual' });
      return res.json({ diagnosis: d });
    } catch (err) {
      if (err && err.code === 'not_found') return res.status(404).json({ error: err.message, error_code: 'not_found' });
      if (err && err.code === 'invalid_input') return res.status(400).json({ error: err.message, error_code: 'invalid_input' });
      console.error('[kuma] diagnose failed:', err && err.message);
      return res.status(502).json({ error: 'diagnosis failed', error_code: 'diagnose_failed' });
    }
  });

  // NQ-KUMA P6: coverage audit (what should be watched vs the monitors). Org is the principal's. The propose
  // route files kuma_monitor_add approvals (never adds directly) and needs a signed-in org admin.
  router.get('/coverage', requireOrg, async (req, res) => {
    send(res, await coverage.coverageAudit(ctxOf(req), deps));
  });

  router.post('/coverage/propose', requireOrg, requireAdmin, requireHuman, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const items = Array.isArray(body.items) ? body.items.filter((n) => typeof n === 'string') : [];
    if (!items.length) return res.status(400).json({ error: 'items (the names of unwatched items) is required', error_code: 'invalid_input' });
    send(res, await coverage.proposeMissing(ctxOf(req), { names: items, dryRun: body.dry_run === true }, deps));
  });

  // NQ-KUMA P7: signed, verifiable SLA reports. The org is the principal's; a report id from another org is a 404.
  const slaStatus = { invalid_input: 400, no_monitors: 404, store_unavailable: 503 };
  router.post('/sla', requireOrg, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const c = ctxOf(req);
    try {
      const out = await (deps.slaGenerate || slaReports.generateReport)(c.orgId, {
        month: body.month, from: body.from, to: body.to, monitorIds: Array.isArray(body.monitor_ids) ? body.monitor_ids : undefined,
      }, c, deps);
      if (!out.success) return res.status(slaStatus[out.error_code] || STATUS_BY_CODE[out.error_code] || 502).json({ error: out.error, error_code: out.error_code });
      return res.status(201).json({ report_id: out.report_id, report_sha256: out.report_sha256, trust_anchored: out.trust_anchored, report: out.report, signature: out.signature, created_at: out.created_at });
    } catch (err) {
      console.error('[kuma] sla generate failed:', err && err.message);
      return res.status(503).json({ error: 'sla report unavailable', error_code: 'store_unavailable' });
    }
  });

  router.get('/sla', requireOrg, guarded((req, res) => {
    res.json({ reports: slaReports.listReports(orgOf(req), { limit: req.query.limit }) });
  }));

  router.get('/sla/:id', requireOrg, guarded((req, res) => {
    const b = slaReports.getReport(orgOf(req), req.params.id);
    if (!b) return res.status(404).json({ error: 'report not found', error_code: 'not_found' });
    return res.json(b);
  }));

  router.get('/sla/:id/verify', requireOrg, guarded((req, res) => {
    const v = slaReports.verifyStored(orgOf(req), req.params.id);
    if (!v) return res.status(404).json({ error: 'report not found', error_code: 'not_found' });
    return res.json(v);
  }));
  // NQ-KUMA P8: maintenance windows + customer-safe status-page incidents. The org is the principal's; every
  // write is held for human approval (202), the effect and its AEE envelope happen only after approval.
  router.get('/maintenance', requireOrg, async (req, res) => {
    send(res, await maintenance.maintenanceList(ctxOf(req), deps));
  });

  router.post('/maintenance', requireOrg, requireAdmin, async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const monitors = b.tag ? { tag: b.tag } : (b.monitors !== undefined ? b.monitors : b.monitor_ids);
    send(res, await maintenance.maintenanceWrite('open', { title: b.title, description: b.description, minutes: b.minutes, start: b.start, end: b.end, monitors }, ctxOf(req), deps), { okStatus: 201 });
  });

  router.post('/maintenance/:id/end', requireOrg, requireAdmin, async (req, res) => {
    send(res, await maintenance.maintenanceWrite('end', { id: req.params.id }, ctxOf(req), deps));
  });

  router.get('/status-incidents/:incidentId/draft', requireOrg, async (req, res) => {
    send(res, await statusIncident.statusIncidentDraft(req.params.incidentId, ctxOf(req)));
  });

  router.post('/status-incidents/resolve', requireOrg, requireAdmin, async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    send(res, await statusIncident.statusIncidentWrite('resolve', { slug: b.slug }, ctxOf(req), deps));
  });

  router.post('/status-incidents/:incidentId/publish', requireOrg, requireAdmin, async (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    send(res, await statusIncident.statusIncidentWrite('publish', { incident_id: req.params.incidentId, slug: b.slug }, ctxOf(req), deps), { okStatus: 201 });
  });

  return router;
}

module.exports = { createKumaRouter, router: createKumaRouter(), WRITE_OPS };
