/**
 * Cross-plugin context for Wazuh incidents and Kuma incidents (WAZ P7). Read only, org scoped, best effort.
 *
 * Wazuh -> Kuma/deploys: for a Wazuh incident (or a `quox wazuh triage` group) on host H:
 *   maintenance  is a Kuma monitor of H in maintenance right now? Read from the org's OWN Kuma credential through the
 *                live-status read (lib/uptimeKuma/kumaLiveStatus.js, 30s cached, the same read `quox kuma status` uses).
 *                The instance public status page is NOT org scoped, so that answer is `unavailable`, never used.
 *                Kuma's maintenance list carries no monitor ids, so "at the last alert" comes from the snapshot taken
 *                at intake (level >= 12 only); otherwise it is null (unknown), never a guess.
 *   kuma         open Kuma incidents of this org whose target host is H (lib/uptimeKuma/kumaAlerts.js kuma_incidents).
 *   deploys      Wazuh agent deploys to H by this org in the 24h before the incident's last alert (wazuh.db deploy_log,
 *                org scoped, read with the STRICT reader so a broken store is `unavailable`, never "none").
 * A host matches by agent name (full or short) or agent IP against the monitor's host (lib/uptimeKuma/kumaCoverage.js
 * normHost / monitorHost). Every source answers { status: 'ok', ... } or { status: 'unavailable', reason }; a source
 * that fails or is absent is never reported as "nothing found".
 *
 * Kuma -> Wazuh: for a Kuma incident on host H, the Wazuh agent on H (connection status, lib/wazuhReads.js listAgents
 * with this org's credential) and this org's open Wazuh incidents on H, as one plain line.
 */

'use strict';

const { normHost } = require('./uptimeKuma/kumaCoverage');

const SOURCE_TIMEOUT_MS = 5000;
const DEPLOY_WINDOW_MS = 24 * 60 * 60 * 1000;
const SOURCES = ['maintenance', 'kuma', 'deploys'];
const FLAG = { maintenance: 'MAINT', kuma: 'KUMA-DOWN', deploys: 'DEPLOYED' };
const UNKNOWN_FLAG = { maintenance: 'MAINT?', kuma: 'KUMA?', deploys: 'DEPLOY?' };
const NON_HOST_IPS = new Set(['', 'any', '0.0.0.0', '127.0.0.1', '::1', '::']);

let _deployReader = null;
/** server.js wires the org-scoped strict deploy reader: (orgId, sinceIso) => rows (throws on failure). */
function setDeployReader(fn) { _deployReader = typeof fn === 'function' ? fn : null; }

const clip = (v, n) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, n));
const isIp = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || s.includes(':');

/** Lowercased names a host may be known by: full name, short name (before the first dot), and its IP. */
function hostKeys({ name, ip } = {}) {
  const keys = new Set();
  const n = normHost(String(name || ''));
  if (n) { keys.add(n); if (!isIp(n) && n.includes('.')) keys.add(n.split('.')[0]); }
  const i = normHost(String(ip || ''));
  if (i && !NON_HOST_IPS.has(i)) keys.add(i);
  return keys;
}

/** Does a monitor target / hostname / deploy host name the same host as these keys? */
function hostMatches(keys, candidate) {
  const c = normHost(String(candidate || ''));
  if (!c || !keys.size) return false;
  if (keys.has(c)) return true;
  return !isIp(c) && c.includes('.') && keys.has(c.split('.')[0]);
}

function withTimeout(p, ms, label) {
  let t;
  return Promise.race([
    Promise.resolve().then(() => p),
    new Promise((_r, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

const unavailable = (reason) => ({ status: 'unavailable', reason: clip(reason, 160) || 'unavailable' });

function defaultDeps(over = {}) {
  return {
    now: over.now || (() => Date.now()),
    timeoutMs: over.timeoutMs || SOURCE_TIMEOUT_MS,
    kumaStatus: over.kumaStatus || ((orgId) => require('./uptimeKuma/kumaLiveStatus').getOrgKumaStatus({ orgId })),
    kumaIncidents: over.kumaIncidents || (async (orgId) => require('./uptimeKuma/kumaAlerts').listIncidents(orgId, { open: true, limit: 200 })),
    // `deploysSince: undefined` in deps means "use the wired reader"; none wired is unavailable.
    deploysSince: over.deploysSince || (_deployReader ? (orgId, sinceIso) => _deployReader(orgId, sinceIso) : null),
  };
}

/**
 * Load every source once for this org. sinceMs bounds the deploy read (default: 24h before now).
 * @returns {Promise<{maintenance, kuma, deploys}>} each { status:'ok', ... } | { status:'unavailable', reason }
 */
async function loadSources(orgId, over = {}, { sinceMs } = {}) {
  if (!orgId) throw Object.assign(new Error('orgId required'), { code: 'org_required' });
  const d = defaultDeps(over);
  const nowMs = d.now();
  const [maintenance, kuma, deploys] = await Promise.all([
    (async () => {
      try {
        const r = await withTimeout(d.kumaStatus(orgId), d.timeoutMs, 'Uptime Kuma status');
        // WAZ-11: no Kuma of the org's own (no credential) is still unknown, but it is marked configured:false so the
        // flag text does not print MAINT? on every row of an org that never set Kuma up.
        if (r && r.success === false && r.error_code === 'not_configured') return { ...unavailable('Uptime Kuma is not configured for this org'), configured: false };
        if (!r || r.success === false) return unavailable(`Uptime Kuma: ${(r && (r.error || r.error_code)) || 'no answer'}`);
        if (r.source !== 'vault') return { ...unavailable('no Uptime Kuma credential for this org (the public status page is not org scoped)'), configured: false };
        if (!Array.isArray(r.monitors)) return unavailable('Uptime Kuma answer had no monitors');
        return { status: 'ok', monitors: r.monitors.map((m) => ({ id: m.id, name: clip(m.name, 120), target: m.target || '', state: m.state })) };
      } catch (err) { return unavailable(`Uptime Kuma: ${err && err.message}`); }
    })(),
    (async () => {
      try {
        const rows = await withTimeout(d.kumaIncidents(orgId), d.timeoutMs, 'Kuma incidents');
        if (!Array.isArray(rows)) return unavailable('Kuma incident store answered nothing');
        return { status: 'ok', incidents: rows.filter((i) => i && i.open !== false && !i.closed_at).map((i) => ({ id: i.id, monitor_name: clip(i.monitor_name, 120), target: i.target || '', opened_at: i.opened_at })) };
      } catch (err) { return unavailable(`Kuma incidents: ${err && err.message}`); }
    })(),
    (async () => {
      if (!d.deploysSince) return unavailable('Wazuh deploy log is not wired on this collector');
      try {
        const since = new Date((typeof sinceMs === 'number' ? sinceMs : nowMs) - DEPLOY_WINDOW_MS).toISOString();
        const rows = await withTimeout(d.deploysSince(orgId, since), d.timeoutMs, 'Wazuh deploy log');
        if (!Array.isArray(rows)) return unavailable('Wazuh deploy log answered nothing');
        return { status: 'ok', rows: rows.map((r) => ({ hostname: r.hostname || '', ip: r.ip || '', success: deployOk(r.success), deployed_at: r.deployed_at })) };
      } catch (err) { return unavailable(`Wazuh deploy log: ${err && err.message}`); }
    })(),
  ]);
  return { maintenance, kuma, deploys, loaded_at: new Date(nowMs).toISOString() };
}

/** WAZ-11 (NEW-F): deploy_log.success is a sqlite INTEGER (0/1); accept booleans and '1'/'true' too, nothing else is success. */
const deployOk = (v) => v === true || v === 1 || v === '1' || (typeof v === 'string' && v.trim().toLowerCase() === 'true');

const sqliteMs = (s) => { const t = Date.parse(String(s || '').includes('T') ? s : `${String(s).replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : NaN; };

/**
 * Context for one host. `who` = { name, ip, last_seen }. `snapshot` = the intake snapshot (if any) for at_last_seen.
 */
function contextForHost(who, sources, { nowMs = Date.now(), snapshot = null } = {}) {
  const keys = hostKeys(who);
  const out = { checked_at: new Date(nowMs).toISOString() };
  const lastMs = Date.parse(who.last_seen);
  const snapAtLast = snapshot && snapshot.maintenance && snapshot.maintenance.status === 'ok' && snapshot.last_seen === who.last_seen ? !!snapshot.maintenance.now : null;

  const m = sources.maintenance;
  if (!m || m.status !== 'ok') out.maintenance = { ...(m || unavailable('not loaded')), at_last_seen: snapAtLast };
  else {
    const mine = m.monitors.filter((x) => hostMatches(keys, x.target));
    const inMaint = mine.filter((x) => x.state === 'maintenance');
    out.maintenance = { status: 'ok', now: inMaint.length > 0, at_last_seen: snapAtLast, monitors: inMaint.map((x) => x.name), host_monitors: mine.length };
  }

  const k = sources.kuma;
  if (!k || k.status !== 'ok') out.kuma = k || unavailable('not loaded');
  else out.kuma = { status: 'ok', open: k.incidents.filter((i) => hostMatches(keys, i.target)).map((i) => ({ id: i.id, monitor_name: i.monitor_name, opened_at: i.opened_at })) };

  const dl = sources.deploys;
  if (!dl || dl.status !== 'ok') out.deploys = dl || unavailable('not loaded');
  else {
    const floor = (Number.isFinite(lastMs) ? lastMs : nowMs) - DEPLOY_WINDOW_MS;
    out.deploys = { status: 'ok', recent: dl.rows.filter((r) => (hostMatches(keys, r.hostname) || hostMatches(keys, r.ip)) && sqliteMs(r.deployed_at) >= floor).slice(0, 5).map((r) => ({ at: r.deployed_at, success: r.success, hostname: r.hostname })) };
  }

  out.flags = [];
  if (out.maintenance.status === 'ok' && out.maintenance.now) out.flags.push(FLAG.maintenance);
  if (out.kuma.status === 'ok' && out.kuma.open.length) out.flags.push(FLAG.kuma);
  // WAZ-11 (NEW-F): only a SUCCESSFUL deploy sets DEPLOYED (and so the noise path); failed ones stay in recent as context.
  if (out.deploys.status === 'ok' && out.deploys.recent.some((r) => r.success === true)) out.flags.push(FLAG.deploys);
  out.unavailable = SOURCES.filter((s) => out[s].status !== 'ok');
  out.not_configured = notConfigured(out);
  return out;
}

/** WAZ-11: unavailable sources the org never set up (configured:false), which the flag text leaves out. */
function notConfigured(src) {
  return SOURCES.filter((s) => src[s] && src[s].status !== 'ok' && src[s].configured === false);
}

/** Context for a Wazuh incident row (shaped). */
function contextFor(inc, sources, opts = {}) {
  return contextForHost({ name: inc.agent_name, ip: inc.agent_ip, last_seen: inc.last_seen }, sources, { ...opts, snapshot: opts.snapshot !== undefined ? opts.snapshot : inc.context_at_intake || null });
}

/** Every source unavailable with one reason (a context failure must never fail the caller's read). */
function allUnavailable(reason, nowMs = Date.now()) {
  const u = unavailable(reason);
  return { checked_at: new Date(nowMs).toISOString(), maintenance: { ...u, at_last_seen: null }, kuma: u, deploys: u, flags: [], unavailable: [...SOURCES] };
}

/** One load, then a context per incident. */
async function contextForIncidents(orgId, incidents, over = {}) {
  const list = Array.isArray(incidents) ? incidents : [];
  if (!list.length) return [];
  const sources = await loadSources(orgId, over);
  const nowMs = (over.now || (() => Date.now()))();
  return list.map((i) => contextFor(i, sources, { nowMs }));
}

/** The intake check for one incident (wazuhAlerts' context provider). */
async function contextForIntake(orgId, inc, over = {}) {
  const sources = await loadSources(orgId, over);
  const nowMs = (over.now || (() => Date.now()))();
  const c = contextFor(inc, sources, { nowMs, snapshot: null });
  // At intake the last alert IS now.
  if (c.maintenance.status === 'ok') c.maintenance.at_last_seen = c.maintenance.now;
  c.last_seen = inc.last_seen;
  return c;
}

/** Short CLI-ready flag text: flags, then SRC? for each source that could not answer. */
function flagText(ctx) {
  if (!ctx) return '-';
  const skip = new Set(Array.isArray(ctx.not_configured) ? ctx.not_configured : []);
  const parts = [...(ctx.flags || []), ...(ctx.unavailable || []).filter((s) => !skip.has(s)).map((s) => UNKNOWN_FLAG[s] || `${s}?`)];
  return parts.length ? parts.join(' ') : '-';
}

/** Add `context` to every triage group (per agent, flags unioned). A non-success body is returned untouched. */
async function decorateTriage(orgId, body, over = {}) {
  if (!body || body.success === false || !Array.isArray(body.groups)) return body;
  const nowMs = (over.now || (() => Date.now()))();
  let sources;
  try { sources = await loadSources(orgId, over); } catch (err) {
    const u = allUnavailable(`context: ${err && err.message}`, nowMs);
    return { ...body, groups: body.groups.map((g) => ({ ...g, context: { flags: [], unavailable: u.unavailable, hosts: [] } })) };
  }
  const groups = body.groups.map((g) => {
    const hosts = (g.agents || []).map((a) => {
      const c = contextForHost({ name: a.name, last_seen: g.last_seen }, sources, { nowMs });
      return { name: a.name, flags: c.flags, maintenance: c.maintenance, kuma: c.kuma, deploys: c.deploys };
    });
    const flags = [...new Set(hosts.flatMap((h) => h.flags))].sort((a, b) => Object.values(FLAG).indexOf(a) - Object.values(FLAG).indexOf(b));
    const unav = SOURCES.filter((s) => sources[s].status !== 'ok');
    return { ...g, context: { flags, unavailable: unav, not_configured: notConfigured(sources), hosts } };
  });
  return { ...body, groups };
}

// ---------------------------------------------------------------------------
// Kuma -> Wazuh
// ---------------------------------------------------------------------------

function incidentBit(i) {
  return `rule ${i.rule_id} level ${i.level} ${clip(i.rule_description, 60)}`.trim();
}

/**
 * The Wazuh picture for a Kuma incident's host. Never throws.
 * deps: { listAgents(orgId) -> {status, body}, wazuhIncidents(orgId) -> rows }
 */
async function wazuhPictureForKuma(orgId, kumaInc, deps = {}) {
  const checkedAt = new Date().toISOString();
  const host = normHost(String((kumaInc && (kumaInc.target || kumaInc.hostname)) || ''));
  if (!orgId) return { status: 'unavailable', reason: 'no org', summary: 'Wazuh: unavailable (no org)', checked_at: checkedAt };
  if (!host) return { status: 'no_host', summary: 'Wazuh: this monitor has no host to look up', checked_at: checkedAt };
  const timeoutMs = deps.timeoutMs || SOURCE_TIMEOUT_MS;
  const listAgents = deps.listAgents || ((o) => require('./wazuhReads').listAgents(o, { limit: '500' }));
  const wazuhIncidents = deps.wazuhIncidents || (async (o) => require('./wazuhAlerts').listIncidents(o, { open: true, limit: 200 }));
  const target = new Set([host]);

  let agent;
  try {
    const r = await withTimeout(listAgents(orgId), timeoutMs, 'Wazuh agents');
    const items = r && r.status === 200 && r.body && r.body.data && Array.isArray(r.body.data.affected_items) ? r.body.data.affected_items : null;
    if (!items) agent = unavailable(r && r.status === 404 ? 'Wazuh is not configured for this org' : `Wazuh manager: ${(r && r.body && (r.body.message || r.body.error)) || `HTTP ${r && r.status}`}`);
    else {
      const hit = items.find((a) => { const k = hostKeys({ name: a.name, ip: a.ip }); return [...target].some((h) => hostMatches(k, h)); });
      agent = { status: 'ok', match: hit ? { id: String(hit.id), name: clip(hit.name, 120), status: hit.status || 'unknown' } : null };
    }
  } catch (err) { agent = unavailable(`Wazuh manager: ${err && err.message}`); }

  let incidents;
  try {
    const rows = await withTimeout(wazuhIncidents(orgId), timeoutMs, 'Wazuh incidents');
    const keysOf = (i) => hostKeys({ name: i.agent_name, ip: i.agent_ip });
    const agentName = agent.status === 'ok' && agent.match ? agent.match.name : null;
    const mine = (rows || []).filter((i) => hostMatches(keysOf(i), host) || (agentName && hostMatches(keysOf(i), agentName)))
      .sort((a, b) => (b.level - a.level) || String(b.last_seen).localeCompare(String(a.last_seen)));
    incidents = { status: 'ok', open: mine.slice(0, 10).map((i) => ({ id: i.id, rule_id: i.rule_id, level: i.level, rule_description: clip(i.rule_description, 120) })), total: mine.length };
  } catch (err) { incidents = unavailable(`Wazuh incidents: ${err && err.message}`); }

  let lead;
  if (agent.status !== 'ok') lead = `Wazuh: agent status unavailable (${agent.reason})`;
  else if (!agent.match) lead = `Wazuh: no agent found for ${host}`;
  else lead = `Wazuh: agent ${agent.match.name} ${agent.match.status}`;
  let tail;
  if (incidents.status !== 'ok') tail = 'open incidents unavailable';
  else if (!incidents.total) tail = '0 open incidents';
  else tail = `${incidents.total} open incident${incidents.total === 1 ? '' : 's'} (${incidents.open.slice(0, 3).map(incidentBit).join('; ')}${incidents.total > 3 ? '; ...' : ''})`;
  const status = agent.status === 'ok' && incidents.status === 'ok' ? 'ok' : (agent.status === 'ok' || incidents.status === 'ok' ? 'partial' : 'unavailable');
  return { status, host, agent, incidents, summary: clip(`${lead}, ${tail}`, 400), checked_at: checkedAt };
}

module.exports = {
  loadSources, contextFor, contextForHost, contextForIncidents, contextForIntake, decorateTriage, allUnavailable, flagText,
  wazuhPictureForKuma, setDeployReader, hostKeys, hostMatches, SOURCES, FLAG, DEPLOY_WINDOW_MS,
};
