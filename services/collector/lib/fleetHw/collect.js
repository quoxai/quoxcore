'use strict';

/**
 * Fleet hardware collection (HYPERION-NEXT P10).
 *
 * Runs the allowlisted bare-metal reads on the instance fleet through the governed boundary (the ssh_exec tool via
 * executeTool, as VIGIL `beacon`, multi-host: ONE command per call, up to 25 hosts per call), parses each host with
 * lib/fleetHw/parse.js, stores the reports org-scoped and emits one AEE envelope per collection.
 *
 * Reads only, and fail closed: every command is checked against the shared injection-proof fleet-read allowlist
 * BEFORE it is sent, so nothing here can ever raise an approval card or run a write. A host without IPMI (a VM) is
 * skipped; a missing binary (no storcli on a host) is a gap on that host, never an error for the collection.
 */

const crypto = require('crypto');
const parse = require('./parse.js');
const alerts = require('./alerts.js');

const MAX_HOSTS_PER_CALL = 25;
const MAX_SMART_DEVICES = 26;
const EXEC_TIMEOUT_MS = 60000;
const HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,62}|\d{1,3}(?:\.\d{1,3}){3})$/;
const STORCLI = '/opt/MegaRAID/storcli/storcli64';

// Discovery read: a host whose `ipmitool chassis status` parses is bare metal with a working BMC.
const DISCOVERY = { section: 'CHASSIS', command: 'ipmitool chassis status' };
// The rest, one command each. `optional` reads are expected to be missing on some hosts (no RAID controller).
const READS = [
  { section: 'SDR', command: 'ipmitool sdr elist' },
  { section: 'SELINFO', command: 'ipmitool sel info' },
  { section: 'SEL', command: 'ipmitool sel elist' },
  { section: 'FRU', command: 'ipmitool fru print 0' },
  { section: 'DIMM', command: 'dmidecode -t 17' },
  { section: 'MCE', command: 'journalctl -k --since -30d --no-pager -o short-iso --grep=mce', append: true },
  { section: 'MCE', command: 'journalctl -k --since -30d --no-pager -o short-iso --grep=edac', append: true },
  { section: 'RAID_CTRL', command: `${STORCLI} /c0 show`, optional: true },
  { section: 'RAID_BBU', command: `${STORCLI} /c0/bbu show`, optional: true },
  { section: 'RAID_VD', command: `${STORCLI} /c0/vall show`, optional: true },
  { section: 'RAID_PD', command: `${STORCLI} /c0/eall/sall show`, optional: true },
  { section: 'SMART_SCAN', command: 'smartctl --scan', optional: true },
  { section: 'HWMON', command: 'sensors', optional: true },
];

let _readClassifier = null;
function readClassifier() {
  if (_readClassifier) return _readClassifier;
  for (const p of ['../../../shared/fleetReadAllowlist.cjs', '../../services-shared/fleetReadAllowlist.cjs', '../../../services-shared/fleetReadAllowlist.cjs']) {
    try {
      const m = require(p);
      if (m && typeof m.isAllowlistedFleetRead === 'function') { _readClassifier = m.isAllowlistedFleetRead; return _readClassifier; }
    } catch { /* try the next layout */ }
  }
  _readClassifier = () => false; // fail closed: nothing runs
  return _readClassifier;
}

/** The governed exec boundary: the ssh_exec tool, multi-host, as VIGIL, for this org. */
async function defaultExec(orgId, hosts, command) {
  const { executeTool } = require('../agentTools');
  return executeTool('ssh_exec', { hosts, command }, { orgId, agentId: 'beacon', source: 'fleet_hw', bastionTimeoutMs: EXEC_TIMEOUT_MS });
}

async function defaultFleetHosts() {
  const r = await require('../agentTools').getFleetRegistryLocal();
  if (!r || r.success === false) throw new Error((r && r.error) || 'fleet registry unavailable');
  return (r.hosts || []).map((h) => h.id).filter(Boolean);
}

let _emitter = () => {};
function setEmitter(fn) { _emitter = typeof fn === 'function' ? fn : () => {}; }
function defaultEmit(intent, orgId, payload, actor) {
  _emitter({
    type: 'event',
    from: actor ? `human.${actor}` : 'agent.beacon',
    to: 'system.fleet_hw',
    intent,
    corr: `fleet_hw:${payload.collection_id}`,
    payload: { orgId, org_id: orgId, ...payload },
  });
}

function errText(e) {
  if (!e) return 'unknown error';
  if (typeof e === 'string') return e.slice(0, 240);
  return String(e.error || e.message || e.stderr || 'unknown error').slice(0, 240);
}

const isPending = (r) => !!(r && (r.pending || r.awaiting_approval || r.status === 'awaiting_approval' || r.requires_approval));
const MISSING_BINARY = /command not found|No such file or directory|not found|exit code 127/i;

function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }

/**
 * Run one allowlisted command on a list of hosts. -> Map(host -> { ok, stdout, error })
 * Never throws; a refused, held or failed call marks every host in it with the error.
 */
async function runOn(orgId, hosts, command, deps) {
  const out = new Map();
  if (!deps.readClassifier(command)) {
    for (const h of hosts) out.set(h, { ok: false, stdout: '', error: `refused: "${command}" is not an allowlisted read` });
    return out;
  }
  for (const part of chunk(hosts, MAX_HOSTS_PER_CALL)) {
    let r;
    try { r = await deps.exec(orgId, part, command); } catch (e) { r = { success: false, error: errText(e) }; }
    if (isPending(r)) { for (const h of part) out.set(h, { ok: false, stdout: '', error: 'held for approval, nothing ran' }); continue; }
    const results = r && Array.isArray(r.results) ? r.results : null;
    if (!results) { for (const h of part) out.set(h, { ok: false, stdout: '', error: errText(r) }); continue; }
    const byHost = new Map(results.map((x) => [String(x.host), x]));
    part.forEach((h) => {
      const x = byHost.get(h) || (part.length === 1 && results.length === 1 ? results[0] : null);
      if (!x) { out.set(h, { ok: false, stdout: '', error: 'no result returned for this host' }); return; }
      const stdout = String(x.stdout || '');
      out.set(h, { ok: !!x.success, stdout, error: x.success ? null : errText(x.error || x.stderr || `exit ${x.exit_code}`), exit_code: x.exit_code });
    });
  }
  return out;
}

function makeDeps(over = {}) {
  return {
    exec: over.exec || defaultExec,
    fleetHosts: over.fleetHosts || defaultFleetHosts,
    readClassifier: over.readClassifier || readClassifier(),
    store: over.store || require('./store.js'),
    emit: over.emit || defaultEmit,
    now: over.now || (() => Date.now()),
    actor: over.actor || null,
    // Slice 2: one notification for NEW faults (OFF unless FLEET_HW_ALERTS=1; operator org only).
    alertsEnabled: over.alertsEnabled !== undefined ? !!over.alertsEnabled : alerts.alertsEnabled(),
    notify: over.notify || null,
    operatorOrg: over.operatorOrg || null,
  };
}

const inFlight = new Map(); // orgId -> promise (single flight per org)

/**
 * Collect hardware health for an org's bare-metal hosts.
 * @param {string} orgId trusted org (the instance operator org)
 * @param {object} [opts]
 * @param {string[]} [opts.hosts] explicit hosts; default = every fleet registry host plus every host already on record
 * @param {string[]} [opts.exclude] hosts the poller retired (ignored when hosts is explicit)
 * @param {object} [opts.deps] test seams: exec, fleetHosts, readClassifier, store, emit, now, actor
 * @returns {Promise<{success, collection_id, checked_at, hosts, skipped, unreachable, failures, reads, error?}>}
 */
async function collect(orgId, opts = {}) {
  if (!orgId || typeof orgId !== 'string') return { success: false, error: 'org_id is required' };
  if (inFlight.has(orgId)) return { success: false, busy: true, error: 'a hardware collection is already running for this organisation' };
  const p = collectInner(orgId, opts).finally(() => inFlight.delete(orgId));
  inFlight.set(orgId, p);
  return p;
}

async function collectInner(orgId, { hosts: askedHosts, exclude, deps: over } = {}) {
  const deps = makeDeps(over);
  const collectionId = `HWC_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
  const checkedAt = new Date(deps.now()).toISOString();
  let failures = 0;
  let reads = 0;

  // 1. Candidates.
  let candidates;
  const explicit = Array.isArray(askedHosts) && askedHosts.length > 0;
  if (explicit) {
    const bad = askedHosts.find((h) => typeof h !== 'string' || !HOST_RE.test(h.trim()));
    if (bad !== undefined) return { success: false, error: `not a safe short hostname: ${JSON.stringify(String(bad).slice(0, 40))}` };
    candidates = [...new Set(askedHosts.map((h) => h.trim()))].sort();
  } else {
    let fleet = [];
    try { fleet = await deps.fleetHosts(); } catch (e) { return { success: false, collection_id: collectionId, error: `fleet registry unavailable: ${errText(e)}`, failures: 1, reads: 0 }; }
    let known = [];
    try { known = deps.store.latest(orgId).map((r) => r.host); } catch { known = []; }
    const skip = new Set(Array.isArray(exclude) ? exclude : []);
    candidates = [...new Set([...fleet, ...known].map(String).filter((h) => HOST_RE.test(h) && !skip.has(h)))].sort();
  }
  if (candidates.length === 0) return { success: true, collection_id: collectionId, checked_at: checkedAt, hosts: [], skipped: [], unreachable: [], failures: 0, reads: 0 };

  // 2. Discovery: which hosts have a working BMC.
  let knownSet = new Set();
  try { knownSet = new Set(deps.store.latest(orgId).map((r) => r.host)); } catch { /* none */ }
  const disc = await runOn(orgId, candidates, DISCOVERY.command, deps);
  reads += 1;
  const sections = new Map(); // host -> { SECTION: text }
  const gaps = new Map();     // host -> [text]
  const skipped = [];
  const unreachable = [];
  for (const h of candidates) {
    const r = disc.get(h);
    if (r && parse.parseChassis(r.stdout)) { sections.set(h, { CHASSIS: r.stdout }); gaps.set(h, []); continue; }
    if (explicit || knownSet.has(h)) unreachable.push({ host: h, error: (r && r.error) || 'no IPMI answer' });
    else skipped.push(h);
  }
  const bare = [...sections.keys()];

  // 3. The other reads, one command per call across every bare-metal host.
  for (const read of READS) {
    if (bare.length === 0) break;
    const res = await runOn(orgId, bare, read.command, deps);
    reads += 1;
    for (const h of bare) {
      const r = res.get(h);
      const s = sections.get(h);
      if (r && r.ok) {
        s[read.section] = read.append && s[read.section] ? `${s[read.section]}\n${r.stdout}` : r.stdout;
      } else if (read.optional && r && MISSING_BINARY.test(`${r.error || ''} ${r.stdout || ''}`)) {
        gaps.get(h).push(`${read.command.split(' ')[0].split('/').pop()} is not installed on this host`);
      } else {
        // ipmitool can exit non-zero yet print a full table; keep the output, note the exit.
        if (r && r.stdout && r.stdout.trim()) s[read.section] = read.append && s[read.section] ? `${s[read.section]}\n${r.stdout}` : r.stdout;
        if (!(read.append && r && /No entries|-- No entries --/i.test(`${r.stdout} ${r.error}`))) {
          gaps.get(h).push(`${read.command}: ${(r && r.error) || 'failed'}`);
          if (!read.optional) failures += 1;
        }
      }
    }
  }

  // 4. SMART health per discovered whole-disk node, grouped by device so it is still one command per call.
  const byDevice = new Map();
  for (const h of bare) {
    const s = sections.get(h);
    const devs = parse.parseSmartScan(s.SMART_SCAN || '').slice(0, MAX_SMART_DEVICES);
    delete s.SMART_SCAN;
    if (devs.length) s.SMART = '';
    for (const d of devs) { if (!byDevice.has(d)) byDevice.set(d, []); byDevice.get(d).push(h); }
  }
  for (const [dev, hs] of byDevice) {
    const res = await runOn(orgId, hs, `smartctl -H ${dev}`, deps);
    reads += 1;
    for (const h of hs) {
      const r = res.get(h);
      const txt = `${(r && r.stdout) || ''}`;
      const line = txt.split('\n').find((l) => /result:|SMART Health Status:/i.test(l)) || '';
      const s = sections.get(h);
      s.SMART += `${s.SMART ? '\n' : ''}${dev} ${line.trim()}`;
    }
  }

  // 5. Build, store, baseline.
  const hostsOut = [];
  const alertGroups = [];
  for (const h of bare) {
    let baseline = null;
    try { baseline = deps.store.getBaseline(orgId, h); } catch { baseline = null; }
    let report;
    try {
      report = parse.buildReport({ host: h, checked_at: checkedAt, sections: sections.get(h), baseline, gaps: gaps.get(h) });
    } catch (e) {
      failures += 1;
      hostsOut.push({ host: h, overall: 'unknown', error: `parse failed: ${errText(e)}`, stored: false });
      continue;
    }
    let stored = false;
    let newEvents = 0;
    let prev = null;
    if (deps.alertsEnabled) { try { prev = deps.store.lastKnown(orgId, h); } catch { prev = null; } }
    let cool = null;
    if (deps.alertsEnabled) {
      cool = alerts.applyMceCooldown(alerts.newAlertFindings(prev, report), prev, Date.parse(checkedAt));
      if (cool.mce_alerted_at) report.mce_alerted_at = cool.mce_alerted_at;
      if (cool.mce_count_at_alert !== null && cool.mce_count_at_alert !== undefined) report.mce_count_at_alert = cool.mce_count_at_alert;
    }
    try {
      const s = deps.store.save(orgId, report);
      if (deps.alertsEnabled) {
        const suppressMce = !cool.findings.some((f) => f.key === 'cpu:kernel-mce');
        alertGroups.push({ host: h, findings: alerts.newAlertFindings(prev, s).filter((f) => !(suppressMce && f.key === 'cpu:kernel-mce')) });
      }
      stored = true; newEvents = s.new_events || 0;
      deps.store.updateBaseline(orgId, h, report.dimms, checkedAt);
    } catch (e) { failures += 1; report.gaps.push(`report was not stored: ${errText(e)}`); }
    hostsOut.push({
      host: h, overall: report.overall, components: report.components,
      faults: report.findings.filter((f) => f.severity === 'fault').length,
      warns: report.findings.filter((f) => f.severity === 'warn').length,
      findings: report.findings.filter((f) => f.severity !== 'info').map((f) => ({ severity: f.severity, component: f.component, title: f.title })),
      gaps: report.gaps, new_events: newEvents, stored,
    });
  }
  // A host we knew about that no longer answers IPMI gets an honest "unknown" report, never a silent gap.
  for (const u of unreachable) {
    try {
      deps.store.save(orgId, parse.buildReport({ host: u.host, checked_at: checkedAt, sections: {}, gaps: [`no IPMI answer: ${u.error}`] }));
    } catch { /* storage problems already counted above */ }
  }
  if (unreachable.length) failures += unreachable.length;

  const result = { success: true, collection_id: collectionId, checked_at: checkedAt, hosts: hostsOut, skipped, unreachable, failures, reads };
  if (deps.alertsEnabled) {
    // A notification problem is reported on the result, never a failed collection (the report is stored).
    result.alerts = await alerts.postAlerts(orgId, alertGroups, { collectionId, notify: deps.notify, operatorOrg: deps.operatorOrg });
    if (result.alerts.error) console.warn(`[FleetHw] new-fault alert not delivered: ${result.alerts.error}`);
  }
  try {
    deps.emit('quox.fleet.hw.collect', orgId, {
      collection_id: collectionId, checked_at: checkedAt, reads,
      hosts: hostsOut.map((x) => ({ host: x.host, overall: x.overall, faults: x.faults, warns: x.warns })),
      unreachable: unreachable.map((u) => u.host), skipped: skipped.length, failures,
    }, deps.actor);
  } catch { /* evidence never blocks a read */ }
  return result;
}

module.exports = { collect, READS, DISCOVERY, setEmitter, defaultEmit, readClassifier, MAX_HOSTS_PER_CALL };
