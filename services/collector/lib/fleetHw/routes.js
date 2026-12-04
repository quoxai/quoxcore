'use strict';

/**
 * Fleet hardware health REST (HYPERION-NEXT P10).
 *
 *   GET  /api/v1/fleet/hw                 latest report summary for every bare-metal host + poller state
 *   GET  /api/v1/fleet/hw/events          SEL events (?since=1d|ISO &host= &severity= &limit=)
 *   GET  /api/v1/fleet/hw/report          the weekly hardware report (?days=n default 7, or ?since=ISO)   HYPERION-NEXT P11
 *   GET  /api/v1/fleet/hw/report/schedule the org's weekly report delivery schedule + scheduler state       operator org
 *   PUT  /api/v1/fleet/hw/report/schedule { enabled?, day?, hour? }                       operator org, human org admin
 *   POST /api/v1/fleet/hw/report/send     deliver the weekly report to the org inbox now, returns the item id   human
 *                                         and the Telegram ping outcome (telegram: { ok, status, reason? })
 *   GET  /api/v1/fleet/hw/:host           the full latest report for one host
 *   POST /api/v1/fleet/hw/refresh         run a collection now (allowlisted reads only); body { hosts?: [] }
 *   GET  /api/v1/fleet/hw/parts           the hardware parts ("shopping") list: open items, ?all=1 includes fitted/dropped
 *   POST /api/v1/fleet/hw/parts           add a part by hand { host, part, part_number?, reason?, priority? }   human only
 *   PATCH /api/v1/fleet/hw/parts/:id      { status?, priority?, part_number?, note? }                          human only
 *
 * Org comes from the verified caller only (req.user, or a service call's X-Org-Id), never from the query or body.
 * The hardware is the instance operator's: the GETs sit behind the fleet route gate (another org gets an honest empty
 * fleet) and refresh behind the operator gate (another org is refused, nothing runs).
 */

const HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,62}|\d{1,3}(?:\.\d{1,3}){3})$/;
const PART_ID_RE = /^HWP_[0-9A-F]{16}$/;

/** Same check as the VM pool lease (utils/httpAuth requireHumanActor): agents and service keys are refused. */
function defaultRequireHumanActor(req, res, message = 'This action requires a human') {
  if (require('../../utils/actorType.js').deriveActorType(req) === 'human') return true;
  res.status(403).json({ error: message });
  return false;
}

/** Same check as the VM pool config PUT (utils/httpAuth requireHumanAdmin): a human owner/admin, never agent or service. */
function defaultRequireHumanAdmin(req, res, message = 'Human admin required') {
  return require('../../utils/httpAuth.js').requireHumanAdmin(req, res, message);
}

function callerOrg(req) {
  if (req.user) return req.user.org_id || req.user.orgId || null;
  if (req.service) { const h = req.headers && req.headers['x-org-id']; return h ? String(h) : null; }
  return null;
}

/** "1d" / "12h" / "30m" / "2w" / ISO -> ISO, or null when unparseable. */
function parseSince(v, now = Date.now()) {
  if (v === undefined || v === null || v === '') return undefined;
  const m = /^(\d{1,4})([mhdw])$/.exec(String(v).trim());
  if (m) return new Date(now - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[m[2]]).toISOString();
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function summarise(r) {
  return {
    host: r.host,
    overall: r.overall,
    checked_at: r.checked_at,
    model: r.model || null,
    components: r.components,
    findings: (r.findings || []).filter((f) => f.severity !== 'info').length,
    faults: (r.findings || []).filter((f) => f.severity === 'fault').length,
    warns: (r.findings || []).filter((f) => f.severity === 'warn').length,
    top: (r.findings || []).filter((f) => f.severity !== 'info').slice(0, 3).map((f) => ({ severity: f.severity, component: f.component, title: f.title })),
    dimms: r.dimms ? { count: r.dimms.count, total_gb: r.dimms.total_gb } : null,
    gaps: r.gaps || [],
  };
}

function registerFleetHwRoutes(app, { auth = () => (_q, _s, n) => n(), readGates = [], writeGates = [], getStore = () => require('./store.js'), getCollect = () => require('./collect.js').collect, getPoller = () => null, getAlertsEnabled = () => require('./alerts.js').alertsEnabled(), requireHumanActor = defaultRequireHumanActor, requireHumanAdmin = defaultRequireHumanAdmin, getNow = () => Date.now(), getNotify = () => require('../inboxMint.js').mintInboxItem, getTelegram = () => undefined, getWeeklyScheduler = () => null, scheduleGates = writeGates } = {}) {
  const needOrg = (req, res) => {
    const org = callerOrg(req);
    if (!org) { res.status(400).json({ success: false, error_code: 'no_org', error: 'The calling organisation could not be established.' }); return null; }
    return org;
  };

  app.get('/api/v1/fleet/hw', auth(), ...readGates, (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    try {
      const reports = getStore().latest(org);
      const hosts = reports.map(summarise);
      const by = (o) => hosts.filter((h) => h.overall === o).length;
      const poller = getPoller();
      res.json({ success: true, count: hosts.length, overall: { fault: by('fault'), warn: by('warn'), ok: by('ok'), unknown: by('unknown') }, hosts, poller: poller ? poller.status() : null, alerts: { enabled: !!getAlertsEnabled(), env_flag: 'FLEET_HW_ALERTS' } });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.get('/api/v1/fleet/hw/events', auth(), ...readGates, (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    const since = parseSince(req.query.since);
    if (since === null) return res.status(400).json({ success: false, error: 'since must be like 1d, 12h, 30m, 2w or an ISO time' });
    const host = req.query.host ? String(req.query.host) : undefined;
    if (host && !HOST_RE.test(host)) return res.status(400).json({ success: false, error: 'host is not a safe short hostname' });
    const severity = req.query.severity ? String(req.query.severity) : undefined;
    if (severity && !['fault', 'warn', 'info'].includes(severity)) return res.status(400).json({ success: false, error: 'severity must be fault, warn or info' });
    try {
      const events = getStore().events(org, { since, host, severity, limit: req.query.limit });
      res.json({ success: true, count: events.length, since: since || null, events });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // HYPERION-NEXT P11: the weekly report. Registered before /:host so 'report' is never read as a host name.
  app.get('/api/v1/fleet/hw/report', auth(), ...readGates, (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    const bad = (error) => res.status(400).json({ success: false, error_code: 'invalid', error });
    const now = getNow();
    const hasDays = req.query.days !== undefined && req.query.days !== '';
    const hasSince = req.query.since !== undefined && req.query.since !== '';
    if (hasDays && hasSince) return bad('give days or since, not both');
    let since;
    if (hasSince) {
      since = parseSince(req.query.since, now);
      if (!since) return bad('since must be an ISO time (or like 7d, 2w)');
      if (Date.parse(since) >= now) return bad('since must be in the past');
    } else {
      const days = hasDays ? String(req.query.days) : '7';
      if (!/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 90) return bad('days must be a whole number from 1 to 90');
      since = new Date(now - Number(days) * 86400e3).toISOString();
    }
    try {
      const store = getStore();
      const report = require('./weekly.js').buildWeeklyReport({
        latestReports: store.latest(org),
        historyByHost: store.reportsAround(org, since),
        events: store.newEvents(org, since),
        parts: store.listParts(org),
        since, until: new Date(now).toISOString(),
      });
      res.json({ success: true, ...report });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // HYPERION-NEXT P11 (scheduled delivery): the weekly report schedule and send-now. The report goes to the instance
  // operator org's inbox, so all three sit behind the operator gate; another org is refused, nothing read or sent.
  const scheduleView = (org) => {
    const sched = require('./weeklySchedule.js');
    const schedule = getStore().getReportSchedule(org);
    const scheduler = getWeeklyScheduler();
    const st = scheduler ? scheduler.status() : null;
    const now = getNow();
    return {
      schedule,
      scheduler: st || { enabled: false, armed: false, env_flag: 'FLEET_HW_WEEKLY' },
      delivering: !!(schedule.enabled && st && st.armed),
      next_slot_at: new Date(sched.nextSlot(now, schedule)).toISOString(),
      due: sched.dueState(schedule, now),
    };
  };

  app.get('/api/v1/fleet/hw/report/schedule', auth(), ...scheduleGates, (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    try { res.json({ success: true, ...scheduleView(org) }); } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.put('/api/v1/fleet/hw/report/schedule', auth(), ...scheduleGates, (req, res) => {
    if (!requireHumanAdmin(req, res, 'Only a human org admin can change the weekly hardware report schedule')) return;
    const org = needOrg(req, res); if (!org) return;
    const b = req.body || {};
    const changes = {};
    for (const k of ['enabled', 'day', 'hour']) if (b[k] !== undefined) changes[k] = b[k];
    if (!Object.keys(changes).length) return res.status(400).json({ success: false, error_code: 'invalid', error: 'nothing to change: give enabled, day or hour' });
    try {
      getStore().setReportSchedule(org, changes, actorId(req), new Date(getNow()).toISOString());
      res.json({ success: true, ...scheduleView(org) });
    } catch (e) { partsFail(res, e); }
  });

  app.post('/api/v1/fleet/hw/report/send', auth(), ...scheduleGates, async (req, res) => {
    if (!requireHumanActor(req, res, 'Sending the weekly hardware report requires a human caller')) return;
    const org = needOrg(req, res); if (!org) return;
    try {
      // The Telegram ping (best-effort, result.telegram) goes to the caller's own saved chat; it never fails the delivery.
      const r = await require('./weeklySchedule.js').sendWeeklyReport(org, { store: getStore(), notify: getNotify(), telegram: getTelegram(), userId: actorId(req), now: getNow(), scheduled: false });
      if (r.empty) return res.status(409).json({ success: false, error_code: 'no_reports', error: 'No hardware reports yet, so there is nothing to send. Run: quox fleet hw refresh' });
      if (!r.sent) return res.status(502).json({ success: false, error_code: 'delivery_failed', error: r.error, verdict: r.verdict });
      res.json({ success: true, item_id: r.item_id || null, verdict: r.verdict, ...(r.deduplicated ? { deduplicated: true } : {}), ...(r.telegram ? { telegram: r.telegram } : {}) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  app.post('/api/v1/fleet/hw/refresh', auth(), ...writeGates, async (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    const body = req.body || {};
    let hosts;
    if (body.hosts !== undefined) {
      if (!Array.isArray(body.hosts) || body.hosts.length > 100 || body.hosts.some((h) => typeof h !== 'string' || !HOST_RE.test(h))) {
        return res.status(400).json({ success: false, error: 'hosts must be a list of up to 100 short hostnames' });
      }
      hosts = body.hosts;
    } else if (typeof body.host === 'string') {
      if (!HOST_RE.test(body.host)) return res.status(400).json({ success: false, error: 'host is not a safe short hostname' });
      hosts = [body.host];
    }
    try {
      const actor = req.user && req.user.id ? String(req.user.id) : null;
      const r = await getCollect()(org, { hosts, deps: actor ? { actor } : undefined });
      const poller = getPoller();
      if (poller && hosts) poller.unretire(hosts);
      if (r && r.busy) return res.status(409).json(r);
      if (!r || r.success === false) return res.status(502).json(r || { success: false, error: 'collection failed' });
      res.json(r);
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  // Parts ("shopping") list. Registered before /:host so 'parts' is never read as a host name.
  const partsFail = (res, e) => (e && e.code === 'invalid'
    ? res.status(400).json({ success: false, error_code: 'invalid', error: e.message })
    : res.status(500).json({ success: false, error: e && e.message }));
  const actorId = (req) => (req.user && req.user.id ? String(req.user.id) : null);

  app.get('/api/v1/fleet/hw/parts', auth(), ...readGates, (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    const all = ['1', 'true', 'yes'].includes(String(req.query.all || '').toLowerCase());
    try {
      const parts = getStore().listParts(org, { all });
      res.json({ success: true, count: parts.length, all, parts });
    } catch (e) { partsFail(res, e); }
  });

  app.post('/api/v1/fleet/hw/parts', auth(), ...writeGates, (req, res) => {
    if (!requireHumanActor(req, res, 'Adding to the hardware parts list requires a human caller')) return;
    const org = needOrg(req, res); if (!org) return;
    const b = req.body || {};
    try {
      // Only the named fields: source is always manual here, the org is the caller's.
      const part = getStore().addPart(org, { host: b.host, part: b.part, part_number: b.part_number, reason: b.reason, priority: b.priority }, actorId(req));
      res.status(201).json({ success: true, part });
    } catch (e) { partsFail(res, e); }
  });

  app.patch('/api/v1/fleet/hw/parts/:id', auth(), ...writeGates, (req, res) => {
    if (!requireHumanActor(req, res, 'Changing the hardware parts list requires a human caller')) return;
    const org = needOrg(req, res); if (!org) return;
    const id = String(req.params.id || '');
    if (!PART_ID_RE.test(id)) return res.status(400).json({ success: false, error_code: 'invalid', error: 'id must look like HWP_ followed by 16 hex characters' });
    const b = req.body || {};
    const changes = {};
    for (const k of ['status', 'priority', 'part_number', 'note']) if (b[k] !== undefined) changes[k] = b[k];
    try {
      const part = getStore().setPart(org, id, changes, actorId(req));
      if (!part) return res.status(404).json({ success: false, error_code: 'not_found', error: `No part ${id} on this organisation's list` });
      res.json({ success: true, part });
    } catch (e) { partsFail(res, e); }
  });

  app.get('/api/v1/fleet/hw/:host', auth(), ...readGates, (req, res) => {
    const org = needOrg(req, res); if (!org) return;
    const host = String(req.params.host || '');
    if (!HOST_RE.test(host)) return res.status(400).json({ success: false, error: 'host is not a safe short hostname' });
    try {
      const store = getStore();
      const report = store.get(org, host);
      if (!report) return res.status(404).json({ success: false, error_code: 'not_found', error: `No hardware report for ${host} yet. Run: quox fleet hw refresh` });
      res.json({ success: true, report, baseline: store.getBaseline(org, host), history: store.history(org, host, { limit: 10 }) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });
}

module.exports = { registerFleetHwRoutes, parseSince, summarise, callerOrg };
