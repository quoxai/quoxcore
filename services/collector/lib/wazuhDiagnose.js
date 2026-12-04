/**
 * Read-only host diagnosis for a high Wazuh incident (WAZ P7). The sibling of lib/uptimeKuma/kumaDiagnose.js's
 * inside checks: deterministic (no LLM), read only, bounded, and through the SAME governed boundary.
 *
 *  - The agent's host is mapped onto the Bastion fleet registry with kumaDiagnose's mapFleetHost / defaultFleetHosts
 *    (by host id, name or IP). A host that is not a managed fleet host is `no_host`: nothing runs.
 *  - Every command goes through the `ssh_exec` tool via executeTool, as VIGIL (`beacon`), the fleet-diagnosis agent
 *    kumaDiagnose uses, for the incident's org. ARGUS deliberately holds no ssh_exec (wazuhArgusP4 pins that), so
 *    ARGUS hands host reads to VIGIL (live 2026-11-05: as ARGUS every read was refused 'ssh_exec is not granted').
 *    There is no other exec path in this file.
 *  - AUTO (a level >= 12 alert, in the background): only commands on the shared fleet read-only allowlist
 *    (services/shared/fleetReadAllowlist.cjs, the classifier kumaDiagnose uses) are sent; the boundary runs those
 *    direct. Off-list reads are NOT sent (that would file an approval nobody asked for); they are recorded as
 *    `needs_approval`. A person's `quox wazuh incidents diagnose <id>` (a READ leaf since 2026-11-15) runs this
 *    same allowlist-only mode with trigger manual, so it never files an approval card.
 *  - MANUAL mode (every read sent to the ssh_exec boundary, off-list ones held by its approval gate, ids recorded) is
 *    kept for library callers; no route uses it.
 *
 * Output is scrubbed (kumaDiagnose scrubLine plus password/secret/key shapes), only a few parsed lines per check are
 * kept, and the whole result is bounded. The AEE envelope (wazuhAlerts.recordDiagnosis) carries check names only.
 */

'use strict';

const kd = require('./uptimeKuma/kumaDiagnose');

const EXEC_TIMEOUT_MS = 20000;
const LINE_MAX = 150;
const RESULT_MAX_JSON = 7000;

// Fixed command strings; the only variable part (the systemd unit) comes from UNIT_BY_GROUP, never from alert text.
const CHECKS = Object.freeze([
  { name: 'host_uptime', command: 'uptime', keep: 0 },
  { name: 'logged_in', command: 'w', keep: 5 },
  { name: 'auth_failures', command: 'journalctl _COMM=sshd -n 60 --since -1h --no-pager', keep: 3 },
  { name: 'listening_ports', command: 'ss -tlnp', keep: 8 },
  { name: 'top_processes', command: 'ps -eo pid,user,pcpu,pmem,comm --sort=-pcpu', keep: 6 },
  { name: 'last_logins', command: 'last -n 10 -w', keep: 6 },
]);

// Wazuh rule group -> the systemd unit worth a status read. First match wins.
const UNIT_BY_GROUP = Object.freeze([
  ['sshd', 'sshd'], ['apache', 'apache2'], ['nginx', 'nginx'], ['mysql', 'mysql'], ['postgresql', 'postgresql'],
  ['docker', 'docker'], ['postfix', 'postfix'], ['named', 'named'], ['vsftpd', 'vsftpd'],
]);

function unitForGroups(groups) {
  const g = (Array.isArray(groups) ? groups : []).map((x) => String(x).toLowerCase());
  for (const [group, unit] of UNIT_BY_GROUP) if (g.includes(group)) return unit;
  return null;
}

function checksFor(incident) {
  const list = CHECKS.map((c) => ({ ...c }));
  const unit = unitForGroups(incident && incident.rule_groups);
  if (unit) list.push({ name: 'unit_status', command: `systemctl status ${unit} --no-pager -n 0`, keep: 3, unit });
  return list;
}

/** kumaDiagnose's scrubber plus the credential shapes it does not cover. */
function scrub(line, max = LINE_MAX) {
  let t = kd.scrubLine(line, 400);
  t = t.replace(/\b(password|passphrase|secret|api[_-]?key|private[_-]?key|access[_-]?key)s?\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
  return t.slice(0, max);
}

function withTimeout(p, ms, label) {
  let t;
  return Promise.race([
    Promise.resolve().then(() => p),
    new Promise((_r, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

/** The governed exec boundary: the ssh_exec tool, as ARGUS, for this org. */
async function _defaultExec(orgId, hostId, command, { agentTools } = {}) {
  const tools = agentTools || require('./agentTools');
  return tools.executeTool('ssh_exec', { host: hostId, command }, { orgId, agentId: 'beacon', source: 'wazuh_diagnose', bastionTimeoutMs: EXEC_TIMEOUT_MS });
}

// The agent's own inventory (syscollector) through the org's Wazuh credential: { scan_time, ports:[{protocol,port,process}],
// processes:[name] }. Throws when either read fails, so the caller reports it instead of an empty inventory.
async function _defaultInventory(orgId, agentId) {
  const reads = require('./wazuhReads');
  const items = (r, what) => {
    if (!r || r.status !== 200 || !r.body || r.body.success === false) throw new Error(`${what} read failed${r && r.body && r.body.code ? ` (${r.body.code})` : ''}`);
    return (r.body.data && r.body.data.data && r.body.data.data.affected_items) || [];
  };
  const ports = items(await reads.listListeningPorts(orgId, { agent_id: agentId }), 'ports');
  const procs = items(await reads.listProcesses(orgId, { agent_id: agentId }), 'processes');
  const scans = [...ports, ...procs].map((x) => x && x.scan && x.scan.time).filter(Boolean).sort();
  return {
    scan_time: scans.length ? String(scans[scans.length - 1]) : null,
    ports: ports.map((p) => ({ protocol: p.protocol, port: p.local && p.local.port, process: p.process })),
    processes: procs.map((p) => p && p.name).filter(Boolean),
  };
}

function makeDeps(over = {}) {
  return {
    fleetHosts: over.fleetHosts || kd.defaultFleetHosts,
    exec: over.exec || ((o, h, c) => _defaultExec(o, h, c)),
    readClassifier: over.readClassifier || kd.readClassifier,
    inventory: over.inventory || _defaultInventory,
  };
}

const INVENTORY_AGENT_RE = /^[a-zA-Z0-9]{1,8}$/;

/** A host the org cannot read over the fleet: the Wazuh agent's own inventory, nothing run on the host. */
async function inventoryDiagnosis({ orgId, inc, who, base, checksList, deps }) {
  const noHost = `${who} is not a managed fleet host, so Quox cannot read it`;
  let inv;
  try { inv = await withTimeout(deps.inventory(orgId, String(inc.agent_id)), EXEC_TIMEOUT_MS, 'inventory'); } catch (err) {
    return { ...base, status: 'no_host', summary: `${noHost}, and the Wazuh agent inventory could not be read (${scrub(err && err.message, 100)}); nothing was run` };
  }
  const ports = Array.isArray(inv && inv.ports) ? inv.ports : [];
  const procs = Array.isArray(inv && inv.processes) ? inv.processes : [];
  const portLines = ports.slice(0, 10).map((p) => scrub(`${p.protocol || '?'} ${p.port ?? '?'}${p.process ? ` ${p.process}` : ''}`, 60));
  const counts = new Map();
  for (const n of procs) counts.set(String(n), (counts.get(String(n)) || 0) + 1);
  const common = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([n, k]) => scrub(k > 1 ? `${n} x${k}` : n, 40));
  const checks = [];
  for (const c of checksList) {
    if (c.name === 'listening_ports') checks.push({ name: c.name, status: 'ran', ok: null, detail: `${ports.length} listening port${ports.length === 1 ? '' : 's'} (Wazuh agent inventory)`, ...(portLines.length ? { lines: portLines } : {}) });
    else if (c.name === 'top_processes') checks.push({ name: c.name, status: 'ran', ok: null, detail: `${procs.length} processes (Wazuh agent inventory)${common.length ? `; most common: ${common.join(', ')}` : ''}` });
    else checks.push({ name: c.name, status: 'not_available', ok: null, detail: 'needs a read on the host itself; this host is not one Quox can read for this organisation' });
  }
  const when = inv && inv.scan_time ? ` at ${scrub(String(inv.scan_time), 30)}` : ' (scan time not reported)';
  const portsBit = `${ports.length} listening port${ports.length === 1 ? '' : 's'}${portLines.length ? ` (${portLines.slice(0, 5).join(', ')})` : ''}`;
  const summary = `${who} is not a fleet host this organisation can read, so no command ran on it. From the agent's last inventory scan${when}: ${portsBit}; ${procs.length} processes. Auth failures, sessions and the service state need a host read.`.slice(0, 400);
  // VULCAN review of 0c380822c: partial, never ran: host-only checks are not_available and the data is the last scan, not now.
  return bound({ ...base, status: 'partial', source: 'wazuh_inventory', inventory_scan_time: (inv && inv.scan_time) || null, checks, pending_approval: [], summary });
}

const isPending = (r) => !!(r && (r.pending || r.awaiting_approval || r.status === 'awaiting_approval' || r.requires_approval));
const approvalIdOf = (r) => (r && (r.approvalId || r.approval_id || r.inbox_item_id || (r._approval && r._approval.id))) || null;

function linesOf(out) {
  return String(out || '').split('\n').map((l) => l.trim()).filter(Boolean);
}

/** Parse one check's output into { ok, detail, lines }. */
function parse(check, out) {
  const all = linesOf(out);
  const keep = (arr) => arr.slice(0, check.keep).map((l) => scrub(l));
  switch (check.name) {
    case 'host_uptime':
      return { ok: true, detail: scrub(all[0] || 'no output', 160), lines: [] };
    case 'logged_in': {
      const rows = all.filter((l) => !/^\S+\s+up\b|^\d\d:\d\d:\d\d up\b/.test(l) && !/^USER\s/.test(l));
      return { ok: true, detail: `${rows.length} session${rows.length === 1 ? '' : 's'} logged in now`, lines: keep(rows) };
    }
    case 'auth_failures': {
      const bad = all.filter((l) => /failed password|invalid user|authentication failure|failed publickey|maximum authentication attempts/i.test(l));
      const capped = all.length >= 60 ? '+' : '';
      const srcs = new Set(bad.map((l) => (l.match(/\bfrom\s+(\S+)/) || [])[1]).filter(Boolean));
      return {
        ok: bad.length === 0,
        detail: bad.length ? `${bad.length}${capped} failed SSH login attempt${bad.length === 1 ? '' : 's'} in the last hour from ${srcs.size || 'unknown'} source${srcs.size === 1 ? '' : 's'}` : 'no failed SSH logins in the last hour',
        lines: keep(bad.slice(-check.keep)),
      };
    }
    case 'listening_ports': {
      const rows = all.filter((l) => /^LISTEN\b|^tcp\b/i.test(l));
      return { ok: true, detail: `${rows.length} listening TCP socket${rows.length === 1 ? '' : 's'}`, lines: keep(rows) };
    }
    case 'top_processes':
      return { ok: true, detail: `top processes by CPU`, lines: keep(all.slice(1)) };
    case 'last_logins': {
      const rows = all.filter((l) => !/^wtmp begins/i.test(l));
      return { ok: true, detail: `${rows.length} recent login${rows.length === 1 ? '' : 's'}`, lines: keep(rows) };
    }
    case 'unit_status': {
      const active = all.find((l) => /^Active:/i.test(l));
      const ok = !!active && /\bactive \(running\)/i.test(active);
      return { ok, detail: `${check.unit}: ${active ? scrub(active.replace(/^Active:\s*/i, ''), 120) : 'no status line'}`, lines: [] };
    }
    default:
      return { ok: true, detail: scrub(all[0] || 'no output', 160), lines: [] };
  }
}

function bound(result) {
  let json = JSON.stringify(result);
  for (let keep = 4; json.length > RESULT_MAX_JSON && keep >= 0; keep -= 2) {
    result.checks = result.checks.map((c) => (c.lines ? { ...c, lines: c.lines.slice(0, keep) } : c));
    json = JSON.stringify(result);
  }
  if (json.length > RESULT_MAX_JSON) result.checks = result.checks.map(({ lines: _l, ...c }) => ({ ...c, detail: String(c.detail || '').slice(0, 100) }));
  return result;
}

/**
 * Run the diagnosis for one incident. Pure of persistence.
 * mode: 'auto' (allowlisted reads only) | 'manual' (every read through the ssh_exec approval gate).
 * @returns {{status, host, mode, checks:[{name,status,ok,detail,lines?,approval_id?}], pending_approval:string[], summary}}
 *   status: 'ran' | 'partial' | 'needs_approval' | 'refused' | 'unavailable' | 'no_host'
 */
async function runWazuhDiagnosis({ orgId, incident, mode = 'auto', deps: over } = {}) {
  if (!orgId) throw Object.assign(new Error('orgId required'), { code: 'org_required' });
  const deps = makeDeps(over);
  const inc = incident || {};
  const who = inc.agent_name || inc.agent_ip || 'the host';
  const base = { mode, host: null, checks: [], pending_approval: [] };

  let hosts;
  try { hosts = await deps.fleetHosts(orgId); } catch (err) { // the org, as kumaDiagnose: without it the operator-fleet gate answers no_org
    return { ...base, status: 'unavailable', summary: `${who}: the fleet registry is unavailable (${scrub(err && err.message, 100)}); nothing was run` };
  }
  const mapped = kd.mapFleetHost(inc.agent_name, inc.agent_ip ? [inc.agent_ip] : [], hosts);
  if (!mapped) {
    // WAZUH-AUDIT 2026-11-15: another org's host (the fleet is the operator's) is read from its Wazuh agent inventory.
    if (INVENTORY_AGENT_RE.test(String(inc.agent_id || ''))) return inventoryDiagnosis({ orgId, inc, who, base, checksList: checksFor(inc), deps });
    return { ...base, status: 'no_host', summary: `${who} is not a managed fleet host, so Quox cannot read it; nothing was run` };
  }
  const hostId = mapped.id;
  const classify = deps.readClassifier();
  const checks = [];
  const pending = [];
  let refused = false;

  for (const c of checksFor(inc)) {
    const allowlisted = !!classify(c.command);
    if (!allowlisted && mode !== 'manual') {
      pending.push(c.name);
      checks.push({ name: c.name, status: 'needs_approval', ok: null, detail: 'not on the read-only allowlist, so it was not sent' });
      continue;
    }
    let r;
    try { r = await withTimeout(deps.exec(orgId, hostId, c.command), EXEC_TIMEOUT_MS, c.name); } catch (err) {
      checks.push({ name: c.name, status: 'error', ok: null, detail: `could not run: ${scrub(err && err.message, 120)}` });
      continue;
    }
    if (isPending(r)) {
      pending.push(c.name);
      const id = approvalIdOf(r);
      checks.push({ name: c.name, status: 'needs_approval', ok: null, detail: 'held for a human approval', ...(id ? { approval_id: String(id) } : {}) });
      continue;
    }
    if (r && r.success === false && !r.stdout) {
      const isRefusal = r.refused || /approv|refus|forbidden|403/i.test(String(r.error || ''));
      checks.push({ name: c.name, status: isRefusal ? 'refused' : 'error', ok: null, detail: `not available: ${scrub(r.error || 'no output', 120)}` });
      if (isRefusal) { refused = true; break; }
      continue;
    }
    const p = parse(c, r && r.stdout);
    checks.push({ name: c.name, status: 'ran', ok: p.ok, detail: p.detail, ...(p.lines && p.lines.length ? { lines: p.lines } : {}) });
  }

  const ran = checks.filter((c) => c.status === 'ran');
  let status;
  if (refused) status = 'refused';
  else if (ran.length && pending.length) status = 'partial';
  else if (ran.length) status = 'ran';
  else if (pending.length) status = 'needs_approval';
  else status = 'unavailable';

  const bits = [];
  const auth = ran.find((c) => c.name === 'auth_failures');
  if (auth) bits.push(auth.detail);
  const unit = ran.find((c) => c.name === 'unit_status');
  if (unit) bits.push(unit.detail);
  const sess = ran.find((c) => c.name === 'logged_in');
  if (sess) bits.push(sess.detail);
  let tail = '';
  if (pending.length) {
    const ids = checks.filter((c) => c.approval_id).map((c) => c.approval_id);
    tail = mode === 'manual'
      ? `${pending.length} read${pending.length === 1 ? '' : 's'} held for approval${ids.length ? ` (${ids.join(', ')})` : ''}`
      : `${pending.length} more read${pending.length === 1 ? '' : 's'} (${pending.join(', ')}) not on the read-only allowlist, so not run`;
  }
  if (refused) tail = 'the fleet boundary refused the reads';
  const summary = `${hostId}: ${[...bits, tail].filter(Boolean).join('; ') || 'no reads could run'}`.slice(0, 400);
  return bound({ status, host: hostId, mode, checks, pending_approval: pending, summary });
}

/** Diagnose one stored incident and record it on the incident. Throws {code:'not_found'}. */
async function diagnoseIncident(orgId, incidentId, { trigger = 'manual', mode, deps } = {}) {
  const alerts = require('./wazuhAlerts');
  const inc = alerts.getIncident(orgId, incidentId);
  if (!inc) throw Object.assign(new Error('incident not found'), { code: 'not_found' });
  const diag = await runWazuhDiagnosis({ orgId, incident: inc, mode: mode || (trigger === 'auto' ? 'auto' : 'manual'), deps: deps || _depsOverride || undefined });
  return alerts.recordDiagnosis(orgId, inc.id, diag, { trigger });
}

/** Wired as wazuhAlerts' diagnoser: allowlisted reads only, at or above the org's alert level (WAZ-10; default 12). */
async function autoDiagnose(orgId, incidentId) {
  const alerts = require('./wazuhAlerts');
  const inc = alerts.getIncident(orgId, incidentId);
  if (!inc || inc.level < require('./wazuhSettings.js').notifyLevel(orgId)) return { skipped: 'not_high' };
  return diagnoseIncident(orgId, incidentId, { trigger: 'auto', mode: 'auto' });
}

let _depsOverride = null;
function setDiagnoseDeps(d) { _depsOverride = d || null; }

module.exports = { runWazuhDiagnosis, diagnoseIncident, autoDiagnose, setDiagnoseDeps, unitForGroups, checksFor, CHECKS, _defaultExec };
