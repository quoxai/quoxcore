'use strict';
/**
 * WAZ P12 R2: a CVE fix_needed verdict adds ONE held proposal to upgrade ONE package to its fixed version on that host,
 * beside the read-only diagnosis card. Nothing here runs anything on its own.
 *
 * VULCAN's bars, each enforced here and pinned by test/wazuhPatchProposal.test.js:
 *  (a) the package name matches PKG_RE and both versions match VER_RE (and parse as Debian versions); else no proposal.
 *  (b) the command is an ARGV built from fixed words plus `${pkg}=${ver}` (buildUpgradeArgv). Bastion's exec takes one
 *      command string, so the argv is quoted word by word with the existing POSIX single-quote builder
 *      (wazuhWrites.shQuote); the card renders the argv exactly, and the grant scope renders the exact quoted string.
 *  (c) the package must be INSTALLED on that agent per the agent's own package inventory (Wazuh syscollector, read with
 *      the org's credential through wazuhReads.listPackages), and the fixed version must sort NEWER than the installed
 *      one by dpkg --compare-versions rules (compareDebVersions); else no proposal.
 *  (d) the host must map onto a managed fleet host for the alert's org (kumaDiagnose.defaultFleetHosts, which applies
 *      the instance-operator predicate, then mapFleetHost); else no proposal, reason recorded.
 *  (e) the tool wazuh_patch_apply is in AGENT_ALWAYS_PROPOSE_TOOLS (never DIRECT_REQUEST_OK_TOOLS) and runs only inside
 *      the ONE shared withApprovalGate; the card is risk high (auth asks the step-up PIN), and the approved run ALSO
 *      refuses unless the recorded decision is a person's with the step-up PIN (decided_is_human + decided_step_up), so
 *      no engine, test approver or PIN-less decision can run it. It never consults a standing grant.
 *  (f) apt-get only, from the host's already-configured sources: no -o, no repo or key arguments, no flag from data.
 *  (g) the receipt names the CVE, package, from-version, to-version and the approver.
 */

const PKG_RE = /^[a-z0-9][a-z0-9+.-]{0,127}$/;
const VER_RE = /^[A-Za-z0-9.+~:-]{1,64}$/;
const AGENT_ID_RE = /^[a-zA-Z0-9]{1,8}$/;
const INCIDENT_ID_RE = /^WINC_[A-Za-z0-9_]{1,60}$/;
const CVE_RE = /^CVE-\d{4}-\d{4,7}$/;
const TOOL = 'wazuh_patch_apply';
const READ_TIMEOUT_MS = 10000;
const APPLY_TIMEOUT_MS = 180000;

// ---------------------------------------------------------------------------
// Debian version ordering (dpkg lib/dpkg/version.c semantics)
// ---------------------------------------------------------------------------

const isDigit = (c) => c !== undefined && c >= '0' && c <= '9';
const isAlpha = (c) => c !== undefined && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'));
function order(c) {
  if (c === undefined || isDigit(c)) return 0;
  if (isAlpha(c)) return c.charCodeAt(0);
  if (c === '~') return -1;
  return c.charCodeAt(0) + 256;
}

/** dpkg verrevcmp: non-digit runs compared by order() (~ sorts before everything, even the end), digit runs numerically. */
function verrevcmp(a, b) {
  let i = 0; let j = 0;
  while (i < a.length || j < b.length) {
    let firstDiff = 0;
    while ((i < a.length && !isDigit(a[i])) || (j < b.length && !isDigit(b[j]))) {
      const ac = order(a[i]); const bc = order(b[j]);
      if (ac !== bc) return ac - bc;
      i++; j++;
    }
    while (a[i] === '0') i++;
    while (b[j] === '0') j++;
    while (isDigit(a[i]) && isDigit(b[j])) {
      if (!firstDiff) firstDiff = a.charCodeAt(i) - b.charCodeAt(j);
      i++; j++;
    }
    if (isDigit(a[i])) return 1;
    if (isDigit(b[j])) return -1;
    if (firstDiff) return firstDiff;
  }
  return 0;
}

/** { epoch, upstream, revision } or null when it is not a well-formed Debian version (dpkg's parseversion rules, strict). */
function parseDebVersion(v) {
  if (typeof v !== 'string' || !VER_RE.test(v)) return null;
  let rest = v;
  let epoch = '0';
  const colon = rest.indexOf(':');
  if (colon !== -1) {
    epoch = rest.slice(0, colon);
    if (!/^\d{1,9}$/.test(epoch)) return null;
    rest = rest.slice(colon + 1);
  }
  let revision = '';
  const dash = rest.lastIndexOf('-');
  if (dash !== -1) {
    revision = rest.slice(dash + 1);
    rest = rest.slice(0, dash);
    if (!/^[A-Za-z0-9.+~]+$/.test(revision)) return null;
  }
  const upstream = rest;
  if (!upstream || !isDigit(upstream[0])) return null;
  if (!/^[A-Za-z0-9.+~:-]+$/.test(upstream)) return null;
  if (colon === -1 && upstream.includes(':')) return null;
  return { epoch: Number(epoch), upstream, revision };
}

/** -1 / 0 / 1 like `dpkg --compare-versions a lt|eq|gt b`. Throws on a version that does not parse. */
function compareDebVersions(a, b) {
  const pa = parseDebVersion(a);
  const pb = parseDebVersion(b);
  if (!pa || !pb) throw Object.assign(new Error('not a Debian version'), { code: 'bad_version' });
  if (pa.epoch !== pb.epoch) return pa.epoch > pb.epoch ? 1 : -1;
  const u = verrevcmp(pa.upstream, pb.upstream);
  if (u) return u > 0 ? 1 : -1;
  const r = verrevcmp(pa.revision, pb.revision);
  return r > 0 ? 1 : (r < 0 ? -1 : 0);
}

// ---------------------------------------------------------------------------
// The argv and its one quoted string
// ---------------------------------------------------------------------------

/** (b)(f) The ONLY command shape: fixed words, then pkg=ver. sudo -n because the Bastion exec user is not root. */
function buildUpgradeArgv(pkg, ver) {
  if (!PKG_RE.test(String(pkg || ''))) throw Object.assign(new Error('package name outside the allowed characters'), { code: 'bad_package_name' });
  if (!VER_RE.test(String(ver || '')) || !parseDebVersion(ver)) throw Object.assign(new Error('version outside the allowed characters'), { code: 'bad_version' });
  return ['sudo', '-n', 'apt-get', 'install', '-y', '--only-upgrade', `${pkg}=${ver}`];
}

/** The exact string Bastion runs: every argv word POSIX single-quoted (the existing wazuhWrites builder). */
function argvToCommand(argv) {
  const { shQuote } = require('./wazuhWrites.js');
  return argv.map((w) => shQuote(w)).join(' ');
}

/** The card's stored input: one builder, one key order, used by the filer, the direct call and the resume. */
function cardInput(incidentId, p) {
  return { incident_id: incidentId, host: p.host, cve: p.cve, package: p.package, from_version: p.from, to_version: p.to };
}

// ---------------------------------------------------------------------------
// Planning: bars (a), (c), (d)
// ---------------------------------------------------------------------------

function withTimeout(p, ms, label) {
  let t;
  return Promise.race([
    Promise.resolve().then(() => p),
    new Promise((_r, rej) => { t = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

/** The agent's installed packages named `name`, from the manager's syscollector inventory. Throws when unreadable. */
async function defaultInstalledPackages(orgId, agentId, name) {
  const r = await require('./wazuhReads.js').listPackages(orgId, { agent_id: agentId, name });
  const inner = r && r.body;
  if (!r || r.status !== 200 || !inner || inner.success === false || (inner.status && (inner.status < 200 || inner.status >= 300))) {
    throw new Error(`package inventory read failed${inner && inner.code ? ` (${inner.code})` : ''}`);
  }
  const items = inner.data && inner.data.data && inner.data.data.affected_items;
  if (!Array.isArray(items)) throw new Error('package inventory answer had no items');
  return items.map((x) => ({ name: x && x.name, version: x && x.version, format: x && x.format }));
}

let _deps = null;
/** Tests: { fleetHosts(orgId), installedPackages(orgId, agentId, name), callBastion, mintGrantForCtx }. null = defaults. */
function setPatchDeps(d) { _deps = d && typeof d === 'object' ? d : null; }
function deps() {
  const kd = require('./uptimeKuma/kumaDiagnose');
  const o = _deps || {};
  return {
    fleetHosts: o.fleetHosts || kd.defaultFleetHosts,
    mapFleetHost: kd.mapFleetHost,
    installedPackages: o.installedPackages || defaultInstalledPackages,
    callBastion: o.callBastion || ((...a) => require('./bastionSshExecutor.js')._internal.callBastion(...a)),
    mintGrantForCtx: o.mintGrantForCtx || ((...a) => require('./bastionSshExecutor.js')._internal.mintGrantForCtx(...a)),
  };
}

/**
 * src: { cve, agent_id, agent_name, agent_ip, package_name, package_fixed } (the incident as stored).
 * -> { ok:true, cve, package, from, to, host, argv, command } | { ok:false, reason, cve, package, from, to }.
 * A refusal only carries values that passed their charset (a crafted string is never stored or rendered). Never throws.
 */
async function planPatch(orgId, src) {
  const cve = src && typeof src.cve === 'string' && CVE_RE.test(src.cve) ? src.cve : null;
  const name = src && typeof src.package_name === 'string' ? src.package_name : null;
  const fixed = src && typeof src.package_fixed === 'string' ? src.package_fixed : null;
  const okName = name && PKG_RE.test(name) ? name : null;
  const okFixed = fixed && VER_RE.test(fixed) && parseDebVersion(fixed) ? fixed : null;
  const refuse = (reason, extra = {}) => ({ ok: false, reason, cve, package: okName, from: null, to: okFixed, ...extra });
  try {
    if (!orgId) return refuse('no_org');
    if (!cve) return refuse('no_cve');
    if (!name) return refuse('no_package');
    if (!okName) return refuse('bad_package_name');
    if (!fixed) return refuse('no_fixed_version');
    if (!okFixed) return refuse('bad_version');
    const d = deps();
    let hosts;
    try { hosts = await withTimeout(d.fleetHosts(orgId), READ_TIMEOUT_MS, 'fleet hosts'); } catch { return refuse('fleet_unavailable'); }
    const mapped = d.mapFleetHost(src.agent_name, src.agent_ip ? [src.agent_ip] : [], hosts);
    if (!mapped || !mapped.id) return refuse('host_not_in_fleet');
    const agentId = String(src.agent_id || '');
    if (!AGENT_ID_RE.test(agentId)) return refuse('bad_agent_id');
    let rows;
    try { rows = await withTimeout(d.installedPackages(orgId, agentId, okName), READ_TIMEOUT_MS, 'package inventory'); } catch { return refuse('inventory_unavailable'); }
    const hits = (Array.isArray(rows) ? rows : []).filter((x) => x && x.name === okName);
    if (!hits.length) return refuse('package_not_installed');
    if (hits.some((x) => x.format != null && x.format !== 'deb')) return refuse('not_a_deb_package');
    const versions = [...new Set(hits.map((x) => x.version))];
    if (versions.length !== 1) return refuse('ambiguous_installed_version');
    const installed = versions[0];
    if (typeof installed !== 'string' || !VER_RE.test(installed) || !parseDebVersion(installed)) return refuse('bad_installed_version');
    if (compareDebVersions(okFixed, installed) <= 0) return refuse('fixed_not_newer', { from: installed });
    const argv = buildUpgradeArgv(okName, okFixed);
    return { ok: true, cve, package: okName, from: installed, to: okFixed, host: String(mapped.id), argv, command: argvToCommand(argv) };
  } catch (err) {
    return refuse(err && err.code ? String(err.code) : 'plan_failed');
  }
}

// ---------------------------------------------------------------------------
// The card (filed by wazuhAlerts.proposePatch through approvalGate.createApprovalRequest)
// ---------------------------------------------------------------------------

const oneLine = (v, n = 120) => String(v == null ? '' : v).replace(/[\r\n`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

function cardBody(p, { hostLabel } = {}) {
  const host = oneLine(hostLabel || p.host, 80);
  return [
    `Wazuh reports **${p.cve}** on **${host}**: package \`${p.package}\` is installed at \`${p.from}\`; the fixed version is \`${p.to}\`.`,
    '',
    `Approving runs exactly this argv on fleet host \`${oneLine(p.host, 80)}\` through Bastion, once (apt from the host's already-configured sources only; no other options):`,
    '',
    '```json',
    JSON.stringify(p.argv),
    '```',
    '',
    'This changes the host. It needs your step-up PIN. Denying runs nothing.',
  ].join('\n');
}

function cardWhat(p) {
  return {
    action: 'upgrade one package',
    target: `${p.package} on ${p.host}`,
    summary: `upgrade ${p.package} from ${p.from} to ${p.to} on ${p.host} to fix ${p.cve}`,
  };
}

/** The pendingApproval for createApprovalRequest. */
function pendingFor(incidentId, p, { ttlMs, governanceIncidentId, hostLabel } = {}) {
  return {
    trigger: { policyId: 'wazuh-cve-patch-proposal', ruleId: 'argus-proposes-package-upgrade', condition: `ARGUS rated ${incidentId} fix_needed for ${p.cve}; a person approves the package upgrade with the step-up PIN` },
    approvers: ['admin'],
    timeout_ms: ttlMs,
    title: `ARGUS proposes upgrading ${p.package} to ${p.to} on ${oneLine(hostLabel || p.host, 60)} (${p.cve})`,
    bodyMd: cardBody(p, { hostLabel }),
    targetId: incidentId,
    reason: `ARGUS rated Wazuh incident ${incidentId} fix_needed for ${p.cve}`,
    risk: 'high',
    what: cardWhat(p),
    payloadExtra: { wazuh_incident_id: incidentId, governance_incident_id: governanceIncidentId || null, cve: p.cve, package: p.package, from_version: p.from, to_version: p.to, argv: p.argv, high_risk: true },
  };
}

/** WAZUH_DESCRIBERS entry for a DIRECT call's card; facts from trusted ctx._wazuh.patch (the store), never model input. */
function describePatch(input, ctx) {
  const p = (ctx && ctx._wazuh && ctx._wazuh.patch) || {};
  const agent = ((ctx && ctx.agentId) || 'argus').toUpperCase();
  const id = oneLine(input.incident_id, 70);
  return {
    targetId: id,
    reason: 'upgrade one package to its fixed version',
    title: `${agent} proposes: upgrade ${oneLine(p.package, 60)} to ${oneLine(p.to, 40)} on ${oneLine(p.agent_name || p.host, 60)} (${oneLine(p.cve, 20)})`,
    bodyMd: cardBody(p, { hostLabel: p.agent_name }),
    risk: 'high',
    what: cardWhat(p),
  };
}

// VULCAN ENG_01M72R5765F2YC6W13D9CS6PW4: the grant scope is a pure function of the stored card input, so auth can only
// sign the exact quoted argv on the exact host the card names. Invalid input yields no scope (auth then refuses to mint).
require('./grantScope.js').registerGrantScopeProvider(TOOL, (input) => {
  if (!input || typeof input.host !== 'string' || !input.host) return null;
  const command = argvToCommand(buildUpgradeArgv(input.package, input.to_version));
  const e = require('./grantScope.js').execEntry(command, [input.host]);
  return e ? [e] : null;
});

// ---------------------------------------------------------------------------
// The tool the card runs
// ---------------------------------------------------------------------------

const failure = (error, message, extra = {}) => ({ success: false, error, message, ...extra });

/** The stored proposal, re-validated against bars (a)(b): -> { ok, input, argv, command } | { ok:false }. */
function boundFromStored(incidentId, pp) {
  if (!pp || typeof pp !== 'object' || pp.reason || !Array.isArray(pp.argv) || !pp.host || !CVE_RE.test(String(pp.cve || ''))) return { ok: false };
  let argv;
  try { argv = buildUpgradeArgv(pp.package, pp.to); } catch { return { ok: false }; }
  if (JSON.stringify(argv) !== JSON.stringify(pp.argv)) return { ok: false };
  if (!VER_RE.test(String(pp.from || '')) || !parseDebVersion(pp.from)) return { ok: false };
  return { ok: true, input: cardInput(incidentId, pp), argv, command: argvToCommand(argv) };
}

/** (e) second key: the recorded decision on this approval is a person's, confirmed with the step-up PIN. */
function personWithPin(approvalId) {
  const row = require('./toolApprovalStore.js').getByApprovalId(approvalId);
  if (!row || row.tool_name !== TOOL) return null;
  if (row.decided_is_human !== 1 || row.decided_step_up !== 1 || !row.decided_by) return null;
  return { by: String(row.decided_by), name: row.decided_by_name ? String(row.decided_by_name) : null };
}

async function applyPatch(input, ctx) {
  const orgId = ctx && ctx.orgId;
  const rawId = typeof input?.incident_id === 'string' ? input.incident_id.trim() : '';
  // VULCAN (alwaysProposeExecuteGated): every call reaches the ONE shared gate. The org, the id's shape, the incident's
  // existence in this org and its runnable proposal are checked INSIDE it (preCardRefusal), before any card is filed
  // and before any resume runs; on success the gate input is bound to the STORED proposal (model fields are dropped).
  const gateInput = { incident_id: rawId };
  if (input._approvalId) {
    gateInput._approvalId = input._approvalId;
    if (input._resumeToken) gateInput._resumeToken = input._resumeToken;
  }
  const gateCtx = { ...ctx, agentId: ctx.agentId || 'argus' };
  const alerts = require('./wazuhAlerts.js');
  let src = null; let pp = null; let bound = null;
  const preCardRefusal = () => {
    if (!orgId) return failure('org_required', 'No organization context');
    if (!INCIDENT_ID_RE.test(rawId)) return failure('bad_input', 'incident_id must be a Wazuh incident id (WINC_..., from wazuh_incidents)');
    try { src = alerts.patchSource(orgId, rawId); } catch (err) { return failure('wazuh_incident_store_unavailable', String((err && err.message) || err).slice(0, 200)); }
    if (!src) return failure('wazuh_incident_not_found', `No Wazuh incident ${rawId} in this organisation. List them with wazuh_incidents; nothing was filed.`);
    bound = boundFromStored(rawId, src.patch_proposal);
    if (!bound.ok) return failure('no_patch_proposal', `Wazuh incident ${rawId} has no package-upgrade proposal to run (see patch_proposal on wazuh_incident_get); nothing was filed.`);
    pp = src.patch_proposal;
    Object.assign(gateInput, bound.input);
    if (!input._approvalId) gateCtx._wazuh = { patch: { cve: pp.cve, package: pp.package, from: pp.from, to: pp.to, host: pp.host, argv: bound.argv, agent_name: src.agent_name || null } };
    return null;
  };
  const id = rawId;
  const run = async () => {
    const approvalId = input._approvalId;
    const approver = approvalId ? personWithPin(approvalId) : null;
    if (!approver) return failure('step_up_required', 'This package upgrade runs only on a person\'s approval confirmed with the step-up PIN; the recorded decision carries none. Nothing was run.');
    // Re-check (c)(d) now: the host may have left the fleet, or the package moved, since the card was filed.
    const now = await planPatch(orgId, src);
    if (!now.ok || now.host !== pp.host || now.package !== pp.package || now.to !== pp.to || now.command !== bound.command) {
      return failure('patch_proposal_stale', `The proposal no longer holds (${now.ok ? 'host, package or version changed' : now.reason}). Nothing was run.`);
    }
    const d = deps();
    let grant;
    try {
      grant = await d.mintGrantForCtx(gateCtx, { action: 'exec', command: bound.command, targets: [pp.host] });
    } catch (err) {
      if (err && err.code === 'grant_mint_failed') return failure('grant_mint_failed', 'The approval could not be turned into a Bastion grant. Nothing was run.');
      throw err;
    }
    const r = await d.callBastion(pp.host, bound.command, grant || undefined, APPLY_TIMEOUT_MS);
    const ok = !!r && r.success !== false && (r.exit_code == null || r.exit_code === 0);
    const receipt = {
      status: ok ? 'applied' : 'failed', cve: pp.cve, package: pp.package, from: now.from, to: pp.to, argv: bound.argv, host: pp.host,
      approval_id: String(approvalId), approver: approver.by, approver_name: approver.name, step_up: true,
      exit_code: r && Number.isFinite(r.exit_code) ? r.exit_code : null, at: new Date().toISOString(),
    };
    try { alerts.recordPatchReceipt(orgId, id, receipt); } catch (err) { console.warn('[wazuh-patch] receipt not stored on the incident (command already ran):', err && err.message); }
    return ok
      ? { success: true, incident_id: id, receipt, hint: 'Wazuh re-scans the host on its own schedule; the incident closes when the CVE is gone.' }
      : { success: false, error: 'wazuh_patch_failed', message: `apt-get did not complete on ${pp.host}${receipt.exit_code != null ? ` (exit ${receipt.exit_code})` : ''}.`, incident_id: id, receipt };
  };
  return require('./approvalGate.js').withApprovalGate(TOOL, gateInput, run, gateCtx, { preCardRefusal });
}

const WAZUH_PATCH_TOOLS = {
  [TOOL]: {
    name: TOOL,
    description: "Upgrade ONE package to its fixed version on the host of a Wazuh CVE incident of this organisation (WINC_...), exactly as the incident's patch_proposal says (see wazuh_incident_get): apt-get install --only-upgrade <package>=<fixed version>, from the host's configured sources, through Bastion. Always held for a person: it files an approval card and runs only after a person approves with the step-up PIN. Takes only the incident id; the package, versions and host come from the stored proposal.",
    input_schema: { type: 'object', properties: { incident_id: { type: 'string', description: 'Incident id from wazuh_incidents (e.g. WINC_...)' } }, required: ['incident_id'] },
    execute: async (input, ctx = {}) => applyPatch(input || {}, ctx || {}),
  },
};

module.exports = {
  TOOL, PKG_RE, VER_RE, WAZUH_PATCH_TOOLS,
  parseDebVersion, compareDebVersions, verrevcmp, buildUpgradeArgv, argvToCommand, cardInput, planPatch, pendingFor,
  describePatch, boundFromStored, setPatchDeps, applyPatch,
};
