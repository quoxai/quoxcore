/**
 * Fleet commands: status, summary, agents, hosts, tools, watch
 */

import { missingReasonWarning } from '../core/callerSource.js';
import chalk from 'chalk';
import tls from 'node:tls';
import { X509Certificate, createHash, createPublicKey, publicEncrypt, constants as cryptoConstants } from 'node:crypto';
import { formatOutput, formatDetail, printSuccess, printWarning, printInfo } from '../core/output.js';
import { events, printEvent, line as glyphLine } from '../core/quoxglyph.js';
import { parseJSON } from './helpers.js';
import { QuoxUserError } from '../core/errors.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { registerFleetRecipeCommands } from './fleetRecipe.js';

/** HYPERION-NEXT P10: one `quox fleet hw` summary row. */
function formatHwRow(h) {
  const c = h.components || {};
  return {
    host: h.host,
    overall: h.overall,
    fans: c.fans || '-', psu: c.psu || '-', memory: c.memory || '-', cpu: c.cpu || '-',
    raid: c.raid || '-', disks: c.disks || '-', temps: c.temps || '-',
    findings: h.findings ?? 0,
    checked: h.checked_at ? h.checked_at.replace('T', ' ').slice(0, 16) : '-',
  };
}

/**
 * When a finding was seen. Event findings carry the earliest and latest REAL dated event (an undated "Pre-Init"
 * SEL entry has none); a run over several days shows both ends, and no date is said plainly, never invented.
 */
function hwWhen(f) {
  const first = f.first_seen ? f.first_seen.slice(0, 10) : null;
  const last = f.last_seen ? f.last_seen.slice(0, 10) : null;
  if (first && last && last !== first) return `  (first ${first}, last ${last})`;
  if (first) return `  (since ${first})`;
  if (f.basis === 'events' && !/date not recorded/.test(f.title || '')) return '  (date not recorded by the BMC)';
  return '';
}

/** HYPERION-NEXT P10: `quox fleet hw <host>`: every finding with what it means and what to do. */
function printHwHost(r, baseline) {
  console.log(`${r.host || '?'}  ${String(r.overall || 'unknown').toUpperCase()}  ${r.model || ''}  checked ${r.checked_at || '-'}`);
  const c = r.components || {};
  console.log(Object.keys(c).map((k) => `${k} ${c[k]}`).join('  '));
  if (r.dimms) console.log(`memory: ${r.dimms.count} modules, ${r.dimms.total_gb} GB${baseline ? ` (baseline ${baseline.count} modules, ${baseline.total_gb} GB)` : ''}`);
  if (r.power_restore_policy) console.log(`power restore policy: ${r.power_restore_policy}`);
  const findings = r.findings || [];
  if (!findings.length) console.log('\nNo findings.');
  for (const f of findings) {
    console.log(`\n[${f.severity}] ${f.component}: ${f.title}${hwWhen(f)}`);
    console.log(`  What it means: ${f.meaning}`);
    console.log(`  What to do: ${f.action}`);
    for (const e of (f.evidence || []).slice(0, 3)) console.log(`  evidence: ${e}`);
  }
  for (const g of r.gaps || []) printWarning(`not checked: ${g}`);
}

const utcStamp = (iso) => `${String(iso || '').slice(0, 10)} ${String(iso || '').slice(11, 16)} UTC`;

/** HYPERION-NEXT P11: `quox fleet hw report` human output. Only hosts with something to say are printed. */
function printHwWeekly(data) {
  if (data.no_fleet_for_org) {
    // the route's message ends with an instruction meant for chat; a person gets its first sentence
    const said = String(data.message || 'No fleet hosts are registered to this organisation.').split(/(?<=\.)\s/)[0];
    console.log(glyphLine('bastion', 'fleet hardware report', { result: 'no fleet hosts in this org', max: 100, status: 'ok' }));
    console.log(said);
    return;
  }
  const hosts = data.hosts || [];
  const loud = hosts.some((h) => (h.open_faults || []).length || (h.got_worse || []).length || (h.new_this_week || []).length);
  console.log(glyphLine('bastion', 'fleet hardware report', { result: data.verdict || '-', max: 100, status: loud ? 'warn' : 'ok' }));
  const cov = data.coverage || {};
  if (hosts.length && !cov.full_week) {
    printWarning(`This is not the full window since ${String(data.since || '').slice(0, 10)}: some hosts have no report that old, so each is compared with its oldest report (see the host notes).`);
  }
  for (const h of hosts) {
    const open = h.open_faults || []; const fresh = h.new_this_week || []; const gone = h.resolved_this_week || []; const worse = h.got_worse || [];
    const flap = h.flapping || []; const calm = h.recovered_flapping || [];
    if (!open.length && !fresh.length && !gone.length && !worse.length && !flap.length && !calm.length) continue;
    console.log(`\n${h.host}  ${String(h.overall || 'unknown').toUpperCase()}${h.model ? `  ${h.model}` : ''}`);
    for (const f of open) console.log(`  open [${f.severity}] ${f.title}`);
    for (const f of fresh) console.log(`  new [${f.severity}] ${f.title}${f.first_seen ? `  (first seen ${f.first_seen.slice(0, 10)})` : ''}`);
    for (const f of flap) console.log(`  flapping [${f.severity}] ${f.title || f.key}: failed and recovered, ${f.faults_24h} faults in the last 24 h`);
    for (const f of calm) console.log(`  recovered [${f.severity}] ${f.title || f.key}: ${f.faults_24h} faults in the last 24 h, quiet since ${utcStamp(f.quiet_since)}`);
    for (const f of gone) console.log(`  resolved: ${f.title || f.key}`);
    for (const w of worse) console.log(`  got worse: ${w.what}: ${w.before} -> ${w.now}`);
    if (h.baseline_note) console.log(`  (${h.baseline_note})`);
  }
  const partLine = (p) => `  ${p.host}  ${p.part}${p.part_number ? ` (${p.part_number})` : ''}  priority ${p.priority}${p.flapping ? '  (still failing on and off)' : p.recovered_since ? `  (recovered ${utcStamp(p.recovered_since)}, confirm the fix)` : p.finding_cleared ? '  (fault cleared)' : ''}  [${(p.ids || []).join(', ')}]`;
  const needed = (data.parts && data.parts.needed) || [];
  const ordered = (data.parts && data.parts.ordered) || [];
  console.log('\nParts to buy');
  if (!needed.length) console.log('  none');
  for (const p of needed) console.log(partLine(p));
  console.log('\nOn order');
  if (!ordered.length) console.log('  none');
  for (const p of ordered) console.log(partLine(p));
}

/** HYPERION-NEXT P13 S1: `quox fleet bastion show` human output. Never a token: the collector never sends one. */
function printBastionBinding(data) {
  const b = data && data.binding;
  if (!data || !data.bound || !b) {
    console.log('No Bastion is bound to this org. Fleet commands here do not reach any Bastion.');
    console.log('  Bind one: store it in the vault (type bastion), then run quox fleet bastion set --credential <id>');
    return;
  }
  const stamp = (iso) => (iso ? `${String(iso).slice(0, 10)} ${String(iso).slice(11, 16)} UTC` : '-');
  const t = b.last_test || {};
  console.log(`Bastion bound to this org: ${b.base_url}`);
  console.log(`  TLS fingerprint: ${b.tls_fingerprint || 'none pinned (the certificate must chain to a public CA)'}`);
  console.log(`  Vault credential: ${b.credential_id}`);
  console.log(`  Bound: ${stamp(b.bound_at)} by ${b.bound_by || '-'}`);
  console.log(`  Last test: ${t.tested ? `${t.ok ? 'passed' : 'failed'} at ${stamp(t.at)}${t.detail ? ` (${t.detail})` : ''}` : 'not tested yet'}`);
  console.log('  Fleet commands for this org do not use it yet; routing through it comes in a later release.');
}

/** HYPERION-NEXT P11 (scheduled delivery): `quox fleet hw report schedule` human output. */
const HW_REPORT_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HW_DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' };
const hwStamp = (iso) => (iso ? `${String(iso).slice(0, 10)} ${String(iso).slice(11, 16)} UTC` : 'never');
/** The Telegram ping outcome of a weekly report send: sent, held, unconfigured (not sent) or failed, with the reason. */
function printHwTelegram(t) {
  if (!t) return;
  const why = t.reason ? ` (${t.reason})` : '';
  if (t.ok && t.status === 'held') printInfo('Telegram: held while you are on do-not-disturb, it arrives in the digest when you are back');
  else if (t.ok) printInfo('Telegram: sent');
  else if (t.status === 'unconfigured') printWarning(`Telegram: not sent, unconfigured${why}`);
  else printWarning(`Telegram: failed${why}`);
}

function printHwSchedule(data) {
  const s = data.schedule || {};
  const sch = data.scheduler || {};
  const when = `every ${HW_DAY_NAMES[s.day] || s.day} at ${String(s.hour ?? 8).padStart(2, '0')}:00 UTC`;
  console.log(`Weekly hardware report: ${s.enabled ? `on, ${when}` : `off (would be ${when})`}`);
  console.log(`  Last sent: ${hwStamp(s.last_sent_at)}${s.last_item_id ? `  (inbox item ${s.last_item_id})` : ''}`);
  if (s.enabled) console.log(`  Next slot: ${hwStamp(data.next_slot_at)}`);
  if (s.last_error) printWarning(`Last delivery failed: ${s.last_error} (${s.consecutive_failures || 0} failed attempt(s) in a row)`);
  if (s.last_telegram_status) {
    const line = `Last Telegram ping: ${s.last_telegram_status}${s.last_telegram_error ? ` (${s.last_telegram_error})` : ''}, ${hwStamp(s.last_telegram_at)}`;
    if (s.last_telegram_status === 'sent' || s.last_telegram_status === 'held') console.log(`  ${line}`);
    else printWarning(line);
  }
  if (s.enabled && !sch.armed) printWarning(`The collector's weekly scheduler is not armed (${sch.env_flag || 'FLEET_HW_WEEKLY'}=1 turns it on), so nothing will be delivered until it is.`);
  if (!s.enabled) printInfo('Turn it on: quox fleet hw report set-schedule --on [--day mon] [--hour 8]');
  printInfo('Send one now: quox fleet hw report send');
}

/**
 * Map a raw /api/v1/gpu/nodes row to the flat shape `fleet gpu`'s table
 * expects. Keeps the GPU-specific field munging (device count + first GPU
 * name, MB -> GB, digest shortening, relative last-seen) local to this
 * command instead of teaching the shared table renderer about GPU rows.
 */
function formatGpuRow(node) {
  const summary = node.gpu_summary || {};
  const deviceCount = summary.device_count ?? 0;
  const names = Array.isArray(summary.names) ? summary.names : [];
  const gpus = deviceCount > 0
    ? `${deviceCount}x ${names[0] || 'GPU'}`
    : '—';

  const vramMb = summary.vram_total_mb;
  const vram = typeof vramMb === 'number' ? `${(vramMb / 1024).toFixed(1)} GB` : '—';

  const backends = Array.isArray(node.backends) ? node.backends.join(', ') : (node.backends || '—');

  const ward = node.ward_digest ? `${String(node.ward_digest).slice(0, 12)}…` : '—';

  const lastSeen = relativeTime(node.last_seen_at);

  return {
    host_id: node.host_id,
    gpus,
    vram,
    backends,
    status: node.status,
    ward,
    last_seen: lastSeen,
  };
}

/**
 * Render a Bastion host's status.last_seen for `fleet hosts` (quox#460).
 * Go's zero time.Time serialises as "0001-01-01T00:00:00Z" — a host that
 * has never checked in gets that literal string, not null/undefined, so a
 * plain falsy check would miss it and print a confusing century-old date.
 */
function formatBastionLastSeen(iso) {
  if (!iso) return 'never';
  const str = String(iso);
  if (str.startsWith('0001-01-01')) return 'never';
  return str;
}

/** Format an ISO timestamp as a short relative-time string ("5m ago"). */
function relativeTime(iso) {
  if (!iso) return '—';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - then) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

// ---------------------------------------------------------------------------
// fleet #425 part B — codex-provision / rehome-agent
//
// Both verbs ride the SAME governed exec path as `quox fleet exec` (POST
// /api/v1/tools/execute with tool_name=ssh_exec), never raw ssh, so policy
// evaluation and HITL approval on the risky/sudo steps apply naturally.
//
// THE 60s PROBLEM: QuoxBastion's /api/v1/exec has a hardcoded 60s cap
// (exec.go, known + unfixed) and the collector's own callBastion aborts at
// 30s. `npm install -g` and a QuoxAgent install (~25MB binary + setup) both
// blow through that, and a transport timeout SIGHUPs the child mid-run. So
// every long step is LAUNCHED detached with `systemd-run --collect` and then
// POLLED with short execs against a sentinel file. This is the lesson
// recorded in the quoxpert-deploy skill ("run long installs detached ...
// a transport timeout SIGHUPs the child mid-build").
// ---------------------------------------------------------------------------

/** Default Codex model written to ~/.codex/config.toml. */

/**
 * The total and per-category counts of a fleet tools list (largest category first; a tool with no category
 * is counted as "uncategorised"). Accepts the array or the {tools: [...]} envelope.
 */
export function fleetToolsSummary(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.tools) ? data.tools : []);
  const counts = new Map();
  for (const t of list) {
    const c = (t && typeof t.category === 'string' && t.category.trim()) ? t.category.trim() : 'uncategorised';
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  const byCategory = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = list.length;
  const line = total === 0 ? '0 fleet tools'
    : `${total} fleet tool${total === 1 ? '' : 's'} in ${byCategory.length} categor${byCategory.length === 1 ? 'y' : 'ies'}: `
      + byCategory.map(([c, n]) => `${c} ${n}`).join(', ');
  return { total, byCategory, line };
}

export const DEFAULT_CODEX_MODEL = 'gpt-5.4';

/** Tools whose input schema has a `host` field (collector reads input.host, not body.host_id). */
const TOOLS_READING_INPUT_HOST = new Set(['ssh_exec']);
const HW_HOST_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,62}|\d{1,3}(?:\.\d{1,3}){3})$/; // same shape the collector's fleet hw routes accept
const HW_PART_PRIORITIES = ['now', 'soon', 'later'];
const HW_PART_STATUSES = ['needed', 'ordered', 'fitted', 'dropped'];

/** Locates the vendored (bwrap-capable) codex binary on the host. */
export const CODEX_VENDOR_FIND_COMMAND =
  "find $(dirname $(readlink -f $(which codex)))/../.. -name codex -path '*vendor*'";

/** The one step a human must run themselves. Never scripted — see below. */
export const CODEX_LOGIN_COMMAND = 'codex login --device-auth';

/** GET <collector>/install must answer with a shell script, not a proxy page. */
export const INSTALL_SCRIPT_MAGIC = '#!/bin/bash';

/**
 * The REAL flag names from quoxagent/deploy/install.sh's Usage block. Kept as
 * a named map (not inlined) so fleet-provision.test.js can drift-guard it
 * against the script itself — guessing these silently installs an agent that
 * enrols nowhere.
 */
export const INSTALL_SH_FLAGS = {
  hostId: '--host-id',
  collector: '--collector',
  org: '--org-id',
  // SDK-AGENT-ENROL: single-use token install.sh exchanges for a per-host agent key + org.
  enrolToken: '--enrol-token',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** POSIX single-quote a string for safe embedding in a shell command. */
export function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the exact AppArmor profile body for the codex user-namespace rule.
 * `vendorPath` is the path found by CODEX_VENDOR_FIND_COMMAND.
 */
export function buildAppArmorProfile(vendorPath) {
  const path = String(vendorPath || '').trim();
  if (!path) {
    throw new Error(
      'Cannot build the AppArmor profile: no vendor codex path was detected on the host. '
      + `Run \`${CODEX_VENDOR_FIND_COMMAND}\` there and check codex is installed.`
    );
  }
  return [
    'abi <abi/4.0>,',
    'include <tunables/global>',
    `profile codex-userns ${path} flags=(unconfined) {`,
    '  userns,',
    '}',
    '',
  ].join('\n');
}

/**
 * Idempotently set the top-level `model` key in a config.toml body without
 * clobbering any other key. A missing key is inserted BEFORE the first
 * [table] header — appending at the end would silently land the key inside
 * whatever table happens to be last, which is a different setting entirely.
 */
export function upsertModelLine(existing, model) {
  const line = `model = "${model}"`;
  const text = existing == null ? '' : String(existing);
  if (!text.trim()) return `${line}\n`;

  const lines = text.split('\n');
  let firstTable = lines.findIndex((l) => /^[ \t]*\[/.test(l));
  if (firstTable === -1) firstTable = lines.length;

  const idx = lines.findIndex((l, i) => i < firstTable && /^[ \t]*model[ \t]*=/.test(l));
  if (idx !== -1) lines[idx] = line;
  else lines.splice(firstTable, 0, line);

  const out = lines.join('\n');
  return out.endsWith('\n') ? out : `${out}\n`;
}

/** Write a full config.toml body back to the host in one exec. */
export function buildConfigWriteCommand(content) {
  const body = String(content).endsWith('\n') ? String(content) : `${content}\n`;
  return `mkdir -p ~/.codex && cat > ~/.codex/config.toml <<'QUOX_CODEX_EOF'\n${body}QUOX_CODEX_EOF`;
}

/** Write the AppArmor profile and reload it (sudo — the governed path gates it). */
export function buildAppArmorInstallCommand(profileBody, target = '/etc/apparmor.d/codex-userns') {
  const body = String(profileBody).endsWith('\n') ? String(profileBody) : `${profileBody}\n`;
  return `sudo tee ${target} > /dev/null <<'QUOX_AA_EOF'\n${body}QUOX_AA_EOF\n`
    + `sudo apparmor_parser -r ${target}`;
}

/** Sentinel + log paths for a detached unit. */
export function detachedPaths(unit) {
  return { sentinel: `/tmp/${unit}.exit`, log: `/tmp/${unit}.log` };
}

/**
 * Launch `command` as a transient systemd unit so it survives the exec
 * transport closing, recording its exit code in a sentinel file.
 */
export function buildDetachedRun({ unit, command, sentinel, log }) {
  const inner = `{ ${command}; } > ${log} 2>&1; echo $? > ${sentinel}`;
  return `rm -f ${sentinel} ${log}; sudo systemd-run --collect --unit ${unit} `
    + `/bin/bash -lc ${shellSingleQuote(inner)}`;
}

/** Short exec used to poll a detached unit for completion. */
export function buildSentinelPollCommand(sentinel) {
  return `if [ -f ${sentinel} ]; then echo "DONE=$(cat ${sentinel})"; else echo PENDING; fi`;
}

/** Parse the sentinel poll output. */
export function parseSentinel(output) {
  const m = /DONE=(-?\d+)/.exec(String(output == null ? '' : output));
  if (!m) return { done: false, exitCode: null };
  return { done: true, exitCode: Number(m[1]) };
}

/** The full install pipe, using install.sh's REAL flags. */
export function buildRehomeInstallCommand({ collector, hostId, orgId }) {
  const base = String(collector).replace(/\/+$/, '');
  // quox#1223: fail loud, no `curl | bash` (see buildEnrolCommand). TLS verification stays on.
  return `( f=$(mktemp) && trap 'rm -f "$f"' EXIT && curl -fsSL ${base}/install -o "$f" && sudo bash "$f"`
    + ` ${INSTALL_SH_FLAGS.hostId} ${shellSingleQuote(hostId)}`
    + ` ${INSTALL_SH_FLAGS.collector} ${shellSingleQuote(base)}`
    + ` ${INSTALL_SH_FLAGS.org} ${shellSingleQuote(orgId)} )`;
}

// ── fleet enrol (Z2H-AGENTINST) ─────────────────────────────────────────────

export const ENROL_OS = ['linux', 'darwin'];
export const ENROL_ARCH = ['amd64', 'arm64'];

/** Exact wording when GET /install answers 503 (no installer shipped). */
export const ENROL_NO_INSTALLER_MESSAGE =
  'this install has no agent installer yet (quoxagent binaries not shipped); enrolment is not available';

/** Argument validation for `fleet enrol`. Returns a list of errors. */
export function validateEnrolArgs(hostId, options = {}) {
  const usage = 'Usage: quox fleet enrol <host> [--os linux --arch amd64|arm64] [--run]';
  const errors = [];
  if (!hostId || !String(hostId).trim()) errors.push(`Missing <host>. ${usage}`);
  else if (/[\s'"`$\;|&<>]/.test(String(hostId))) {
    errors.push(`<host> "${hostId}" has characters that are not valid in a host id (spaces, quotes, shell symbols). ${usage}`);
  }
  if (options.os !== undefined && !ENROL_OS.includes(String(options.os))) {
    errors.push(`--os must be one of ${ENROL_OS.join(', ')} (got "${options.os}"). ${usage}`);
  }
  if (options.arch !== undefined && !ENROL_ARCH.includes(String(options.arch))) {
    errors.push(`--arch must be one of ${ENROL_ARCH.join(', ')} (got "${options.arch}"). ${usage}`);
  }
  return errors;
}

/**
 * Pull the collector URL the serving collector templated into install.sh's
 * `COLLECTOR_URL="${COLLECTOR_URL:-<url>}"` default arm. Empty string when the
 * collector has no event URL configured (the script then refuses to run
 * without --collector).
 */
export function parseInstallerCollectorUrl(script) {
  const m = /^COLLECTOR_URL="\$\{COLLECTOR_URL:-([^}"]*)\}"$/m.exec(String(script || ''));
  return m ? m[1].trim() : '';
}

/**
 * Probe GET <base>/install. Returns { collectorUrl, bytes } or throws an Error
 * whose message is plain English, never a raw status dump. `fetchImpl` is
 * injectable for tests.
 */
// #2266: a loaded instance takes 10-23s to answer /install and the .sha256; wait 30s and retry once on a timeout.
export const ENROL_FETCH_TIMEOUT_MS = 30000;

/** GET `url` with a 30s timeout, retried once when (and only when) that timeout fires. TLS handling is fetch's own. */
export async function fetchEnrolResource(url, fetchImpl = fetch) {
  try {
    return await fetchImpl(url, { signal: AbortSignal.timeout(ENROL_FETCH_TIMEOUT_MS) });
  } catch (err) {
    if (!err || (err.name !== 'TimeoutError' && err.name !== 'AbortError')) throw err;
    return fetchImpl(url, { signal: AbortSignal.timeout(ENROL_FETCH_TIMEOUT_MS) });
  }
}

export async function probeEnrolInstaller(base, fetchImpl = fetch) {
  const root = String(base).replace(/\/+$/, '');
  const url = `${root}/install`;
  let resp;
  try {
    resp = await fetchEnrolResource(url, fetchImpl);
  } catch (err) {
    throw new Error(
      `Could not reach ${url} (${err.message}). Check the Quox instance is running and reachable from this machine.`
    );
  }
  if (resp.status === 503) throw new Error(`Enrolment is not available: ${ENROL_NO_INSTALLER_MESSAGE}.`);
  if (!resp.ok) {
    throw new Error(`Enrolment is not available: GET ${url} answered HTTP ${resp.status}, not an installer.`);
  }
  const script = await resp.text();
  if (!script.startsWith(INSTALL_SCRIPT_MAGIC)) {
    throw new Error(
      `Enrolment is not available: ${url} answered but not with the QuoxAgent installer `
      + '(a proxy error page or a login redirect is in the way). Point the profile at the Quox instance itself.'
    );
  }
  return { collectorUrl: parseInstallerCollectorUrl(script), bytes: script.length };
}

/**
 * The exact command to run ON the host. `base` is the URL the installer is
 * fetched from (the collector's own templated LAN URL when it has one, else
 * the instance URL); `collector` is the URL the agent will report to.
 *
 * Fail loud (quox#1223): the script is downloaded to a temp file with
 * `curl -f` and only then run, inside a subshell, so a curl failure (TLS
 * error, HTTP error) stops the command with curl's non-zero exit and nothing
 * is piped into bash. TLS verification stays ON unless the operator passes
 * `insecureTls` (the explicit --insecure-tls opt-in).
 */
export function buildEnrolCommand({ base, collector, hostId, insecureTls = false, tlsPin = null, binarySha256 = null }) {
  const root = String(base).replace(/\/+$/, '');
  const coll = String(collector || root).replace(/\/+$/, '');
  // REL-423: binary integrity out of band. install.sh fetches the agent binary from the collector URL (plain http
  // on a default install) and fails closed when BINARY_SHA256 does not match; the CLI read this hash over its own
  // verified connection, so a MITM on the binary download cannot swap it.
  const sha = /^[0-9a-f]{64}$/.test(String(binarySha256 || '')) ? `env BINARY_SHA256=${binarySha256} ` : '';
  const flags = ` ${INSTALL_SH_FLAGS.hostId} ${shellSingleQuote(hostId)} ${INSTALL_SH_FLAGS.collector} ${shellSingleQuote(coll)} )`;
  if (tlsPin && !insecureTls) {
    // REL-423: a self-signed edge with TLS verification ON and no -k. The install's own certificate rides in the
    // command as the only trusted CA (--cacert: chain + hostname checked) and its public key is pinned too
    // (--pinnedpubkey: a different key aborts with curl exit 90). Both were read over a verified handshake.
    const { pem, pin } = pemAndPinParts(tlsPin);
    return `( f=$(mktemp) && c=$(mktemp) && trap 'rm -f "$f" "$c"' EXIT && printf -- '${pem}' > "$c"`
      + ` && curl -fsSL --cacert "$c" --pinnedpubkey 'sha256//${pin}' ${root}/install -o "$f" && sudo ${sha}bash "$f"` + flags;
  }
  const curl = insecureTls ? 'curl -fsSLk' : 'curl -fsSL';
  if (sha) return `( f=$(mktemp) && trap 'rm -f "$f"' EXIT && ${curl} ${root}/install -o "$f" && sudo ${sha}bash "$f"` + flags;
  return `( f=$(mktemp) && trap 'rm -f "$f"' EXIT && ${curl} ${root}/install -o "$f" && sudo bash "$f"`
    + ` ${INSTALL_SH_FLAGS.hostId} ${shellSingleQuote(hostId)}`
    + ` ${INSTALL_SH_FLAGS.collector} ${shellSingleQuote(coll)} )`;
}

/**
 * SDK-AGENT-ENROL: append the per-host enrolment credentials to a command from
 * buildEnrolCommand. The token (single use, 15 min, bound to this host and the
 * caller's org) is exchanged by install.sh for the host's own agent key; the
 * org is passed too so install.sh can refuse a token from another org.
 *
 * SDK-ENROL-FOLLOWUPS: the token never rides in argv, where `ps` shows it to
 * every user on the host. It is piped on stdin by the shell builtin printf (a
 * builtin in bash, dash and zsh, so no process carries it as an argument) into
 * `sudo ... bash "$f" ... --enrol-token -`, which install.sh reads from stdin.
 * That works because the command runs the installer from a temp file, so its
 * stdin is free; sudo reads any password from the terminal, not stdin. (For a
 * `curl ... | sudo bash -s --` install, stdin is the script itself: there
 * install.sh takes QUOX_ENROL_TOKEN from the environment instead.)
 */
export function withEnrolCredentials(command, { enrolToken, orgId } = {}) {
  if (!/^[0-9a-f]{64}$/.test(String(enrolToken || ''))) throw new Error('The instance returned a malformed enrolment token.');
  if (!orgId || !String(orgId).trim()) throw new Error('The enrolment token came back without an org; refusing to print a command that enrols nowhere.');
  const cmd = String(command);
  const iSudo = cmd.lastIndexOf(' && sudo ');
  if (!cmd.endsWith(' )') || iSudo < 0) throw new Error('internal: enrol command has an unexpected shape');
  const head = cmd.slice(0, iSudo + ' && '.length);
  const tail = cmd.slice(iSudo + ' && '.length, -2);
  return `${head}printf '%s\\n' ${shellSingleQuote(enrolToken)} | ${tail}`
    + ` ${INSTALL_SH_FLAGS.enrolToken} - ${INSTALL_SH_FLAGS.org} ${shellSingleQuote(orgId)} )`;
}

/**
 * SDK-AGENT-ENROL: mint a single-use enrolment token for <hostId>. Only the
 * host is sent: the collector takes the org from the caller's session and
 * requires a human org admin.
 */
/**
 * SDK-ENROL-FOLLOWUPS (VULCAN FND_01M7AWDW287D28ZZ9D7SVX0NVV): `fleet enrol --run`
 * sends the install command as governed ssh_exec input. The collector stores that
 * input (tool_approvals.input_json, readable by approvers) and the host runs it as
 * a systemd-run / bash -c argv, so a token in it is exposed twice. With --run the
 * token is therefore never in any command: this first step makes a one-time RSA
 * key pair on the host (umask 077, root-only, the private half never leaves the
 * host) and prints only the public half; the CLI seals the token to it
 * (sealEnrolToken) and the install command carries only that ciphertext, which the
 * host decrypts straight into install.sh's stdin and then deletes the key.
 */
// SDK-ENROL-LOWS (VULCAN LOW): the key dir removes itself after this long even when the install is denied,
// never approved, or never sent (a systemd timer; a detached sleep where systemd-run is unavailable). It is
// twice the 15-minute enrol token lifetime, so it never pulls the key from under an install that can still work.
export const ENROL_KEYDIR_TTL_SECONDS = 1800;
export const ENROL_KEYGEN_COMMAND = "sudo sh -c 'umask 077; d=$(mktemp -d -t quox-enrol.XXXXXXXXXX) || exit 1; "
  + 'if openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$d/key.pem" 2>/dev/null '
  + '&& openssl pkey -in "$d/key.pem" -pubout -out "$d/pub.pem" 2>/dev/null; '
  + 'then if ! systemd-run --quiet --on-active=' + ENROL_KEYDIR_TTL_SECONDS + ' /bin/rm -rf -- "$d" </dev/null >/dev/null 2>&1; '
  + 'then (sleep ' + ENROL_KEYDIR_TTL_SECONDS + '; rm -rf -- "$d") </dev/null >/dev/null 2>&1 & fi; '
  + 'echo "QUOX_ENROL_KEYDIR=$d"; cat "$d/pub.pem"; else rm -rf "$d"; echo "openssl could not make the enrol key" >&2; exit 1; fi\'';

const ENROL_KEYDIR_RE = /^(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/;
// The parsed dir later goes into a governed `sudo rm -rf`, so the host may only name a dir mktemp made
// (VULCAN LOW: a host reporting /etc must never become an rm card).
const ENROL_KEYDIR_BASENAME_RE = /^(?:tmp|quox-enrol)\.[A-Za-z0-9]{6,}$/;
function hostReportedEnrolKeyDir(dir) {
  return validEnrolKeyDir(dir) && ENROL_KEYDIR_BASENAME_RE.test(dir.split('/').pop());
}

function validEnrolKeyDir(dir) {
  return typeof dir === 'string' && ENROL_KEYDIR_RE.test(dir) && !dir.split('/').some((seg) => seg === '..' || seg === '.');
}

/** Parse ENROL_KEYGEN_COMMAND's output into { keyDir, publicKeyPem }. */
export function parseEnrolKeygen(output) {
  const text = String(output == null ? '' : output);
  const dir = (/^QUOX_ENROL_KEYDIR=(\S+)\s*$/m.exec(text) || [])[1];
  const pem = (/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(text) || [])[0];
  if (!hostReportedEnrolKeyDir(dir)) throw new Error('The host did not report a usable one-time enrol key directory.');
  if (!pem) throw new Error('The host did not return a public key for the one-time enrol key (is openssl installed there?).');
  try { createPublicKey(pem); } catch { throw new Error('The host returned a public key for the one-time enrol key that does not parse.'); }
  return { keyDir: dir, publicKeyPem: pem };
}

/** Seal the enrol token (plus the newline install.sh reads up to) to the host's one-time public key. */
export function sealEnrolToken(enrolToken, publicKeyPem) {
  if (!/^[0-9a-f]{64}$/.test(String(enrolToken || ''))) throw new Error('The instance returned a malformed enrolment token.');
  return publicEncrypt(
    { key: publicKeyPem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(`${enrolToken}\n`),
  ).toString('base64');
}

/**
 * The --run counterpart of withEnrolCredentials: the same install, but stdin is the
 * sealed token decrypted on the host with its one-time key, which is removed after,
 * whatever the outcome (the exit code of the install is kept).
 */
export function withSealedEnrolCredentials(command, { sealedToken, keyDir, orgId } = {}) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(String(sealedToken || ''))) throw new Error('internal: malformed sealed enrolment token');
  if (!validEnrolKeyDir(keyDir)) throw new Error('internal: bad one-time enrol key directory');
  if (!orgId || !String(orgId).trim()) throw new Error('The enrolment token came back without an org; refusing to run a command that enrols nowhere.');
  const cmd = String(command);
  const iSudo = cmd.lastIndexOf(' && sudo ');
  if (!cmd.endsWith(' )') || iSudo < 0) throw new Error('internal: enrol command has an unexpected shape');
  const head = cmd.slice(0, iSudo + ' && '.length);
  const tail = cmd.slice(iSudo + ' && '.length, -2);
  const dir = shellSingleQuote(keyDir);
  return `${head}printf '%s' '${sealedToken}' | openssl base64 -d -A`
    + ` | openssl pkeyutl -decrypt -inkey ${shellSingleQuote(`${keyDir}/key.pem`)} -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256`
    + ` | ${tail} ${INSTALL_SH_FLAGS.enrolToken} - ${INSTALL_SH_FLAGS.org} ${shellSingleQuote(orgId)} )`
    + `; rc=$?; rm -rf -- ${dir}; (exit $rc)`;
}

export async function issueEnrolToken(client, hostId) {
  const ep = resolveEndpoint('v1.agents.enroll.issue');
  let data;
  try {
    data = await client.post(ep.path, { service: ep.service, body: { host_id: hostId } });
  } catch (err) {
    if (err && err.status === 403) {
      throw new Error('Enrolling a host needs a human org admin session for the active org (agent and service tokens cannot mint enrolment tokens).');
    }
    if (err && err.status === 409) {
      throw new Error(`${hostId} is already enrolled in a different org on this instance; revoke it there first.`);
    }
    throw err;
  }
  if (!data || !data.enrol_token || !data.org_id) {
    throw new Error('The instance answered but returned no enrolment token or org; it may predate per-host enrolment.');
  }
  return { enrolToken: data.enrol_token, orgId: data.org_id, expiresAt: data.expires_at };
}

// ── fleet unenrol (SDK-FLEET-UNENROL) ───────────────────────────────────────

/** Argument validation for `fleet unenrol`: the same host id rules as `fleet enrol`. */
export function validateUnenrolArgs(hostId) {
  return validateEnrolArgs(hostId, {}).map((e) => e.replace(
    /Usage: quox fleet enrol <host> \[--os linux --arch amd64\|arm64\] \[--run\]/,
    'Usage: quox fleet unenrol <host> [--yes]',
  ));
}

/**
 * Plain words for each error the revoke route answers, with a Next: hint.
 * Returns null for anything else, so an unknown failure surfaces as the server said it.
 */
export function unenrolErrorMessage(err, hostId) {
  const status = err && err.status;
  const code = (err && (err.code || (err.body && err.body.error))) || '';
  const none = 'Nothing was revoked.';
  if (status === 404) {
    return `There is no active enrolment credential for ${hostId} in this org. ${none}\n`
      + `Next: run \`quox fleet agents\` to see the hosts enrolled here; ${hostId} may already be revoked, or enrolled in another org (switch with \`quox org switch\`).`;
  }
  if (status === 403 && code === 'org_required') {
    return `This session has no active org, so there is no org to revoke ${hostId} from. ${none}\n`
      + 'Next: pick the org with `quox org switch`, then re-run.';
  }
  if (status === 403) {
    return `Revoking needs a human org admin: only a human org admin can revoke an enrolment credential (agent and service tokens cannot). ${none}\n`
      + 'Next: sign in as an org admin of this org with `quox login`, then re-run.';
  }
  if (status === 400) {
    return `The instance says ${hostId} is not a valid host id. ${none}\n`
      + 'Next: copy the exact host id from `quox fleet agents`.';
  }
  if (status === 503) {
    return `The instance's enrolment credential store is unavailable right now. ${none}\n`
      + 'Next: check the collector with `quox doctor`, then re-run.';
  }
  return null;
}

/** POST /api/v1/agents/enroll/revoke with only the host id; the org comes from the session. */
export async function revokeEnrolment(client, hostId) {
  const ep = resolveEndpoint('v1.agents.enroll.revoke');
  let data;
  try {
    data = await client.post(ep.path, { service: ep.service, body: { host_id: hostId } });
  } catch (err) {
    const msg = unenrolErrorMessage(err, hostId);
    if (msg) {
      const e = new Error(msg);
      e.status = err.status;
      if (err.exitCode !== undefined) e.exitCode = err.exitCode;
      throw e;
    }
    throw err;
  }
  if (!data || data.ok !== true) {
    throw new Error(`The instance answered but did not confirm the revoke for ${hostId}; treat it as not revoked.\n`
      + `Next: run \`quox fleet unenrol ${hostId}\` again, or check \`quox fleet agents\`.`);
  }
  return data;
}

/** Validate a { pem, pin } pair and return the shell-safe parts (base64 only, so nothing can break out of quotes). */
function pemAndPinParts({ pem, pin }) {
  const body = String(pem || '').replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(body) || !/^[A-Za-z0-9+/]{43}=$/.test(String(pin || ''))) throw new Error('invalid TLS pin');
  const lines = body.match(/.{1,64}/g).join('\\n');
  return { pem: `-----BEGIN CERTIFICATE-----\\n${lines}\\n-----END CERTIFICATE-----\\n`, pin };
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * REL-423: the URL another host fetches the installer from. The instance's own TLS edge (it proxies /install and
 * /download/quoxagent-* to the collector), with a loopback profile host (the host CLI's `local` profile is
 * https://localhost:3000) swapped for the LAN host the collector advertises (COLLECTOR_LAN_URL, set by setup.sh).
 * Returns null when a loopback base has no LAN host to swap in.
 */
export function edgeInstallerBase(base, collectorUrl) {
  const u = new URL(String(base));
  if (LOOPBACK_HOSTNAMES.has(u.hostname)) {
    let lan = '';
    try { lan = collectorUrl ? new URL(collectorUrl).hostname : ''; } catch { lan = ''; }
    if (!lan || LOOPBACK_HOSTNAMES.has(lan)) return null;
    u.hostname = lan;
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * REL-423: read the edge's certificate over a VERIFIED handshake (Node's CAs plus NODE_EXTRA_CA_CERTS, hostname
 * checked) and return { pem, pin } (pin = base64 SHA-256 of the SPKI, curl's --pinnedpubkey form). Throws with a
 * plain reason when the certificate cannot be verified, so no pin is ever taken from an unverified peer.
 */
export function readEdgeTlsPin(url, { connect = tls.connect, timeoutMs = 10000 } = {}) {
  const u = new URL(String(url));
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port || 443);
  const isIp = /^[0-9.]+$/.test(host) || host.includes(':');
  return new Promise((resolve, reject) => {
    const sock = connect({ host, port, servername: isIp ? undefined : host, rejectUnauthorized: true });
    const done = (fn, v) => { try { sock.destroy(); } catch { /* closed */ } fn(v); };
    sock.setTimeout?.(timeoutMs, () => done(reject, new Error(`timed out reading the TLS certificate of ${u.host}`)));
    sock.once('error', (err) => done(reject, new Error(`cannot verify the TLS certificate of ${u.host} (${err.code || err.message})`)));
    sock.once('secureConnect', () => {
      try {
        const raw = sock.getPeerCertificate(true)?.raw;
        if (!raw) throw new Error(`no certificate from ${u.host}`);
        const x = new X509Certificate(raw);
        const spki = x.publicKey.export({ type: 'spki', format: 'der' });
        done(resolve, { pem: x.toString(), pin: createHash('sha256').update(spki).digest('base64') });
      } catch (err) { done(reject, err); }
    });
  });
}

/** Argument validation for `fleet codex-provision`. Returns a list of errors. */
export function validateCodexProvisionArgs(hostId, options = {}) {
  const usage = 'Usage: quox fleet codex-provision <hostId> [--model <model>]';
  const errors = [];
  if (!hostId || !String(hostId).trim()) errors.push(`Missing <hostId>. ${usage}`);
  if (options.model !== undefined && !String(options.model).trim()) {
    errors.push(`--model needs a model name, e.g. --model ${DEFAULT_CODEX_MODEL}. ${usage}`);
  }
  return errors;
}

/** Argument validation for `fleet rehome-agent`. Returns a list of errors. */
export function validateRehomeArgs(hostId, options = {}) {
  const usage = 'Usage: quox fleet rehome-agent <hostId> --collector <url> --org <orgId>';
  const errors = [];
  if (!hostId || !String(hostId).trim()) errors.push(`Missing <hostId>. ${usage}`);
  const collector = options.collector == null ? '' : String(options.collector).trim();
  const org = options.org == null ? '' : String(options.org).trim();
  if (!collector) errors.push(`Missing --collector <url>. ${usage}`);
  else if (!/^https?:\/\//i.test(collector)) {
    errors.push(
      '--collector must be an absolute http(s) URL, e.g. --collector http://192.0.2.126:9848'
    );
  }
  if (!org) errors.push(`Missing --org <orgId>. ${usage}`);
  return errors;
}

/**
 * Normalise a governed-exec response into { ok, pending, text, error }.
 * `pending: true` is the collector's real approval-gate shape (agentTools.js:
 * { success:false, pending:true, approvalId, instructions }) — a gated step is
 * NOT a failure, it is waiting on a human.
 */
export function describeGovernedResult(data) {
  const raw = (data && typeof data === 'object' && data.result !== undefined) ? data.result : data;
  if (raw && typeof raw === 'object') {
    if (raw.pending === true) {
      return {
        ok: false,
        pending: true,
        approvalId: raw.approvalId || null,
        text: raw.instructions || raw.message || 'Awaiting human approval.',
        error: null,
      };
    }
    const text = [raw.stdout, raw.stderr].filter(Boolean).join('\n').trim()
      || (typeof raw.output === 'string' ? raw.output.trim() : '');
    const ok = raw.success === false
      ? false
      : (typeof raw.exit_code === 'number' ? raw.exit_code === 0 : true);
    return { ok, pending: false, text, error: raw.error || null };
  }
  return { ok: true, pending: false, text: raw == null ? '' : String(raw), error: null };
}

/**
 * quox#2271: sha256 of an ssh_exec input as the approval gate fingerprints it (control fields stripped, keys
 * sorted, JSON). `fleet enrol --resume` compares it with the approval's input_fingerprint, so an approval for
 * another host or another command is refused.
 */
export function sshExecInputFingerprint(host, command) {
  return createHash('sha256').update(JSON.stringify({ command, host })).digest('hex');
}

/**
 * quox#2271: classify GET /api/v1/approvals/:id/result. `done` carries the approved step's stored output (as
 * describeGovernedResult), `waiting` means no human decision or still executing, `refused` means it will never
 * produce a usable result (denied, withdrawn, expired, failed, or outcome unknown).
 */
export function approvalOutcome(data) {
  const status = data && data.status;
  const hasResult = data && data.result !== null && data.result !== undefined;
  if (status === 'approved' && hasResult) {
    if (data.outcome_unknown) return { state: 'refused', reason: 'was approved but its outcome is unknown' };
    return { state: 'done', described: describeGovernedResult({ result: data.result }) };
  }
  if (status === 'pending') return { state: 'waiting', reason: 'still waiting on a human decision' };
  if (status === 'resuming' || status === 'approved') return { state: 'waiting', reason: 'approved and still executing' };
  const reasons = {
    denied: 'was denied',
    withdrawn: 'was withdrawn',
    expired: 'has expired',
    expire_close_failed: 'has expired',
    error: 'was approved but the step failed',
  };
  return { state: 'refused', reason: reasons[status] || `is in state ${status || 'unknown'}` };
}

/** Fail loudly with the pending-approval detail when a governed step is gated. */
function approvalError(step, described) {
  return new Error(
    `${step} is waiting on human approval${described.approvalId ? ` (approval ${described.approvalId})` : ''}. `
    + `${described.text}\nApprove it, then re-run this command — every step is idempotent.`
  );
}

export function registerFleetCommands(program, ctx) {
  const { client, auth } = ctx;

  const fleet = program
    .command('fleet')
    .description('Fleet monitoring and management');

  fleet
    .command('status')
    .alias('health') // #620: 'quox fleet health' was a dead end; it's the verb people reach for.
    .description('Show fleet status (connection counts plus per-host state)')
    .action(async () => {
      auth.requireAuth();
      // fleet #458: /api/v1/fleet/status is a summary-shaped alias
      // ({ status, total_agents, connected, stale, dead, timestamp }) — it
      // has never returned an `agents`/`hosts` array. Reading data.agents ||
      // data.hosts always fell through to [], so the table rendered zero
      // rows and printed only a dim "No results." line: functionally
      // silent. Render the real status fields plus the per-host table
      // (same shape as `fleet agents`) so the verb actually says something.
      const statusEp = resolveEndpoint('v1.fleet.status.list');
      const status = await client.get(statusEp.path, { service: statusEp.service });
      const agentsEp = resolveEndpoint('v1.agents.list');
      const agentsData = await client.get(agentsEp.path, { service: agentsEp.service });
      const hosts = (agentsData.agents || agentsData || []).map(a => ({
        ...a,
        status: typeof a.status === 'object' ? (a.status?.health ?? a.status?.state ?? '-') : a.status,
        last_seen: typeof a.status?.last_seen_seconds === 'number'
          ? `${a.status.last_seen_seconds}s ago`
          : (a.last_seen ?? '-'),
      }));

      const format = program.opts().output;

      if (format === 'json') {
        console.log(JSON.stringify({ ...status, hosts }, null, 2));
        return;
      }

      if (format === 'quiet') {
        formatOutput({
          columns: ['host_id', 'status', 'version', 'last_seen'],
          rows: hosts,
        }, { format, emptyMessage: 'No hosts reporting.' });
        return;
      }

      formatDetail(status, {
        format,
        title: 'Fleet Status',
        fields: ['status', 'total_agents', 'connected', 'stale', 'dead', 'timestamp'],
        labels: {
          status: 'Status', total_agents: 'Total Agents', connected: 'Connected',
          stale: 'Stale', dead: 'Dead', timestamp: 'As Of',
        },
      });
      console.log('');
      formatOutput({
        columns: ['host_id', 'status', 'version', 'last_seen'],
        headers: ['Host', 'Status', 'Version', 'Last Seen'],
        rows: hosts,
      }, { format, emptyMessage: 'No hosts reporting.' });
    });

  fleet
    .command('summary')
    .description('Show fleet summary')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('v1.fleet.summary.list').path, { service: resolveEndpoint('v1.fleet.summary.list').service });
      // fleet #387: the route returns a NESTED shape —
      // { total_agents, connection: {connected, stale, dead},
      //   health: {healthy, warning, critical}, resources: {...} } —
      // but this read five flat keys that don't exist at the top level, so
      // every field rendered as a dash. Flattened here rather than renaming
      // the labels, so the display keeps its meaning:
      //   Degraded <- health.warning, Down <- connection.dead.
      // `warning` and `critical` are distinct health states, so `critical`
      // is surfaced too instead of being silently folded into Down.
      const flat = {
        total: data.total_agents,
        connected: data.connection?.connected,
        healthy: data.health?.healthy,
        degraded: data.health?.warning,
        critical: data.health?.critical,
        stale: data.connection?.stale,
        down: data.connection?.dead,
      };
      formatDetail({ ...data, ...flat }, {
        format: program.opts().output,
        title: 'Fleet Summary',
        fields: ['total', 'connected', 'healthy', 'degraded', 'critical', 'stale', 'down'],
        labels: {
          total: 'Total', connected: 'Connected', healthy: 'Healthy',
          degraded: 'Degraded', critical: 'Critical', stale: 'Stale', down: 'Down',
        },
      });
    });

  fleet
    .command('agents')
    .description('List fleet agents')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('v1.agents.list').path, { service: resolveEndpoint('v1.agents.list').service });
      formatOutput({
        // fleet #392: status is a nested object and last_seen only exists
        // inside it as last_seen_seconds; both rendered as dashes flat.
        columns: ['host_id', 'status', 'version', 'last_seen'],
        headers: ['Host', 'Status', 'Version', 'Last Seen'],
        rows: (data.agents || data || []).map(a => ({
          ...a,
          status: typeof a.status === 'object' ? (a.status?.health ?? a.status?.state ?? '-') : a.status,
          last_seen: typeof a.status?.last_seen_seconds === 'number'
            ? `${a.status.last_seen_seconds}s ago`
            : (a.last_seen ?? '-'),
        })),
      }, { format: program.opts().output });
    });

  fleet
    .command('hosts')
    .description('List hosts known to the Bastion registry (quox#460) — the full inventory, not just heartbeating agents')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.hosts.list');
      // quox#1224: on an install with no Bastion the collector answers from the agent registry (200) or, with
      // no agents either, a 503 whose body says so in a sentence. Either way the operator reads that sentence,
      // never a bare status code.
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        if (err && err.status === 503 && err.body && err.body.bastion === false) {
          data = { hosts: [], bastion: false, message: err.body.message || err.body.error };
        } else {
          throw err;
        }
      }
      if (data && data.bastion === false && data.message && program.opts().output !== 'json') printInfo(data.message);
      const raw = data.hosts || data || [];
      const rows = (raw || []).map(h => ({
        id: h.id,
        ip: h.ip,
        group: h.group,
        state: h.status?.state ?? '-',
        health: h.status?.health ?? '-',
        last_seen: formatBastionLastSeen(h.status?.last_seen),
      }));
      formatOutput({
        columns: ['id', 'ip', 'group', 'state', 'health', 'last_seen'],
        headers: ['Host', 'IP', 'Group', 'State', 'Health', 'Last Seen'],
        rows,
      }, { format: program.opts().output, emptyMessage: data && data.bastion === false ? 'No agents enrolled yet.' : 'No hosts in the Bastion registry.' });
    });

  fleet
    .command('ping [host]')
    .description('Refresh Bastion host state by pinging every host (or one); org admin, writes a quox.fleet.ping evidence envelope')
    .action(async (host) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.ping');
      const data = await client.post(ep.path, { service: ep.service, body: host ? { host } : {}, timeout: 60000 });
      const results = data.results || [];
      const summary = data.summary || { requested: results.length, reachable: results.filter(r => r.reachable).length, unreachable: results.filter(r => !r.reachable).length };
      if (program.opts().output === 'json') {
        formatDetail({ success: data.success !== false, results, summary }, { format: 'json' });
        return;
      }
      formatOutput({
        columns: ['host_id', 'reachable', 'latency'],
        headers: ['Host', 'Reachable', 'Latency'],
        rows: results.map(r => ({
          host_id: r.host_id,
          reachable: r.reachable ? 'yes' : (r.error ? `no (${r.error})` : 'no'),
          latency: typeof r.latency_ms === 'number' ? `${r.latency_ms}ms` : '-',
        })),
      }, { format: program.opts().output, emptyMessage: 'No hosts answered the ping.' });
      printInfo(`${summary.reachable} of ${summary.requested} reachable, ${summary.unreachable} unreachable`);
    });

  fleet
    .command('gpu')
    .description('List the durable GPU fleet')
    .action(async () => {
      auth.requireAuth();
      const data = await client.get(resolveEndpoint('v1.gpu.nodes.list').path, { service: resolveEndpoint('v1.gpu.nodes.list').service });
      const nodes = data.nodes || data.rows || data;
      const rows = (nodes || []).map(formatGpuRow);
      formatOutput({
        columns: ['host_id', 'gpus', 'vram', 'backends', 'status', 'ward', 'last_seen'],
        headers: ['Host', 'GPUs', 'VRAM', 'Backends', 'Status', 'Ward', 'Last Seen'],
        rows,
      }, { format: program.opts().output, emptyMessage: 'No GPU nodes enrolled yet.' });
    });

  // HYPERION-NEXT P13 S1 (quoxbastion#50): bind this org to its OWN Bastion (a vault credential of type bastion).
  // Store only for now: nothing routes fleet reads to it until P13 S3. `test` comes in S2. set and clear are a human
  // org admin's act (the collector refuses anyone else, and chat never runs them); the token is never printed.
  const bastion = fleet
    .command('bastion')
    .description('This org\'s own Bastion: bind one from the vault, show what is bound, or clear it');

  bastion
    .command('show')
    .description('Show the Bastion bound to this org: URL, TLS fingerprint, when and by whom, and the last test (never the token)')
    .option('--json', 'print the raw answer as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.bastion.binding.get');
      const data = await client.get(ep.path, { service: ep.service });
      if (!data || data.success === false) {
        throw new QuoxUserError(`The Bastion binding could not be read: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'bastion_show_failed', next: 'quox fleet bastion show' });
      }
      if (options.json || program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printBastionBinding(data);
    });

  bastion
    .command('set')
    .description('Bind this org to its own Bastion, from a vault credential of type bastion (human org admin). The URL and certificate are checked first.')
    .requiredOption('--credential <id>', 'the vault credential id (quox vault list)')
    .action(async (options) => {
      auth.requireAuth();
      const id = String(options.credential || '').trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new QuoxUserError(`"${options.credential}" is not a vault credential id.`, { code: 'bad_args', next: 'quox vault list' });
      const ep = resolveEndpoint('v1.fleet.bastion.binding.set');
      const data = await client.put(ep.path, { service: ep.service, body: { credential_id: id } });
      if (!data || data.success === false) {
        throw new QuoxUserError(`No Bastion was bound: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'bastion_set_failed', next: 'quox fleet bastion show' });
      }
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      const how = data.verified_by === 'pinned_fingerprint' ? 'certificate matches the pinned fingerprint' : data.verified_by === 'public_chain' ? 'certificate chains to a public CA' : 'certificate checked';
      printEvent(glyphLine('bastion', 'org bastion bound', { result: `${(data.binding && data.binding.base_url) || '-'} (${how})`, status: 'ok' }));
      printSuccess(`Bound this org to its own Bastion (${how.replace('certificate', 'the certificate')})`);
      printBastionBinding(data);
    });

  // HYPERION-NEXT P13 S2: test the bound Bastion through the collector (any member of the org; it is a read). A failure
  // is an error in plain words with a non-zero exit, never "0 hosts". The collector never sends the token.
  bastion
    .command('test')
    .description('Test this org\'s own Bastion: its health check and the host count, over the pinned TLS check (records the result for show)')
    .option('--json', 'print the raw answer as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.bastion.test');
      let data;
      try {
        data = await client.post(ep.path, { service: ep.service, body: {}, timeout: 30000 });
      } catch (err) {
        const b = err && err.body && typeof err.body === 'object' ? err.body : null;
        if (!b) throw err;
        data = b;
      }
      if (!data || data.success === false || !data.test) {
        throw new QuoxUserError(`The Bastion test did not run: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'bastion_test_failed', next: 'quox fleet bastion show' });
      }
      const t = data.test;
      const asJson = options.json || program.opts().output === 'json';
      if (asJson) formatDetail(data, { format: 'json' });
      if (!t.ok) {
        if (!asJson) printEvent(glyphLine('bastion', 'org bastion test', { result: t.error || 'failed', status: 'fail' }));
        throw new QuoxUserError(`Bastion test failed: ${t.error || t.error_code || 'no reason given'}`, { code: t.error_code || 'bastion_test_failed', next: 'quox fleet bastion show' });
      }
      if (asJson) return;
      const hosts = `${t.host_count} host${t.host_count === 1 ? '' : 's'}`;
      const how = t.verified_by === 'pinned_fingerprint' ? 'certificate matches the pinned fingerprint' : t.verified_by === 'public_chain' ? 'certificate chains to a public CA' : 'certificate checked';
      printEvent(glyphLine('bastion', 'org bastion test', { result: `${hosts} (${how})`, status: 'ok' }));
      printSuccess(`Bastion test passed: ${data.base_url || 'the bound Bastion'} answered, ${hosts} in its registry (${how})`);
      if (data.note) console.log(`  ${data.note}`);
    });

  // HYPERION-NEXT P13 S4: this org's approval-grant signing key PUBLIC key, so a human org admin can switch on their
  // bound Bastion's approval gate. The collector takes the org from the signed-in user (no org is sent) and returns
  // only the public key, its fingerprint and key id. An error is an error, never an empty key line.
  bastion
    .command('approval-key')
    .description('Show this org\'s approval-grant public key and the YAML that switches on your Bastion\'s approval gate (human org admin)')
    .option('--json', 'print the raw answer as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.bastion.approval_key.get');
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service });
      } catch (err) {
        const b = err && err.body && typeof err.body === 'object' ? err.body : null;
        if (!b) throw err;
        data = b;
      }
      if (!data || data.success === false || typeof data.public_key !== 'string' || !data.public_key || typeof data.fingerprint !== 'string' || !data.fingerprint) {
        throw new QuoxUserError(`The approval key could not be read: ${(data && (data.error || data.error_code)) || 'the collector answered without a key'}`, { code: (data && data.error_code) || 'approval_key_failed', next: 'quox fleet bastion show' });
      }
      if (options.json || program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printEvent(glyphLine('bastion', 'org approval key', { result: data.fingerprint, status: 'ok' }));
      console.log(`  Public key:  ${data.public_key}`);
      console.log(`  Fingerprint: ${data.fingerprint} (sha256 of the key)`);
      if (data.key_id) console.log(`  Key id:      ${data.key_id}`);
      console.log('');
      console.log('  Paste this into your Bastion config to switch its approval gate on (mode is always, risky or never):');
      console.log('');
      console.log(`approval:\n  mode: risky\n  trusted_public_keys:\n    - ${data.public_key}`);
    });

  bastion
    .command('clear')
    .description('Remove this org\'s Bastion binding (human org admin). Asks first unless --yes.')
    .option('-y, --yes', 'skip the confirmation (required without a terminal)')
    .action(async (options) => {
      auth.requireAuth();
      if (!(options.yes || program.opts().yes)) {
        const isTTY = ctx.isTTY || (() => Boolean(process.stdin.isTTY));
        if (!isTTY()) {
          throw new QuoxUserError('quox fleet bastion clear needs confirmation; re-run with --yes in a non-interactive shell (quox fleet bastion clear --yes).', { code: 'confirm_required', next: 'quox fleet bastion clear --yes' });
        }
        const ask = ctx.ask || (async (message) => {
          const { default: inquirer } = await import('inquirer');
          const a = await inquirer.prompt([{ type: 'confirm', name: 'ok', message, default: false }]);
          return a.ok;
        });
        const ok = await ask('Clear this org\'s Bastion binding? The vault credential itself is kept.');
        if (!ok) { console.log('Not cleared. The binding is unchanged.'); return; }
      }
      const ep = resolveEndpoint('v1.fleet.bastion.binding.clear');
      const data = await client.delete(ep.path, { service: ep.service });
      if (!data || data.success === false) {
        throw new QuoxUserError(`The Bastion binding was not cleared: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'bastion_clear_failed', next: 'quox fleet bastion show' });
      }
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      if (data.cleared) printSuccess('Cleared this org\'s Bastion binding. The vault credential is kept.');
      else printInfo('No Bastion was bound to this org, so there was nothing to clear.');
    });

  // HYPERION-NEXT P10: bare-metal hardware health (fans, power supplies, temperatures, memory, CPU, RAID, disks).
  const hw = fleet
    .command('hw')
    .description('Hardware health of the bare-metal hosts (fans, PSUs, memory, CPU, RAID, disks); give a host for its findings')
    .argument('[host]', 'one host: list its findings with what they mean and what to do')
    .action(async (host) => {
      auth.requireAuth();
      const json = program.opts().output === 'json';
      if (host) {
        const ep = resolveEndpoint('v1.fleet.hw.get', { host });
        const data = await client.get(ep.path, { service: ep.service });
        if (json) { formatDetail(data, { format: 'json' }); return; }
        printHwHost(data.report || {}, data.baseline);
        return;
      }
      const ep = resolveEndpoint('v1.fleet.hw.list');
      const data = await client.get(ep.path, { service: ep.service });
      if (json) { formatDetail(data, { format: 'json' }); return; }
      formatOutput({
        columns: ['host', 'overall', 'fans', 'psu', 'memory', 'cpu', 'raid', 'disks', 'temps', 'findings', 'checked'],
        headers: ['Host', 'Overall', 'Fans', 'PSU', 'Memory', 'CPU', 'RAID', 'Disks', 'Temps', 'Findings', 'Checked'],
        rows: (data.hosts || []).map(formatHwRow),
      }, { format: program.opts().output, emptyMessage: data.no_fleet_for_org ? (data.message || 'This organisation has no fleet hosts on this Quox instance.') : 'No hardware reports yet. Run: quox fleet hw refresh' });
      const o = data.overall || {};
      if ((data.hosts || []).length) printInfo(`${o.fault || 0} fault, ${o.warn || 0} warn, ${o.ok || 0} ok, ${o.unknown || 0} unknown. Details: quox fleet hw <host>`);
      if (data.poller) printInfo(`Poller: ${data.poller.armed ? `on, every ${Math.round((data.poller.interval_ms || 0) / 60000)} min` : 'off (FLEET_HW_POLL=1 turns it on)'}${data.poller.state && data.poller.state.last_outcome ? `, last tick ${data.poller.state.last_outcome}` : ''}`);
      if (data.alerts) printInfo(`Alerts: ${data.alerts.enabled ? 'on, one inbox notification per new fault' : `off (${data.alerts.env_flag || 'FLEET_HW_ALERTS'}=1 turns them on)`}`);
    });

  hw
    .command('events')
    .description('Hardware event log (IPMI SEL) entries across the bare-metal hosts')
    .option('--since <window>', 'only events since this window (30m, 12h, 1d, 2w) or ISO time', '1d')
    .option('--host <host>', 'one host only')
    .option('--severity <level>', 'fault, warn or info')
    .option('--limit <n>', 'most events to return (max 1000)', '200')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.hw.events');
      const query = { since: options.since, limit: options.limit };
      if (options.host) query.host = options.host;
      if (options.severity) query.severity = options.severity;
      const data = await client.get(ep.path, { service: ep.service, query });
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      formatOutput({
        columns: ['when', 'host', 'severity', 'sensor', 'event'],
        headers: ['When', 'Host', 'Severity', 'Sensor', 'Event'],
        rows: (data.events || []).map((e) => ({
          when: e.ts ? e.ts.replace('T', ' ').slice(0, 19) : (e.raw_time || '-'),
          host: e.host,
          severity: e.severity,
          sensor: e.sensor || '-',
          event: [e.event, e.direction, e.detail].filter(Boolean).join(' | '),
        })),
      }, { format: program.opts().output, emptyMessage: data.no_fleet_for_org ? (data.message || 'This organisation has no fleet hosts on this Quox instance.') : `No hardware events since ${options.since}.` });
    });

  // HYPERION-NEXT P11: the weekly hardware report (what needs attention, what got worse, parts to buy).
  const report = hw
    .command('report')
    .description('Weekly hardware report for the bare-metal hosts: what needs attention, what is new, resolved or got worse, and the parts to buy')
    .option('--days <n>', 'window in days, 1 to 90 (default 7)')
    .option('--since <date>', 'start of the window (a date or ISO time) instead of --days')
    .option('--json', 'print the raw report as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const query = {};
      if (options.days !== undefined && options.since !== undefined) throw new QuoxUserError('Give --days or --since, not both.', { code: 'bad_args', next: 'quox fleet hw report --days 7' });
      if (options.days !== undefined) {
        const d = String(options.days);
        if (!/^\d{1,3}$/.test(d) || Number(d) < 1 || Number(d) > 90) throw new QuoxUserError(`--days must be a whole number from 1 to 90, not "${d}".`, { code: 'bad_args', next: 'quox fleet hw report --days 7' });
        query.days = String(Number(d));
      }
      if (options.since !== undefined) {
        const t = Date.parse(String(options.since));
        if (!Number.isFinite(t)) throw new QuoxUserError(`--since must be a date like 2026-11-01, not "${options.since}".`, { code: 'bad_args', next: 'quox fleet hw report --since 2026-11-01' });
        query.since = new Date(t).toISOString();
      }
      const ep = resolveEndpoint('v1.fleet.hw.report');
      const data = await client.get(ep.path, { service: ep.service, query });
      if (!data || data.success === false) {
        throw new QuoxUserError(`The hardware report could not be built: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'report_failed', next: 'quox fleet hw' });
      }
      if (options.json || program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printHwWeekly(data);
    });

  // HYPERION-NEXT P11 (scheduled delivery): the weekly report delivered to the operator org inbox on a schedule kept
  // server-side per org (default off, Monday 08:00 UTC). The collector delivers only when FLEET_HW_WEEKLY=1 too.
  report
    .command('schedule')
    .description('Show when the weekly hardware report is delivered to the inbox (on/off, day, hour UTC), when it last went and any delivery error')
    .option('--json', 'print the raw setting as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.hw.report.schedule.get');
      const data = await client.get(ep.path, { service: ep.service });
      if (!data || data.success === false) {
        throw new QuoxUserError(`The weekly report schedule could not be read: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'schedule_failed', next: 'quox fleet hw' });
      }
      // `report` has its own --json, so commander may hand the flag to the parent: read both.
      if (options.json || report.opts().json || program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printHwSchedule(data);
    });

  report
    .command('set-schedule')
    .description('Turn the weekly hardware report delivery on or off and set its day and hour (UTC); human org admin')
    .option('--on', 'deliver the report every week')
    .option('--off', 'stop delivering it')
    .option('--day <day>', 'mon, tue, wed, thu, fri, sat or sun (default mon)')
    .option('--hour <hour>', 'hour of day in UTC, 0 to 23 (default 8)')
    .action(async (options) => {
      auth.requireAuth();
      if (options.on && options.off) throw new QuoxUserError('Give --on or --off, not both.', { code: 'bad_args', next: 'quox fleet hw report set-schedule --on' });
      const body = {};
      if (options.on) body.enabled = true;
      if (options.off) body.enabled = false;
      if (options.day !== undefined) {
        const d = String(options.day).toLowerCase();
        if (!HW_REPORT_DAYS.includes(d)) throw new QuoxUserError(`--day must be one of ${HW_REPORT_DAYS.join(', ')}, not "${options.day}".`, { code: 'bad_args', next: 'quox fleet hw report set-schedule --day mon' });
        body.day = d;
      }
      if (options.hour !== undefined) {
        const h = String(options.hour);
        if (!/^\d{1,2}$/.test(h) || Number(h) > 23) throw new QuoxUserError(`--hour must be a whole number from 0 to 23 (UTC), not "${h}".`, { code: 'bad_args', next: 'quox fleet hw report set-schedule --hour 8' });
        body.hour = Number(h);
      }
      if (!Object.keys(body).length) throw new QuoxUserError('Nothing to change: give --on, --off, --day or --hour.', { code: 'bad_args', next: 'quox fleet hw report set-schedule --on' });
      const ep = resolveEndpoint('v1.fleet.hw.report.schedule.set');
      const data = await client.put(ep.path, { service: ep.service, body });
      if (!data || data.success === false) {
        throw new QuoxUserError(`The weekly report schedule was not changed: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'schedule_failed', next: 'quox fleet hw report schedule' });
      }
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printSuccess('Updated the weekly hardware report schedule');
      printHwSchedule(data);
    });

  report
    .command('send')
    .description('Deliver the weekly hardware report to the inbox now (does not count as the scheduled week); prints the inbox item id')
    .action(async () => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.hw.report.send');
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      if (!data || data.success === false) {
        throw new QuoxUserError(`The weekly hardware report was not delivered: ${(data && (data.error || data.error_code)) || 'no answer from the collector'}`, { code: (data && data.error_code) || 'send_failed', next: 'quox fleet hw report' });
      }
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printSuccess(`Delivered the weekly hardware report to the inbox (item ${data.item_id || '-'})${data.deduplicated ? ', the same report was already there' : ''}`);
      if (data.verdict) printInfo(data.verdict);
      printHwTelegram(data.telegram);
    });

  hw
    .command('refresh')
    .description('Check the bare-metal hardware now (read-only IPMI, RAID and SMART reads) and store a fresh report')
    .argument('[host]', 'one host only (default: every bare-metal host)')
    .action(async (host) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.hw.refresh');
      const data = await client.post(ep.path, { service: ep.service, body: host ? { hosts: [host] } : {}, timeout: 600000 });
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      formatOutput({
        columns: ['host', 'overall', 'faults', 'warns', 'top'],
        headers: ['Host', 'Overall', 'Faults', 'Warnings', 'Top finding'],
        rows: (data.hosts || []).map((h) => ({ host: h.host, overall: h.overall, faults: h.faults ?? 0, warns: h.warns ?? 0, top: (h.findings && h.findings[0] && h.findings[0].title) || '-' })),
      }, { format: program.opts().output, emptyMessage: 'No bare-metal host answered.' });
      for (const u of data.unreachable || []) printWarning(`${u.host}: no hardware answer (${u.error})`);
      printInfo(`${(data.hosts || []).length} host(s) checked, ${data.reads || 0} read(s), ${data.failures || 0} failure(s). Collection ${data.collection_id || '-'}`);
    });

  // HYPERION-NEXT P10: the hardware parts ("shopping") list, kept server-side per org. Faults on replaceable parts
  // (fans, PSUs, RAID, disks, memory) add themselves; people add the rest and move items needed -> ordered -> fitted.
  const parts = hw
    .command('parts')
    .description('Hardware parts to buy for the bare-metal hosts (open items; failed fans, PSUs, RAID batteries, disks and memory add themselves)')
    .option('--all', 'include fitted and dropped items')
    .option('--json', 'print the raw list as JSON')
    .action(async (options) => {
      auth.requireAuth();
      const ep = resolveEndpoint('v1.fleet.hw.parts.list');
      const data = await client.get(ep.path, { service: ep.service, query: options.all ? { all: '1' } : {} });
      if (options.json || program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      const list = data.parts || [];
      formatOutput({
        columns: ['id', 'host', 'part', 'part_number', 'priority', 'status', 'why', 'added'],
        headers: ['ID', 'Host', 'Part', 'Part No.', 'Priority', 'Status', 'Why', 'Added'],
        rows: list.map((p) => ({
          id: p.part_id, host: p.host, part: p.part, part_number: p.part_number || '-', priority: p.priority,
          status: p.finding_cleared && ['needed', 'ordered'].includes(p.status) ? `${p.status} (fault cleared)` : p.status,
          why: p.reason || '-', added: p.created_at ? p.created_at.slice(0, 10) : '-',
        })),
      }, { format: program.opts().output, emptyMessage: options.all ? 'The hardware parts list is empty.' : 'No hardware parts needed. Add one: quox fleet hw parts add --host <host> --part <text>' });
      if (list.length) {
        const by = (st) => list.filter((p) => p.status === st).length;
        printInfo(`${list.length} part(s): ${by('needed')} needed, ${by('ordered')} ordered${options.all ? `, ${by('fitted')} fitted, ${by('dropped')} dropped` : ''}`);
      }
      for (const p of list.filter((x) => x.finding_cleared && ['needed', 'ordered'].includes(x.status))) {
        printInfo(`${p.host}: the fault behind ${p.part_id} no longer shows. If the part is in: quox fleet hw parts set ${p.part_id} --status fitted`);
      }
    });

  const printPart = (p) => {
    if (!p) return;
    console.log(`${p.part_id}  ${p.host}  ${p.part}${p.part_number ? ` (${p.part_number})` : ''}  priority ${p.priority}, ${p.status}`);
  };

  parts
    .command('add')
    .description('Add a part to buy for a bare-metal host')
    .requiredOption('--host <host>', 'the host it is for')
    .requiredOption('--part <text>', 'what to buy (up to 200 characters)')
    .option('--part-number <pn>', 'the manufacturer part number')
    .option('--why <text>', 'why it is needed')
    .option('--priority <level>', 'now, soon or later (default soon)')
    .action(async (options) => {
      auth.requireAuth();
      if (!HW_HOST_RE.test(String(options.host))) throw new Error(`not a safe short hostname: ${JSON.stringify(String(options.host).slice(0, 40))}`);
      if (options.priority !== undefined && !HW_PART_PRIORITIES.includes(options.priority)) throw new Error('--priority must be now, soon or later');
      const body = { host: options.host, part: options.part };
      if (options.partNumber !== undefined) body.part_number = options.partNumber;
      if (options.why !== undefined) body.reason = options.why;
      if (options.priority !== undefined) body.priority = options.priority;
      const ep = resolveEndpoint('v1.fleet.hw.parts.add');
      const data = await client.post(ep.path, { service: ep.service, body });
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printSuccess('Added to the hardware parts list');
      printPart(data.part);
    });

  parts
    .command('set')
    .description('Change a part on the list: mark it ordered, fitted or dropped, reprioritise it or record its part number')
    .argument('<id>', 'the part id (HWP_...)')
    .option('--status <status>', 'needed, ordered, fitted or dropped')
    .option('--priority <level>', 'now, soon or later')
    .option('--part-number <pn>', 'the manufacturer part number')
    .option('--note <text>', 'a short note (order number, supplier)')
    .action(async (id, options) => {
      auth.requireAuth();
      if (!/^HWP_[0-9A-F]{16}$/.test(String(id))) throw new Error(`not a part id (HWP_ followed by 16 hex characters): ${JSON.stringify(String(id).slice(0, 40))}`);
      if (options.status !== undefined && !HW_PART_STATUSES.includes(options.status)) throw new Error('--status must be needed, ordered, fitted or dropped');
      if (options.priority !== undefined && !HW_PART_PRIORITIES.includes(options.priority)) throw new Error('--priority must be now, soon or later');
      const body = {};
      if (options.status !== undefined) body.status = options.status;
      if (options.priority !== undefined) body.priority = options.priority;
      if (options.partNumber !== undefined) body.part_number = options.partNumber;
      if (options.note !== undefined) body.note = options.note;
      if (!Object.keys(body).length) throw new Error('nothing to change: give --status, --priority, --part-number or --note');
      const ep = resolveEndpoint('v1.fleet.hw.parts.set', { id });
      const data = await client.patch(ep.path, { service: ep.service, body });
      if (program.opts().output === 'json') { formatDetail(data, { format: 'json' }); return; }
      printSuccess('Updated the hardware parts list');
      printPart(data.part);
    });

  // HYPERION-NEXT P10 slice 2: blink the chassis identify light so a person can find the server in the rack.
  // An ACTION on the BMC, never card-free: it goes through ssh_exec, where `ipmitool chassis identify <n>` is not an
  // allowlisted read, so the call is held for a human approval card like any other fleet write.
  hw
    .command('identify')
    .description('Blink a host\'s chassis identify light so it can be found in the rack (held for approval)')
    .argument('<host>', 'the bare-metal host')
    .option('--seconds <n>', 'how long the light blinks, 30 to 600 seconds', '120')
    .option('--reason <text>', 'why; shown on the approval card')
    .option('--org <id>', 'org ID (overrides active org; required for QUOX_SERVICE_KEY automation callers unless QUOX_ORG_ID is set)')
    .action(async (host, options) => {
      auth.requireAuth();
      if (!HW_HOST_RE.test(String(host))) throw new Error(`not a safe short hostname: ${JSON.stringify(String(host).slice(0, 40))}`);
      const raw = String(options.seconds);
      const seconds = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
      if (!(seconds >= 30 && seconds <= 600)) throw new Error(`--seconds must be a whole number from 30 to 600 (got ${JSON.stringify(raw.slice(0, 20))})`);
      const body = {
        tool_name: 'ssh_exec',
        input: { host, command: `ipmitool chassis identify ${seconds}` },
        reason: options.reason ? String(options.reason) : `Blink the identify light on ${host} for ${seconds} seconds so someone can find it in the rack`,
      };
      const orgId = auth.getOrgId(options.org || process.env.QUOX_ORG_ID);
      if (!orgId && process.env.QUOX_SERVICE_KEY) {
        throw new Error('QUOX_SERVICE_KEY is set but no org could be resolved. Set QUOX_ORG_ID=<org> for automation callers, or pass --org <id>.');
      }
      if (orgId) body.org_id = orgId;
      const ep = resolveEndpoint('v1.tools.execute');
      const data = await client.post(ep.path, { service: ep.service, body, timeout: 120000 });
      if (program.opts().output === 'json') { console.log(JSON.stringify(data, null, 2)); }
      const heldId = data && data.pending && (data.approvalId || (data._approval && data._approval.id));
      const failed = (data && data.success === false) || (data && data.result && data.result.success === false);
      if (program.opts().output !== 'json') {
        if (data && data.pending) printInfo(`Held for approval (${heldId || 'pending'}). Once approved, the identify light on ${host} blinks for ${seconds} seconds.`);
        else if (failed) printWarning(`The identify light on ${host} could not be turned on: ${(data && (data.error || (data.result && data.result.error))) || 'the command failed'}`);
        else console.log(`The identify light on ${host} is blinking for ${seconds} seconds.`);
      }
      if (heldId) console.error(`after approval run: quox approvals result ${heldId}`);
      if (failed && !(data && data.pending)) process.exitCode = 1;
    });

  fleet
    .command('tools')
    .description('List available fleet tools (the total and per-category counts come first)')
    .option('--summary', 'print only the total and the count per category')
    .option('--limit <n>', 'show only the first n tools (the total and per-category counts are kept)')
    .action(async (options) => {
      auth.requireAuth();
      // SDK-TEAM 2026-11-15 (fleet-tools-count ev_mwid2jur_8f6d0d): chat narrowed the cut list with --limit, as on the
      // siblings, and was refused. A limited read keeps the total so a count is never taken off a cut list.
      let limit = null;
      if (options.limit !== undefined) {
        const l = String(options.limit).trim();
        if (!/^\d{1,5}$/.test(l) || Number(l) < 1) throw new QuoxUserError(`--limit must be a whole number of 1 or more, not "${options.limit}".`, { code: 'bad_args', next: 'quox fleet tools --limit 20' });
        limit = Number(l);
      }
      const data = await client.get(resolveEndpoint('v1.tools.list').path, { service: resolveEndpoint('v1.tools.list').service });
      // chatgen9 fleet-tools-count: the full list (~279 rows) is cut in chat, so the total must lead the output.
      const summary = fleetToolsSummary(data);
      const all = Array.isArray(data) ? data : (data && Array.isArray(data.tools) ? data.tools : []);
      if (program.opts().output === 'json') {
        if (options.summary) { console.log(JSON.stringify({ total: summary.total, by_category: Object.fromEntries(summary.byCategory) }, null, 2)); return; }
        if (limit !== null) {
          const shown = all.slice(0, limit);
          console.log(JSON.stringify({ total: summary.total, showing: shown.length, by_category: Object.fromEntries(summary.byCategory), tools: shown }, null, 2));
          return;
        }
      } else {
        console.log(summary.line);
        if (options.summary) return;
      }
      formatOutput({
        columns: ['name', 'description', 'category'],
        headers: ['Name', 'Description', 'Category'],
        rows: limit !== null ? all.slice(0, limit) : (data.tools || data),
      }, { format: program.opts().output });
    });

  fleet
    .command('exec')
    .description('Execute a fleet tool')
    .requiredOption('--tool <name>', 'tool name')
    .option('--input <json>', 'input parameters as JSON')
    .option('--host <hostId>', 'target host')
    .option('--org <id>', 'org ID (overrides active org; required for QUOX_SERVICE_KEY automation callers unless QUOX_ORG_ID is set)')
    .option('--reason <text>', 'why you are running this; shown on the approval card if the call is held for a human')
    .option('--session-label <name>', 'name this session on approval cards (default: $QUOX_SESSION)')
    .action(async (options) => {
      auth.requireAuth();
      // Route reads req.body.tool_name (collector server.js /api/v1/tools/execute)
      // — `tool` was silently 400ing every fleet exec. Same body-key bug
      // family as the fixed run.js/chat.js keys.
      const body = { tool_name: options.tool };
      if (options.input) body.input = parseJSON(options.input, '--input');
      if (options.host) body.host_id = options.host;
      // quox#789: tools whose input schema reads input.host (ssh_exec) never
      // see body.host_id, so the approval was stored with targets [null] and
      // failed after the human approved it. Merge --host into input.host.
      if (options.host && TOOLS_READING_INPUT_HOST.has(options.tool)) {
        const inp = body.input && typeof body.input === 'object' && !Array.isArray(body.input) ? body.input : {};
        if (inp.host && String(inp.host) !== String(options.host)) {
          throw new Error(`--host ${options.host} conflicts with input.host ${inp.host}. Give one or make them match.`);
        }
        body.input = { ...inp, host: inp.host || options.host };
      }
      // HITL-CONTEXT: the reason + session label ride to the approval card.
      if (options.reason) body.reason = String(options.reason);
      { const w = missingReasonWarning(options.tool, options.reason); if (w) console.error(w); }
      if (options.sessionLabel) body.session_label = String(options.sessionLabel);

      // Collector's /api/v1/tools/execute requires org_id in the body for
      // service-key authenticated callers (isServiceKeyAuth = !req.user,
      // services/collector/server.js) — it has no session to derive org from,
      // so it 400s with "org_id is required for service-key authenticated
      // MCP calls" if the body omits it. A human-logged-in caller has
      // req.user and the server derives org from the session instead, which
      // is why this never surfaced for interactive use.
      //
      // Precedence for the org this CLI sends: explicit --org flag > the
      // QUOX_ORG_ID env var (the automation-mode org, named to match
      // QUOX_SERVICE_KEY) > the logged-in profile's stored org.
      const orgId = auth.getOrgId(options.org || process.env.QUOX_ORG_ID);
      if (!orgId && process.env.QUOX_SERVICE_KEY) {
        throw new Error(
          'QUOX_SERVICE_KEY is set but no org could be resolved. '
          + 'Set QUOX_ORG_ID=<org> for automation callers, or pass --org <id>.'
        );
      }
      if (orgId) body.org_id = orgId;

      const data = await client.post(resolveEndpoint('v1.tools.execute').path, { service: resolveEndpoint('v1.tools.execute').service, body, timeout: 120000 });
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
      } else {
        if (data.result) console.log(data.result);
        else console.log(JSON.stringify(data, null, 2));
      }
      // quox#791: a held call prints how to read the output once approved.
      const heldId = data && data.pending && (data.approvalId || (data._approval && data._approval.id));
      if (heldId) console.error(`after approval run: quox approvals result ${heldId}`);
      // quox#999: a failed tool call must exit non-zero, or a script/CI step reads success on
      // failure. A HELD (pending) call is not a failure — it awaits a human — so it stays 0.
      const failed = (data && data.success === false) || (data && data.result && data.result.success === false);
      if (failed && !(data && data.pending)) process.exitCode = 1;
    });

  // BASTION-JANUS P3: the governed fleet recipe library (lib/commands/fleetRecipe.js).
  registerFleetRecipeCommands(fleet, { client, auth, program });

  fleet
    .command('host-update <hostId>')
    .description('Update a host in the Bastion registry (link/clear its bootstrap credential)')
    .option('--bootstrap-credential-id <credId>', 'link a QuoxVault bootstrap (purpose:bootstrap) credential to this host')
    .option('--clear-bootstrap-credential', 'clear the host\'s bootstrap credential link')
    .action(async (hostId, options) => {
      auth.requireAuth();

      if (options.bootstrapCredentialId && options.clearBootstrapCredential) {
        throw new Error('Pass either --bootstrap-credential-id or --clear-bootstrap-credential, not both.');
      }
      if (!options.bootstrapCredentialId && !options.clearBootstrapCredential) {
        throw new Error('Nothing to update. Pass --bootstrap-credential-id <id> or --clear-bootstrap-credential.');
      }

      // The Bastion update handler merges: only the ssh fields present in the
      // body are changed, so a partial {ssh:{bootstrap_credential_id}} leaves
      // user/port/key_id intact. An empty string clears the link.
      const bootstrapId = options.clearBootstrapCredential ? '' : options.bootstrapCredentialId;
      const ep = resolveEndpoint('v1.fleet.host.update', { id: hostId });
      const data = await client.put(ep.path, {
        service: ep.service,
        body: { ssh: { bootstrap_credential_id: bootstrapId } },
      });

      const linked = data?.ssh?.bootstrap_credential_id;
      if (program.opts().output === 'json') {
        console.log(JSON.stringify(data, null, 2));
      } else {
        printEvent(events.updated(
          'bastion',
          'host',
          hostId,
          options.clearBootstrapCredential ? 'bootstrap credential cleared' : `bootstrap credential linked: ${linked || bootstrapId}`
        ));
      }
    });

  // ── fleet #425 part B ────────────────────────────────────────────────────

  /**
   * One governed exec against a host. Same body construction, org precedence
   * and error text as `fleet exec --tool ssh_exec` above — deliberately, so a
   * gated step behaves identically whichever verb the operator reached for.
   */
  async function governedExec(hostId, command, { orgOverride, timeout = 120000 } = {}) {
    const body = { tool_name: 'ssh_exec', input: { host: hostId, command } };
    const orgId = auth.getOrgId(orgOverride || process.env.QUOX_ORG_ID);
    if (!orgId && process.env.QUOX_SERVICE_KEY) {
      throw new Error(
        'QUOX_SERVICE_KEY is set but no org could be resolved. '
        + 'Set QUOX_ORG_ID=<org> for automation callers, or pass --exec-org <id>.'
      );
    }
    if (orgId) body.org_id = orgId;
    const ep = resolveEndpoint('v1.tools.execute');
    return client.post(ep.path, { service: ep.service, body, timeout });
  }

  /**
   * Launch a long step detached and poll its sentinel. Returns
   * { state: 'done'|'failed'|'timeout', exitCode, text }.
   */
  async function runDetachedStep(hostId, { unit, command, orgOverride, attempts = 30, intervalMs = 10000, onHeld = null }) {
    const { sentinel, log } = detachedPaths(unit);
    // quox#2271: a caller may settle a held step itself (wait on the approval and return the step's output).
    const settle = async (step, described) => {
      if (!described.pending) return described;
      if (onHeld) return onHeld(step, described);
      throw approvalError(step, described);
    };

    const launch = await settle(`Launching ${unit}`, describeGovernedResult(
      await governedExec(hostId, buildDetachedRun({ unit, command, sentinel, log }), { orgOverride })
    ));
    if (!launch.ok) {
      return { state: 'failed', exitCode: null, text: launch.error || launch.text, log };
    }

    for (let i = 0; i < attempts; i++) {
      await sleep(intervalMs);
      const poll = await settle(`Polling ${unit}`, describeGovernedResult(
        await governedExec(hostId, buildSentinelPollCommand(sentinel), { orgOverride, timeout: 60000 })
      ));
      const parsed = parseSentinel(poll.text);
      if (!parsed.done) continue;
      if (parsed.exitCode === 0) return { state: 'done', exitCode: 0, text: '', log };
      const tail = describeGovernedResult(
        await governedExec(hostId, `tail -40 ${log}`, { orgOverride, timeout: 60000 })
      );
      return { state: 'failed', exitCode: parsed.exitCode, text: tail.text, log };
    }
    return { state: 'timeout', exitCode: null, text: '', log };
  }

  /** quox#2271: read an approval's status and stored output (GET /api/v1/approvals/:id/result, org scoped). */
  async function readApprovalResult(approvalId, orgOverride) {
    const ep = resolveEndpoint('v1.approvals.result', { id: approvalId });
    const orgId = auth.getOrgId(orgOverride || process.env.QUOX_ORG_ID);
    return client.get(ep.path, { service: ep.service, ...(orgId ? { query: { org_id: orgId } } : {}) });
  }

  /**
   * quox#2271: wait up to waitSeconds for a held step's approval. Returns the step's output (as
   * describeGovernedResult) once it is approved and has run, null when the wait runs out; throws when the
   * approval is denied, withdrawn, expired or failed. It only reads: it never files or re-runs anything.
   */
  async function waitForApproval(approvalId, { orgOverride, waitSeconds, intervalMs = 5000 }) {
    const attempts = Math.max(0, Math.ceil(((Number(waitSeconds) || 0) * 1000) / intervalMs));
    for (let i = 0; i <= attempts; i++) {
      const outcome = approvalOutcome(await readApprovalResult(approvalId, orgOverride));
      if (outcome.state === 'done') return outcome.described;
      if (outcome.state === 'refused') throw new Error(`Approval ${approvalId} ${outcome.reason}; nothing further was run.`);
      if (i < attempts) await sleep(intervalMs);
    }
    return null;
  }

  fleet
    .command('codex-provision <hostId>')
    .description('Provision Codex on a fleet host (npm install, AppArmor userns profile, model config) up to the manual device-auth login')
    .option('--model <model>', `model written to ~/.codex/config.toml (default: ${DEFAULT_CODEX_MODEL})`)
    .option('--exec-org <id>', 'org ID for the governed exec calls (overrides active org; required for QUOX_SERVICE_KEY automation callers unless QUOX_ORG_ID is set)')
    .action(async (hostId, options) => {
      auth.requireAuth();

      const errors = validateCodexProvisionArgs(hostId, options);
      if (errors.length) throw new Error(errors.join('\n'));

      const model = (options.model || DEFAULT_CODEX_MODEL).trim();
      const orgOverride = options.execOrg;
      const isJson = program.opts().output === 'json';
      const steps = [];
      const say = (fn, msg) => { if (!isJson) fn(msg); };

      // 1. npm install -g @openai/codex — detached, it can outlive the 60s cap.
      say(printInfo, `[1/4] Installing @openai/codex on ${hostId} (detached, polled)...`);
      const npm = await runDetachedStep(hostId, {
        unit: 'codex-provision-npm',
        command: 'npm install -g @openai/codex',
        orgOverride,
      });
      steps.push({ step: 'npm_install', ...npm });
      if (npm.state === 'timeout') {
        throw new Error(
          `npm install did not finish within the poll window on ${hostId}. `
          + `It may still be running: check \`systemctl status codex-provision-npm\` and ${npm.log} on the host, then re-run.`
        );
      }
      if (npm.state === 'failed') {
        throw new Error(`npm install -g @openai/codex failed on ${hostId} (exit ${npm.exitCode}):\n${npm.text}`);
      }
      say(printSuccess, '  codex installed.');

      // 2. Detect the vendored bwrap-capable binary (fast, single exec).
      say(printInfo, '[2/4] Detecting the vendor codex path...');
      const find = describeGovernedResult(
        await governedExec(hostId, CODEX_VENDOR_FIND_COMMAND, { orgOverride })
      );
      if (find.pending) throw approvalError('Vendor path detection', find);
      const vendorPath = String(find.text || '').split('\n').map((l) => l.trim()).filter(Boolean)[0];
      if (!vendorPath) {
        throw new Error(
          `No vendored codex binary found on ${hostId}. Ran: ${CODEX_VENDOR_FIND_COMMAND}\n`
          + `${find.error || find.text || '(no output)'}\n`
          + 'Check codex is on PATH for the exec user and that this npm release still ships a vendor/ tree.'
        );
      }
      steps.push({ step: 'vendor_path', vendor_path: vendorPath });
      say(printSuccess, `  ${vendorPath}`);

      // 3. AppArmor userns profile (sudo — the governed path gates it).
      say(printInfo, '[3/4] Writing /etc/apparmor.d/codex-userns and reloading...');
      const profile = buildAppArmorProfile(vendorPath);
      const aa = describeGovernedResult(
        await governedExec(hostId, buildAppArmorInstallCommand(profile), { orgOverride })
      );
      if (aa.pending) throw approvalError('The AppArmor profile write', aa);
      if (!aa.ok) {
        throw new Error(`Failed to install the AppArmor profile on ${hostId}: ${aa.error || aa.text}`);
      }
      steps.push({ step: 'apparmor', profile_path: '/etc/apparmor.d/codex-userns' });
      say(printSuccess, '  profile loaded.');

      // 4. ~/.codex/config.toml — read, upsert the model line locally, write
      //    back only if it changed. Other keys are preserved verbatim.
      say(printInfo, `[4/4] Setting model = "${model}" in ~/.codex/config.toml...`);
      const read = describeGovernedResult(
        await governedExec(hostId, 'cat ~/.codex/config.toml 2>/dev/null || true', { orgOverride })
      );
      if (read.pending) throw approvalError('Reading ~/.codex/config.toml', read);
      const current = read.ok ? (read.text || '') : '';
      const next = upsertModelLine(current, model);
      const currentNormalised = (current === '' || current.endsWith('\n')) ? current : `${current}\n`;
      let configChanged = false;
      if (next !== currentNormalised) {
        const write = describeGovernedResult(
          await governedExec(hostId, buildConfigWriteCommand(next), { orgOverride })
        );
        if (write.pending) throw approvalError('Writing ~/.codex/config.toml', write);
        if (!write.ok) throw new Error(`Failed to write ~/.codex/config.toml on ${hostId}: ${write.error || write.text}`);
        configChanged = true;
      }
      steps.push({ step: 'config_toml', model, changed: configChanged });
      say(printSuccess, configChanged ? `  model set to ${model}.` : `  already model = "${model}", left alone.`);

      if (isJson) {
        console.log(JSON.stringify({
          host_id: hostId,
          model,
          vendor_path: vendorPath,
          steps,
          manual_step: { command: CODEX_LOGIN_COMMAND, host: hostId, reason: 'device-auth is interactive and must not be scripted' },
        }, null, 2));
        return;
      }

      console.log();
      console.log(chalk.bold('One manual step remains — it cannot be scripted.'));
      console.log();
      console.log(`  On ${chalk.cyan(hostId)}, run:  ${chalk.bold(CODEX_LOGIN_COMMAND)}`);
      console.log();
      console.log(chalk.dim('  It prints a URL and a one-time code. Open the URL, enter the code,'));
      console.log(chalk.dim('  and finish the sign-in in a browser. The code expires after 15 minutes,'));
      console.log(chalk.dim('  so start it when you are ready to complete it.'));
      console.log(chalk.dim('  Quox never brokers that login: the device-auth code is a human credential.'));
      console.log();
    });

  fleet
    .command('rehome-agent <hostId>')
    .description('Re-enrol a host\'s QuoxAgent against a different collector by clean reinstall from that collector')
    .requiredOption('--collector <url>', 'the NEW collector base URL, e.g. http://192.0.2.126:9848')
    // NOT requiredOption: --org shadows the root program's global --org
    // <slug> (bin/quox.js). Commander's mandatory-option check runs BEFORE
    // the mergeShadowedGlobals preAction hook, so a requiredOption here
    // always fired "required option '--org' not specified" even when the
    // user supplied it (quox#457). validateRehomeArgs below already reports
    // a missing --org with the same usage string.
    .option('--org <orgId>', 'org the agent should enrol into on the new collector')
    .option('--exec-org <id>', 'org ID for the governed exec calls against the CURRENT collector (defaults to the active org)')
    .option('--wait <seconds>', 'how long to wait for the host to appear on the new collector', '120')
    .action(async (hostId, options) => {
      auth.requireAuth();

      const errors = validateRehomeArgs(hostId, options);
      if (errors.length) throw new Error(errors.join('\n'));

      const collector = String(options.collector).trim().replace(/\/+$/, '');
      const orgId = String(options.org).trim();
      const orgOverride = options.execOrg;
      const isJson = program.opts().output === 'json';
      const say = (fn, msg) => { if (!isJson) fn(msg); };

      // 1. Preflight the NEW collector actually serves the installer. Same
      //    actionable-error shape as the collector's own GET /install 503.
      const installUrl = `${collector}/install`;
      say(printInfo, `[1/3] Preflight: GET ${installUrl}`);
      let resp;
      try {
        resp = await fetch(installUrl, { signal: AbortSignal.timeout(10000) });
      } catch (err) {
        throw new Error(
          `Preflight failed: could not reach ${installUrl} (${err.message}). `
          + 'Check the new collector is running and reachable from this machine, then retry.'
        );
      }
      if (!resp.ok) {
        const body = (await resp.text().catch(() => '')).slice(0, 300);
        throw new Error(
          `Preflight failed: GET ${installUrl} returned HTTP ${resp.status}.\n${body}\n`
          + 'The new collector must serve quoxagent/deploy/install.sh: set QuoxAgent_ROOT on that '
          + 'collector and make sure the quoxagent checkout is mounted into its container.'
        );
      }
      const script = await resp.text();
      if (!script.startsWith(INSTALL_SCRIPT_MAGIC)) {
        throw new Error(
          `Preflight failed: GET ${installUrl} returned 200 but the body does not start with `
          + `"${INSTALL_SCRIPT_MAGIC}" (got "${script.slice(0, 60).replace(/\n/g, '\\n')}").\n`
          + 'Something other than the QuoxAgent installer is answering there (a proxy error page '
          + 'or a login redirect). Point --collector at the collector itself, not a gateway.'
        );
      }
      say(printSuccess, `  ${script.length} bytes of installer, starts with ${INSTALL_SCRIPT_MAGIC}.`);

      // 2. Clean reinstall from the new collector — detached: it downloads a
      //    ~25MB binary plus setup, well over the exec cap.
      say(printInfo, `[2/3] Reinstalling QuoxAgent on ${hostId} from ${collector} (detached, polled)...`);
      const install = await runDetachedStep(hostId, {
        unit: 'quoxagent-rehome',
        command: buildRehomeInstallCommand({ collector, hostId, orgId }),
        orgOverride,
      });
      if (install.state === 'timeout') {
        throw new Error(
          `The install did not finish within the poll window on ${hostId}. `
          + `It may still be running: check \`systemctl status quoxagent-rehome\` and ${install.log} on the host, then re-run.`
        );
      }
      if (install.state === 'failed') {
        throw new Error(`QuoxAgent install failed on ${hostId} (exit ${install.exitCode}):\n${install.text}`);
      }
      say(printSuccess, '  install completed.');

      // 3. Bounded wait for the host to heartbeat into the NEW collector.
      //    Same endpoint `fleet agents` reads, pointed at the new base URL.
      const waitSeconds = Math.max(0, Number.parseInt(options.wait, 10) || 0);
      const agentsPath = resolveEndpoint('v1.agents.list').path;
      say(printInfo, `[3/3] Waiting up to ${waitSeconds}s for ${hostId} on ${collector}${agentsPath}...`);
      const deadline = Date.now() + waitSeconds * 1000;
      let enrolled = false;
      let lastDetail = 'no successful listing yet';
      do {
        try {
          const listResp = await fetch(`${collector}${agentsPath}`, { signal: AbortSignal.timeout(10000) });
          if (!listResp.ok) {
            // An error body is not data: a 401 is "cannot see", not "absent".
            lastDetail = `HTTP ${listResp.status} from ${collector}${agentsPath}`;
          } else {
            const data = await listResp.json();
            const agents = data.agents || data || [];
            enrolled = (Array.isArray(agents) ? agents : []).some((a) => a.host_id === hostId);
            lastDetail = enrolled ? 'heartbeating' : `listing returned ${Array.isArray(agents) ? agents.length : 0} agents, none matching ${hostId}`;
          }
        } catch (err) {
          lastDetail = err.message;
        }
        if (enrolled || Date.now() >= deadline) break;
        await sleep(5000);
      } while (Date.now() < deadline);

      if (isJson) {
        console.log(JSON.stringify({
          host_id: hostId,
          collector,
          org_id: orgId,
          install: { state: install.state, exit_code: install.exitCode },
          enrolled,
          detail: lastDetail,
          reminder: 'dev.register/dev.sessions capability profiles are signed per-collector; dev-enabled hosts must re-register with the new collector.',
        }, null, 2));
        return;
      }

      if (enrolled) printEvent(glyphLine('bastion', 'agent rehomed', { result: `${hostId} -> ${collector}`, status: 'ok' }));
      else printWarning(`${hostId} has NOT been seen on ${collector} yet (${lastDetail}). The install succeeded; verify with \`quox fleet agents\` against the new collector.`);

      console.log();
      console.log(chalk.bold('Reminder: dev capability profiles are per-collector.'));
      console.log(chalk.dim('  dev.register / dev.sessions profiles are SIGNED by the collector that issued them,'));
      console.log(chalk.dim(`  so a dev-enabled host must re-register with ${collector} before dev sessions work again.`));
      console.log();
    });

  fleet
    .command('enrol <host>')
    .alias('enroll')
    .description('Print (default; or with --run, execute over the governed path) the exact command that enrols a host into this Quox instance. Needs the instance to ship the quoxagent installer.')
    .option('--os <os>', `target OS: ${ENROL_OS.join('|')} (default: linux)`)
    .option('--arch <arch>', `target CPU: ${ENROL_ARCH.join('|')} (default: amd64)`)
    // NOTE: no --print flag. Printing is the default, and `--print` anywhere in argv is claimed by the
    // root headless-chat router (lib/quoxon/route.js), which would swallow this whole command.
    .option('--run', 'run it on <host> through the governed exec path, as two governed steps: a one-time key pair on <host>, then the install (needs <host> already reachable by the Bastion). Under an approval policy that is up to 2 approvals, key pair first, then install: with --wait-approval <seconds> this one run waits for each decision and finishes; without it the run stops at the first hold and prints the --resume <approvalId> command that continues from the approved key pair')
    .option('--insecure-tls', 'opt in to skipping TLS verification when fetching the installer (self-signed certs). Off by default; prints a warning')
    .option('--exec-org <id>', 'org ID for the governed exec calls (with --run)')
    .option('--wait <seconds>', 'with --run: how long to wait for the host to show up', '120')
    .option('--wait-approval <seconds>', 'with --run: how long to wait for each held step\'s approval before stopping (default 0: stop at the first hold)', '0')
    .option('--resume <approvalId>', 'with --run: continue from an APPROVED key-pair approval (its stored output is used; no new key pair is asked for)')
    .action(async (hostId, options) => {
      auth.requireAuth();
      const errors = validateEnrolArgs(hostId, options);
      if (options.resume !== undefined && !/^[A-Za-z0-9_-]{1,80}$/.test(String(options.resume).trim())) {
        errors.push('--resume must be an approval id (letters, digits, - and _).');
      }
      if (options.resume !== undefined && !options.run) errors.push('--resume only applies with --run.');
      if (errors.length) throw new Error(errors.join('\n'));

      const host = String(hostId).trim();
      const os = options.os || 'linux';
      const arch = options.arch || 'amd64';
      const isJson = program.opts().output === 'json';
      const say = (fn, msg) => { if (!isJson) fn(msg); };
      const base = String(ctx.config.getBaseUrl()).replace(/\/+$/, '');

      // 1. Is there an installer at all? Never hand out a command that cannot work.
      const probe = await probeEnrolInstaller(base);

      // 2. A binary must be staged for the platform; its hash (read over this verified connection) is pinned
      //    into the command as BINARY_SHA256 (REL-423), so the host checks the binary it downloads.
      const binUrl = `${base}/download/quoxagent-${os}-${arch}.sha256`;
      let bin;
      try { bin = await fetchEnrolResource(binUrl, fetch); }
      catch (err) { throw new Error(`Could not reach ${binUrl} (${err.message}).`); }
      if (!bin.ok) {
        throw new Error(
          `Enrolment is not available for ${os}/${arch}: this install has no quoxagent binary staged for it (HTTP ${bin.status}).`
        );
      }
      const binarySha256 = (/^([0-9a-f]{64})\b/.exec(await bin.text()) || [])[1] || null;
      if (!binarySha256) throw new Error(`Enrolment is not available for ${os}/${arch}: ${binUrl} did not return a SHA-256.`);

      const collector = probe.collectorUrl || base;
      const insecureTls = Boolean(options.insecureTls);
      // REL-423 (supersedes the quox#1223 plain-http collector fetch): an https instance hands out its own TLS edge
      // (/install is proxied to the collector there), with TLS verification ON for its self-signed certificate:
      // the certificate and its key pin are read now over a verified handshake and travel in the command.
      // --insecure-tls (explicit opt-in) and a plain-http instance keep the collector URL, as before.
      let installerBase = probe.collectorUrl || base;
      let tlsPin = null;
      if (/^https:/i.test(base) && !insecureTls) {
        installerBase = edgeInstallerBase(base, probe.collectorUrl);
        if (!installerBase) {
          throw new Error(
            `Enrolment needs this server's LAN address: the profile points at ${base} and the collector advertises no `
            + 'LAN URL. Set COLLECTOR_LAN_URL=http://<this-server-LAN-address>:9848 in the install\'s .env '
            + '(./scripts/setup.sh does this) and restart the collector, or use a profile with the LAN address.'
          );
        }
        try { tlsPin = await readEdgeTlsPin(installerBase); }
        catch (err) {
          throw new Error(
            `Cannot hand out a verified enrol command: ${err.message}. If the certificate does not name `
            + `${new URL(installerBase).hostname}, reissue it (rm ssl/quox.crt ssl/quox.key && ./scripts/setup.sh); `
            + 'or re-run with --insecure-tls to accept the risk explicitly.'
          );
        }
      }
      // SDK-AGENT-ENROL: only now, with every check passed, mint the single-use token for the ACTIVE org (the
      // collector takes the org from this session) and append it, so the host enrols into that org with its own key.
      if (!options.run) {
        const enrol = await issueEnrolToken(client, host);
        const command = withEnrolCredentials(buildEnrolCommand({ base: installerBase, collector, hostId: host, insecureTls, tlsPin, binarySha256 }), enrol);
        if (isJson) {
          console.log(JSON.stringify({ host_id: host, os, arch, installer_url: `${installerBase}/install`, collector, insecure_tls: insecureTls, tls_pin: tlsPin ? `sha256//${tlsPin.pin}` : null, binary_sha256: binarySha256, org_id: enrol.orgId, enrol_token_expires_at: enrol.expiresAt || null, command }, null, 2));
          return;
        }
        if (!probe.collectorUrl) {
          printWarning(`The installer has no collector URL configured (COLLECTOR_LAN_URL / COLLECTOR_PUBLIC_URL on the collector); the command passes ${collector} explicitly.`);
        }
        if (insecureTls) {
          printWarning('--insecure-tls: the command skips TLS certificate verification. Anyone on the path can swap the installer, which runs as root. Use it only on a network you trust.');
        } else if (/^http:/i.test(installerBase)) {
          printWarning(`The installer is fetched over plain http (${installerBase}); the agent binary is still checked against BINARY_SHA256.`);
        }
        console.log();
        console.log(`Run this on ${chalk.cyan(host)} (${os}/${arch}), as a user who can sudo:`);
        console.log();
        console.log(`  ${chalk.bold(command)}`);
        console.log();
        console.log(chalk.dim(`  It enrols into org ${enrol.orgId} with its own key. The command is single use and expires in 15 minutes.`));
        console.log(chalk.dim('  Then `quox fleet agents` and `quox fleet hosts` list it once it heartbeats.'));
        console.log(chalk.dim('  The host must be able to reach ' + collector + ' (the instance\'s collector).'));
        console.log();
        return;
      }

      // --run: the token never rides in a command (see ENROL_KEYGEN_COMMAND). First a one-time key pair on <host>,
      // then the token is minted and sealed to its public half; only the ciphertext travels in the governed exec.
      // quox#2271: under an approval policy each held step can be waited on in this same run (--wait-approval), or the
      // run stops and names the exact --resume command, which takes the key pair from the APPROVED step's stored output.
      const waitApproval = Math.max(0, Number.parseInt(options.waitApproval, 10) || 0);
      const resumeCommand = (id) => `quox fleet enrol ${host} --run`
        + (os !== 'linux' ? ` --os ${os}` : '') + (arch !== 'amd64' ? ` --arch ${arch}` : '')
        + (insecureTls ? ' --insecure-tls' : '') + (options.execOrg ? ` --exec-org ${options.execOrg}` : '')
        + ` --resume ${id} --wait-approval 900`;
      let keygen;
      if (options.resume) {
        const id = String(options.resume).trim();
        say(printInfo, `Resuming from key-pair approval ${id} for ${host}...`);
        const data = await readApprovalResult(id, options.execOrg);
        if (!data || data.tool !== 'ssh_exec') {
          throw new Error(`Refusing to resume from approval ${id}: it is not a governed ssh_exec (tool ${(data && data.tool) || 'unknown'}).`);
        }
        if (!data.input_fingerprint) {
          throw new Error(`Refusing to resume from approval ${id}: the instance did not return its input fingerprint, so it cannot be checked as the one-time key-pair step for ${host} (resume as the person who asked for it, or as an org admin).`);
        }
        if (data.input_fingerprint !== sshExecInputFingerprint(host, ENROL_KEYGEN_COMMAND)) {
          throw new Error(`Refusing to resume from approval ${id}: it is not the one-time key-pair step for ${host} (a different host or command was approved).`);
        }
        const outcome = approvalOutcome(data);
        if (outcome.state === 'refused') {
          throw new Error(`Cannot resume from approval ${id}: it ${outcome.reason}. Start again with: quox fleet enrol ${host} --run`);
        }
        if (outcome.state === 'waiting') {
          if (waitApproval <= 0) throw new Error(`Approval ${id} is ${outcome.reason}. Approve it, then run: ${resumeCommand(id)}`);
          keygen = await waitForApproval(id, { orgOverride: options.execOrg, waitSeconds: waitApproval });
          if (!keygen) throw new Error(`Approval ${id} has no result after ${waitApproval}s. Approve it, then run: ${resumeCommand(id)}`);
        } else {
          keygen = outcome.described;
        }
      } else {
        say(printInfo, `Preparing a one-time enrol key on ${host}...`);
        keygen = describeGovernedResult(await governedExec(host, ENROL_KEYGEN_COMMAND, { orgOverride: options.execOrg }));
        if (keygen.pending && keygen.approvalId) {
          const id = keygen.approvalId;
          if (waitApproval <= 0) {
            throw new Error(
              `Preparing the one-time enrol key is waiting on human approval (approval ${id}). ${keygen.text}\n`
              + `Approve it, then finish with: ${resumeCommand(id)}`
            );
          }
          say(printInfo, `The one-time key pair is held for approval ${id}; waiting up to ${waitApproval}s for a decision...`);
          const got = await waitForApproval(id, { orgOverride: options.execOrg, waitSeconds: waitApproval });
          if (!got) throw new Error(`Preparing the one-time enrol key is still waiting on approval ${id} after ${waitApproval}s. Approve it, then finish with: ${resumeCommand(id)}`);
          keygen = got;
        } else if (keygen.pending) {
          throw approvalError('Preparing the one-time enrol key', keygen);
        }
      }
      if (!keygen.ok) throw new Error(`Could not prepare the one-time enrol key on ${host} (it needs openssl and sudo): ${keygen.error || keygen.text}`);
      const { keyDir, publicKeyPem } = parseEnrolKeygen(keygen.text);
      // SDK-ENROL-LOWS: when the enrol stops after the key pair exists and before an install that can still run,
      // remove the key dir now over the same governed path (best effort: the key-pair step's timer is the backstop).
      // The command names only the key dir; the token is never in it.
      const removeKeyDir = async () => {
        let res;
        try { res = describeGovernedResult(await governedExec(host, `sudo rm -rf -- ${shellSingleQuote(keyDir)}`, { orgOverride: options.execOrg, timeout: 60000 })); }
        catch (err) { res = { ok: false, pending: false, error: err.message }; }
        if (!res.ok) {
          say(printWarning, `Could not remove the one-time enrol key dir ${keyDir} on ${host} (${res.pending ? 'waiting on approval' : (res.error || res.text)}); it removes itself within ${ENROL_KEYDIR_TTL_SECONDS / 60} minutes.`);
        }
      };
      let command;
      try {
        const enrol = await issueEnrolToken(client, host);
        command = withSealedEnrolCredentials(
          buildEnrolCommand({ base: installerBase, collector, hostId: host, insecureTls, tlsPin, binarySha256 }),
          { sealedToken: sealEnrolToken(enrol.enrolToken, publicKeyPem), keyDir, orgId: enrol.orgId },
        );
      } catch (err) {
        await removeKeyDir();
        throw err;
      }

      // governed ssh_exec to <host>, detached and polled.
      say(printInfo, `Installing on ${host} from ${base} (detached, polled)...`);
      let install;
      try {
        install = await runDetachedStep(host, {
          unit: 'quoxagent-enrol',
          command,
          orgOverride: options.execOrg,
          // quox#2271: wait on a held install in this run; otherwise name the exact next step. Re-running the enrol
          // would ask for a new key pair, while the approved install already runs with this one.
          onHeld: async (step, described) => {
            const id = described.approvalId;
            if (!id) throw approvalError(step, described);
            const nextStep = `Approve it: it runs on approval. Then check it with \`quox approvals result ${id}\``
              + ` and \`quox fleet agents\` (${host} is listed once it heartbeats).`;
            if (waitApproval > 0) {
              say(printInfo, `${step} is held for approval ${id}; waiting up to ${waitApproval}s for a decision...`);
              const got = await waitForApproval(id, { orgOverride: options.execOrg, waitSeconds: waitApproval });
              if (got) return got;
              throw new Error(`${step} is still waiting on human approval (approval ${id}) after ${waitApproval}s. ${nextStep}`);
            }
            throw new Error(`${step} is waiting on human approval (approval ${id}). ${described.text}\n${nextStep}`);
          },
        });
      } catch (err) {
        // Waiting on approval: the approved install still needs the key, so it stays (the timer removes it otherwise).
        if (/waiting on human approval/.test(err.message)) {
          err.message += `\nThe one-time enrol key on ${host} removes itself within ${ENROL_KEYDIR_TTL_SECONDS / 60} minutes if the install never runs.`;
        }
        throw err;
      }
      if (install.state === 'timeout') {
        throw new Error(`The install did not finish in time on ${host}. Check \`systemctl status quoxagent-enrol\` and ${install.log} on the host, then re-run.`);
      }
      if (install.state === 'failed') {
        // The install's own trap already removed the key dir if it ran; this covers a launch that never ran.
        await removeKeyDir();
        throw new Error(`QuoxAgent install failed on ${host} (exit ${install.exitCode}):\n${install.text}`);
      }
      say(printSuccess, '  install completed.');

      const waitSeconds = Math.max(0, Number.parseInt(options.wait, 10) || 0);
      const deadline = Date.now() + waitSeconds * 1000;
      let seen = false;
      let detail = 'not listed yet';
      do {
        try {
          const ep = resolveEndpoint('v1.agents.list');
          const data = await client.get(ep.path, { service: ep.service });
          const agents = data.agents || data || [];
          seen = (Array.isArray(agents) ? agents : []).some((a) => a.host_id === host);
          detail = seen ? 'heartbeating' : `agent list has ${Array.isArray(agents) ? agents.length : 0} entries, none matching ${host}`;
        } catch (err) { detail = err.message; }
        if (seen || Date.now() >= deadline) break;
        await sleep(5000);
      } while (Date.now() < deadline);

      if (isJson) {
        console.log(JSON.stringify({ host_id: host, command, install: { state: install.state, exit_code: install.exitCode }, enrolled: seen, detail }, null, 2));
        return;
      }
      if (seen) printEvent(glyphLine('bastion', 'host enrolled', { result: `${host} -> ${collector}`, status: 'ok' }));
      else printWarning(`${host} is not listed yet (${detail}). The install succeeded; check \`quox fleet agents\` shortly.`);
    });

  fleet
    .command('unenrol <host>')
    .alias('unenroll')
    .description('Revoke the per-host enrolment credential of <host> in the active org (human org admin only). Its heartbeats are refused (401) until it is enrolled again with `quox fleet enrol <host>`.')
    .option('-y, --yes', 'skip the confirmation (required without a terminal)')
    .action(async (hostId, options) => {
      auth.requireAuth();
      const errors = validateUnenrolArgs(hostId);
      if (errors.length) throw new Error(errors.join('\n'));
      const host = String(hostId).trim();
      const isJson = program.opts().output === 'json';

      if (!(options.yes || program.opts().yes)) {
        const isTTY = ctx.isTTY || (() => Boolean(process.stdin.isTTY));
        if (!isTTY()) {
          throw new Error(`quox fleet unenrol needs confirmation; re-run with --yes in a non-interactive shell (quox fleet unenrol ${host} --yes).`);
        }
        const ask = ctx.ask || (async (message) => {
          const { default: inquirer } = await import('inquirer');
          const a = await inquirer.prompt([{ type: 'confirm', name: 'ok', message, default: false }]);
          return a.ok;
        });
        const ok = await ask(`Revoke the enrolment credential for ${host}? Its heartbeats will be refused until it is enrolled again.`);
        if (!ok) { console.log('Not unenrolled. Nothing was revoked.'); return; }
      }

      const data = await revokeEnrolment(client, host);
      if (isJson) { console.log(JSON.stringify(data, null, 2)); return; }
      printEvent(glyphLine('bastion', 'host unenrolled', { result: `${host} credential revoked`, status: 'ok' }));
      console.log(`  ${host}'s heartbeats will now be refused (401) until it is enrolled again with \`quox fleet enrol ${host}\`.`);
    });

  fleet
    .command('watch')
    .description('Watch fleet status in real-time')
    .action(async () => {
      auth.requireAuth();
      console.log(chalk.dim('Watching fleet status... (Ctrl+C to stop)\n'));

      const poll = async () => {
        try {
          const data = await client.get(resolveEndpoint('v1.fleet.status.list').path, { service: resolveEndpoint('v1.fleet.status.list').service });
          const agents = data.agents || data.hosts || [];
          console.clear();
          console.log(chalk.bold('Fleet Status') + chalk.dim(` (${new Date().toLocaleTimeString()})`));
          console.log();
          formatOutput({
            columns: ['host_id', 'ip', 'status', 'cpu_percent', 'memory_percent', 'uptime'],
            headers: ['Host', 'IP', 'Status', 'CPU%', 'Mem%', 'Uptime'],
            rows: agents,
          }, { format: 'table' });
        } catch (err) {
          console.error(chalk.red(`Error: ${err.message}`));
        }
      };

      await poll();
      const interval = setInterval(poll, 5000);
      process.on('SIGINT', () => {
        clearInterval(interval);
        console.log(chalk.dim('\nStopped watching.'));
        process.exit(0);
      });

      // Keep alive
      await new Promise(() => {});
    });
}
