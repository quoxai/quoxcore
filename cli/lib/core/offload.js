/**
 * Engine for `quox offload`: run a heavy command on a pool worker VM as if it were local.
 * Every side effect (REST, ssh, rsync, ssh-keygen, fs, sleep) is injected through `deps`
 * so the whole flow is unit-testable without a network or a VM.
 *
 * Security: the worker is reached with a DEDICATED keypair (~/.config/quox/offload_ed25519),
 * generated on first use. Nothing under ~/.ssh is ever read, and key material is never printed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { poolStatus, poolLease, poolDone } from './vm.js';

export const REMOTE_USER = 'hyp';
export const REMOTE_ROOT = '/home/hyp/offload';
export const RSYNC_EXCLUDES = ['node_modules', '.git', 'dist', '.env*', '*.pem', '*.key', 'coverage', '.offload-busy'];
// Documented example env files carry no secrets and tests read them: rsync takes the first matching rule, so these
// includes go before the '.env*' exclude (BRAIN2 triage 2026-10-15: .env.example never reached the worker).
export const RSYNC_INCLUDES = ['.env.example', '.env.sample', '.env.template', '*.env.example'];
export function rsyncFilterArgs() {
  return [...RSYNC_INCLUDES.flatMap((e) => ['--include', e]), ...RSYNC_EXCLUDES.flatMap((e) => ['--exclude', e])];
}
export const NO_ROUTE_RE = /no route to host|network is unreachable|connection timed out|operation timed out|could not resolve/i;
export const NOT_READY_RE = /connection refused|connection reset|connection closed|kex_exchange_identification/i;

export class OffloadError extends Error {}

export function configDir(home = os.homedir()) { return path.join(home, '.config', 'quox'); }
export function keyPath(home) { return path.join(configDir(home), 'offload_ed25519'); }
// A named worker (--worker / QUOX_OFFLOAD_WORKER) keeps its own state, lease and size; unnamed = the shared one.
export const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export function statePath(home, worker) { return path.join(configDir(home), worker ? `offload-${worker}.json` : 'offload.json'); }

export function defaultLessee(env = process.env) {
  return env.QUOX_SESSION || `${env.USER || os.userInfo().username}@${os.hostname()}`;
}

/** Single-quote a string for a POSIX shell. */
export function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

export function loadState(deps) {
  try { return JSON.parse(deps.fs.readFileSync(statePath(deps.home, deps.worker), 'utf8')) || {}; } catch { return {}; }
}
export function saveState(deps, st) {
  deps.fs.mkdirSync(configDir(deps.home), { recursive: true, mode: 0o700 });
  // Atomic replace: sessions share one worker's state file, and a reader that caught an in-place rewrite got torn
  // JSON, read it as 'no worker' and tried to lease (agent 403). Write a sibling temp file, then rename over.
  const live = statePath(deps.home, deps.worker);
  const tmp = `${live}.${process.pid}.${Date.now()}.tmp`;
  deps.fs.writeFileSync(tmp, JSON.stringify(st, null, 2), { mode: 0o600 });
  deps.fs.renameSync(tmp, live);
}

/** Create the dedicated keypair once; returns the PUBLIC key text only. */
export async function ensureKey(deps) {
  const key = keyPath(deps.home);
  if (!deps.fs.existsSync(key) || !deps.fs.existsSync(`${key}.pub`)) {
    deps.fs.mkdirSync(configDir(deps.home), { recursive: true, mode: 0o700 });
    const r = await deps.run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'quox-offload', '-f', key]);
    if (r.status !== 0) throw new OffloadError(`ssh-keygen failed (exit ${r.status}): ssh-keygen -q -t ed25519 -N '' -C quox-offload -f ${key}`);
    try { deps.fs.chmodSync(key, 0o600); } catch { /* best effort */ }
  }
  return String(deps.fs.readFileSync(`${key}.pub`, 'utf8')).trim();
}

export function sshOpts(deps) {
  return [
    '-i', keyPath(deps.home), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR',
    '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30',
  ];
}
export function sshArgs(deps, ip, extra = [], remoteCmd) {
  const a = [...sshOpts(deps), ...extra, `${REMOTE_USER}@${ip}`];
  if (remoteCmd !== undefined) a.push(remoteCmd);
  return a;
}
const fmtCmd = (cmd, args) => `${cmd} ${args.map((x) => (/[^\w@%+=:,./-]/.test(x) ? shq(x) : x)).join(' ')}`;

async function ssh(deps, ip, remoteCmd, extra) {
  const args = sshArgs(deps, ip, extra, remoteCmd);
  const r = await deps.run('ssh', args);
  return { ...r, cmdline: fmtCmd('ssh', args) };
}

function vmOf(status, vmid) {
  return (status?.vms || []).find((v) => Number(v.vmid) === Number(vmid)) || null;
}

export const HUMAN_LEASE_MSG = 'Leasing a new worker needs a human profile: run `quox -p <human-profile> offload ...` once to create the shared worker; agent sessions then reuse it.';

function poolError(e) {
  const msg = String(e?.message || e);
  if (/pool.*(disabled|not enabled)|disabled/i.test(msg)) return new OffloadError(`the VM pool is disabled for this org (enable it with: quox vm pool config --set '{"enabled":1}'): ${msg}`);
  if (/capacity|max_pool|no_capacity|exhaust/i.test(msg)) return new OffloadError(`the VM pool has no capacity right now: ${msg}`);
  return new OffloadError(`pool request failed${e?.status ? ` (HTTP ${e.status})` : ''}: ${msg}`);
}

function leaseError(e) {
  if (e?.status === 403) return new OffloadError(`${HUMAN_LEASE_MSG} (HTTP 403: ${String(e.message || e)})`);
  return poolError(e);
}

async function waitLeased(deps, vmid, { timeoutMs = 20 * 60 * 1000, intervalMs = 5000 } = {}) {
  const t0 = deps.now();
  for (;;) {
    const st = await poolStatus(deps.rest);
    const v = vmOf(st, vmid);
    if (v?.state === 'leased' && v.ip) return v;
    if (v?.state === 'failed') throw new OffloadError(`pool VM ${vmid} failed to build: ${v.last_error || 'unknown error'}`);
    if (deps.now() - t0 > timeoutMs) throw new OffloadError(`pool VM ${vmid} is still ${v?.state || 'missing'} after ${Math.round(timeoutMs / 60000)} minutes; check: quox vm pool status`);
    await deps.sleep(intervalMs);
  }
}

/** Reuse this user's warm worker when it is still leased by us, else lease one. Returns {vmid, ip, lessee, expires, reused}. */
export async function ensureWorker(deps, { cores, memoryGb, diskGb, fresh = false } = {}) {
  const lessee = defaultLessee(deps.env);
  const st = loadState(deps);
  // --fresh: keep the old worker until a NEW lease succeeds (an agent identity cannot lease/release;
  // releasing first would strand it with no worker).
  const oldVmid = st.worker && fresh ? st.worker.vmid : null;
  if (st.worker && !fresh) {
    let status;
    try { status = await poolStatus(deps.rest); } catch (e) { throw poolError(e); }
    const v = vmOf(status, st.worker.vmid);
    // Reuse is judged against the lessee recorded when the worker was leased: the state file is
    // shared by every session of this unix user, but QUOX_SESSION differs per session.
    const owner = st.worker.lessee || lessee;
    const live = v && v.state === 'leased' && v.lessee === owner && v.ip
      && (!v.lease_expires_at || Date.parse(v.lease_expires_at) > deps.now());
    if (live) {
      const w = { vmid: v.vmid, ip: v.ip, lessee: owner, expires: v.lease_expires_at || null };
      st.worker = { ...st.worker, ...w }; saveState(deps, st);
      return { ...w, reused: true };
    }
    delete st.worker; st.dirs = {}; saveState(deps, st);   // stale: a new VM has a clean disk
  }
  const pubkey = await ensureKey(deps);
  let res;
  try {
    res = await poolLease(deps.rest, { lessee, pubkey, cores, memoryGb, diskGb, purpose: 'quox offload' });
  } catch (e) { throw leaseError(e); }
  let vm = res?.lease || null;
  if (!vm && res?.vmid != null) {
    deps.log(`building a worker VM ${res.vmid} (this takes a few minutes)...`);
    try { vm = await waitLeased(deps, res.vmid); } catch (e) { throw e instanceof OffloadError ? e : poolError(e); }
  }
  if (!vm?.vmid) throw new OffloadError(`unexpected lease response from the pool: ${JSON.stringify(res)}`);
  const w = { vmid: vm.vmid, ip: vm.ip || null, lessee, expires: vm.lease_expires_at || vm.expires || null };
  const next = { ...loadState(deps), worker: w, dirs: {} };
  saveState(deps, next);
  if (oldVmid != null && Number(oldVmid) !== Number(vm.vmid)) {
    try { await poolDone(deps.rest, oldVmid); } catch { /* old worker already gone or not releasable */ }
  }
  return { ...w, reused: false };
}

async function refreshIp(deps, w) {
  const v = vmOf(await poolStatus(deps.rest), w.vmid);
  if (!v || v.state !== 'leased') throw new OffloadError(`worker VM ${w.vmid} is no longer leased; run again to lease a new one`);
  if (v.ip) {
    w.ip = v.ip;
    const st = loadState(deps);
    if (st.worker) { st.worker.ip = v.ip; saveState(deps, st); }
  }
  return w.ip;
}

/**
 * Make sure ssh reaches the worker. Always re-reads the current IP first; on a no-route style
 * failure refreshes once more. A freshly built VM may refuse connections while sshd starts, so
 * those are retried for up to ~2 minutes.
 */
export async function connect(deps, w) {
  await refreshIp(deps, w);
  let refreshed = false;
  for (let attempt = 0; attempt < 24; attempt++) {
    const r = await ssh(deps, w.ip, 'true');
    if (r.status === 0) return w;
    const err = `${r.stderr || ''}${r.stdout || ''}`;
    if (NO_ROUTE_RE.test(err) && !refreshed) {
      refreshed = true;
      const old = w.ip;
      await refreshIp(deps, w);
      if (w.ip !== old) continue;
    }
    if (NOT_READY_RE.test(err) && attempt < 23) { await deps.sleep(5000); continue; }
    throw new OffloadError(`ssh to the worker failed (exit ${r.status}): ${r.cmdline}\n${err.trim()}`);
  }
  throw new OffloadError(`ssh to the worker never became ready: ssh ${REMOTE_USER}@${w.ip}`);
}

// Worker load gate (2026-12-07): 4-core workers at load1 ~90 with ~25 concurrent ssh sessions made sshd drop new
// logins ('Connection timed out during banner exchange'), so every new run failed and added load. A run now probes
// the load first and waits (bounded) while load1 > BUSY_LOAD_FACTOR x nproc, then fails 'worker busy'.
export const BUSY_LOAD_FACTOR = 2;
export const BUSY_POLL_S = 15;
export const BUSY_WAIT_DEFAULT_S = 600;
export const LOAD_PROBE_CMD = 'cat /proc/loadavg; nproc';
// a probe that cannot even finish the ssh handshake in time is a busy worker, not a broken one
export const PROBE_BUSY_RE = /banner exchange|connection timed out|operation timed out/i;

/** True when load1 exceeds factor x nproc. An unparseable reading is never busy. */
export function isWorkerBusy({ load1, nproc } = {}, factor = BUSY_LOAD_FACTOR) {
  if (!Number.isFinite(load1) || !Number.isFinite(nproc) || nproc <= 0) return false;
  return load1 > factor * nproc;
}

/** Parse the output of LOAD_PROBE_CMD into {load1, nproc}, or null. */
export function parseLoadProbe(out) {
  const lines = String(out || '').trim().split('\n');
  const load1 = parseFloat((lines[0] || '').split(/\s+/)[0]);
  const nproc = parseInt((lines[1] || '').trim(), 10);
  return Number.isFinite(load1) && Number.isFinite(nproc) ? { load1, nproc } : null;
}

/** Busy-wait bound in seconds: the option, else QUOX_OFFLOAD_BUSY_WAIT_S, else BUSY_WAIT_DEFAULT_S. 0 = no wait. */
export function busyWaitSeconds(opt, env = process.env) {
  const raw = opt ?? env?.QUOX_OFFLOAD_BUSY_WAIT_S;
  if (raw === undefined || raw === null || raw === '') return BUSY_WAIT_DEFAULT_S;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new OffloadError(`busy wait must be a number of seconds (0 or more), got ${JSON.stringify(raw)}`);
  return n;
}

/**
 * Wait while the worker is busy, polling every pollS seconds, for at most maxWaitS; then throw 'worker busy'.
 * probe() returns an ssh result {status, stdout, stderr} for LOAD_PROBE_CMD. A banner/connect timeout counts as
 * busy; any other probe failure returns (the connect step reports it with the exact command).
 */
export async function waitForWorker(deps, { name, probe, maxWaitS = BUSY_WAIT_DEFAULT_S, pollS = BUSY_POLL_S, factor = BUSY_LOAD_FACTOR }) {
  const t0 = deps.now();
  for (;;) {
    const r = await probe();
    let why;
    if (r.status === 0) {
      const l = parseLoadProbe(r.stdout);
      if (!l || !isWorkerBusy(l, factor)) return l;
      why = `load ${l.load1} on ${l.nproc} cores`;
    } else {
      const err = `${r.stderr || ''}${r.stdout || ''}`;
      if (!PROBE_BUSY_RE.test(err)) return null;
      why = `ssh timed out: ${err.trim().split('\n')[0]}`;
    }
    const waited = deps.now() - t0;
    if (waited + pollS * 1000 > maxWaitS * 1000) {
      throw new OffloadError(`worker busy: worker ${name} stayed busy (${why}) for ${Math.round(waited / 1000)}s (bound ${maxWaitS}s, threshold load1 > ${factor} x cores); not piling on. Retry later, raise the bound with --busy-wait-s <n> / QUOX_OFFLOAD_BUSY_WAIT_S, or use another worker (--worker <name>)`);
    }
    deps.log(`worker ${name} busy (${why}), waiting...`);
    await deps.sleep(pollS * 1000);
  }
}

// --browser: the Chromium system libraries Playwright needs on Ubuntu 24.04 (the pool template). Installed once in
// setup, so no capture agent ever runs `sudo npx playwright install-deps` by hand on one worker (w2 drift, 2026-11-14).
export const BROWSER_LIBS = ['libnss3', 'libnspr4', 'libatk1.0-0t64', 'libatk-bridge2.0-0t64', 'libcups2t64', 'libdrm2',
  'libxkbcommon0', 'libxcomposite1', 'libxdamage1', 'libxfixes3', 'libxrandr2', 'libgbm1', 'libpango-1.0-0', 'libcairo2',
  'libasound2t64', 'libatspi2.0-0t64', 'libxshmfence1', 'fonts-liberation'];
// --go (quox#1935): ONE pinned Go release for Go verifiers and builds, checked against the official sha256 from
// https://go.dev/dl/?mode=json before it is unpacked. Bump version and sha256 together, never one without the other.
export const GO_PIN = Object.freeze({ version: '1.27.4', sha256: '7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840' });
export const goPathPrefix = (hasGo) => (hasGo ? 'PATH=/usr/local/go/bin:$PATH ' : '');
// shell word for pgrep -f: the regex unattended-upgrade( |$), which matches "/usr/bin/unattended-upgrade [args]"
// but not "unattended-upgrade-shutdown". Kept as one shell word starting with the literal prefix.
export const UPGRADE_RUN_PATTERN = "unattended-upgr'ade( |$)'";
export function setupScript(nodeMajor, { docker = false, browser = false, go = false } = {}) {
  return [
    'set -e',
    // set -e does not fire inside an && list or on the left of a pipe, so every install step below ends in || exit
    'set -o pipefail',
    'SUDO=""; [ "$(id -u)" = 0 ] || SUDO="sudo -n"',
    `NEED=${Number(nodeMajor)}`,
    'export DEBIAN_FRONTEND=noninteractive',
    // A fresh pool VM runs apt-daily/unattended-upgrades at boot; wait for it (bounded) instead of failing on the dpkg lock
    // Match the upgrade run itself, NOT unattended-upgrade-shutdown --wait-for-signal, which lives as long as the VM:
    // matching it made every re-setup on a long-running worker wait the full 10 minutes (2026-11-21, w3).
    `for i in $(seq 1 120); do pgrep -x apt-get >/dev/null || pgrep -f ${UPGRADE_RUN_PATTERN} >/dev/null || pgrep -x dpkg >/dev/null || break; sleep 5; done`,
    'APT="$SUDO apt-get -o DPkg::Lock::Timeout=600"',
    'MISSING=""',
    // python3-pytest/venv/pip: the Python suites (quoxproof) run governed on the worker too (FND_01M94FSW3660KZSME43G4ZJ9K4)
    'for p in git rsync build-essential python3 python3-pytest python3-venv python3-pip curl ca-certificates; do dpkg -s $p >/dev/null 2>&1 || MISSING="$MISSING $p"; done',
    'if [ -n "$MISSING" ]; then { $APT update -qq && $APT install -y -qq $MISSING; } || { echo "offload setup: apt install of$MISSING failed" >&2; exit 1; }; fi',
    'HAVE=$(node -p "process.versions.node.split(\'.\')[0]" 2>/dev/null || echo none)',
    // a worker already on a NEWER major is fine (callers on this box run 20 and 22); never flip it between majors
    'case "$HAVE" in none|"") HAVE=0;; esac',
    'if [ "$HAVE" -lt "$NEED" ]; then { curl -fsSL https://deb.nodesource.com/setup_$NEED.x | ${SUDO:+$SUDO -E} bash - && $APT install -y -qq nodejs; } || { echo "offload setup: node $NEED install failed" >&2; exit 1; }; fi',
    ...(docker ? [
      // --docker: the daemon plus buildx (the sandbox Dockerfiles use COPY --chmod, which needs BuildKit)
      'DMISSING=""',
      'for p in docker.io docker-buildx; do dpkg -s $p >/dev/null 2>&1 || DMISSING="$DMISSING $p"; done',
      'if [ -n "$DMISSING" ]; then { $APT update -qq && $APT install -y -qq $DMISSING; } || { echo "offload setup: docker install failed" >&2; exit 1; }; fi',
      '$SUDO systemctl enable --now docker >/dev/null 2>&1 || true',
      `id -nG ${REMOTE_USER} | grep -qw docker || $SUDO usermod -aG docker ${REMOTE_USER}`,
    ] : []),
    ...(browser ? [
      'BMISSING=""',
      `for p in ${BROWSER_LIBS.join(' ')}; do dpkg -s $p >/dev/null 2>&1 || BMISSING="$BMISSING $p"; done`,
      'if [ -n "$BMISSING" ]; then { $APT update -qq && $APT install -y -qq $BMISSING; } || { echo "offload setup: browser libraries install failed" >&2; exit 1; }; fi',
    ] : []),
    ...(go ? [
      `GOV=${GO_PIN.version}`,
      'if ! /usr/local/go/bin/go version 2>/dev/null | grep -q "go$GOV "; then',
      '  GOT=$(mktemp)',
      `  curl -fsSL "https://go.dev/dl/go${GO_PIN.version}.linux-amd64.tar.gz" -o "$GOT" || { echo "offload setup: go download failed" >&2; exit 1; }`,
      `  echo "${GO_PIN.sha256}  $GOT" | sha256sum -c - >/dev/null || { echo "offload setup: go download failed its checksum" >&2; exit 1; }`,
      '  { $SUDO rm -rf /usr/local/go && $SUDO tar -C /usr/local -xzf "$GOT"; } || { echo "offload setup: go unpack failed" >&2; exit 1; }',
      '  rm -f "$GOT"',
      'fi',
      '/usr/local/go/bin/go version 2>/dev/null | grep -q "go$GOV " || { echo "offload setup: go $GOV missing after setup" >&2; exit 1; }',
    ] : []),
    // Never record a worker as ready unless the toolchain is really there (2026-10-20: workers marked ready with no npm).
    'command -v npm >/dev/null || { echo "offload setup: npm missing after setup" >&2; exit 1; }',
    '[ "$(node -p "process.versions.node.split(\'.\')[0]")" -ge "$NEED" ] || { echo "offload setup: node is older than $NEED" >&2; exit 1; }',
    `mkdir -p ${REMOTE_ROOT}`,
  ].join('\n');
}

/**
 * --docker: build quox-sandbox:restricted and :standard from <root>/services/sandbox when missing or when the
 * Dockerfile or its build context changed (content hash kept in the image label quox.src). No sandbox dir: no-op.
 * `docker` is the command prefix (`sudo -n docker` on the worker: the group joined this run is not in this session).
 */
export function sandboxImagesScript(root, sudo = 'sudo -n') {
  const d = `${root}/services/sandbox`;
  const docker = `${sudo ? `${sudo} ` : ''}docker`;
  return [
    `D=${shq(d)}`,
    '[ -f "$D/Dockerfile.restricted" ] || exit 0',
    'H=$(cd "$D" && find . -type f -not -name "Dockerfile.*" | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -c1-16)',
    'for v in restricted standard; do',
    '  [ -f "$D/Dockerfile.$v" ] || continue',
    '  S=$H-$(sha256sum "$D/Dockerfile.$v" | cut -c1-16)',
    `  CUR=$(${docker} image inspect --format "{{index .Config.Labels \"quox.src\"}}" quox-sandbox:$v 2>/dev/null || true)`,
    '  if [ "$CUR" != "$S" ]; then',
    '    echo "building quox-sandbox:$v"',
    `    ${docker} build -q -t quox-sandbox:$v --label quox.src=$S -f "$D/Dockerfile.$v" "$D" >/dev/null || { echo "build of quox-sandbox:$v failed"; exit 1; }`,
    '  fi',
    'done',
  ].join('\n');
}

/**
 * --browser, after the sync and deps install: the Chromium build that matches the repo's own Playwright version, into
 * hyp's cache (no sudo). A repo without Playwright is a no-op with a note, never a failure.
 */
export function browserInstallScript(root) {
  return [
    `cd ${shq(root)}`,
    'PW=node_modules/.bin/playwright',
    '[ -x "$PW" ] || { echo "no playwright in this repo: skipped the browser install"; exit 0; }',
    '"$PW" install chromium || { echo "playwright install chromium failed"; exit 1; }',
  ].join('\n');
}

export const SETUP_REV = 3;
// setup is recorded as "r<rev>:<node major>[+docker][+browser][+go]"
const setupFlags = (done) => new Set(String(done).split('+').slice(1));

export async function ensureTooling(deps, w, { docker = false, browser = false, go = false } = {}) {
  const st = loadState(deps);
  const major = String(deps.nodeVersion).replace(/^v/, '').split('.')[0];
  // SETUP_REV: bumped when the setup script's guarantees change, so a worker recorded under an older script redoes setup.
  const done = String(st.worker?.setup || '').startsWith(`r${SETUP_REV}:`) ? String(st.worker.setup).slice(`r${SETUP_REV}:`.length) : '';
  // a run needs every extra it asks for already recorded; a re-setup keeps the extras the worker already has
  const have = st.worker?.vmid === w.vmid ? setupFlags(done) : new Set();
  if (st.worker?.vmid === w.vmid && Number(done.split('+')[0]) >= Number(major) && (!docker || have.has('docker')) && (!browser || have.has('browser')) && (!go || have.has('go'))) return false;
  const withDocker = docker || have.has('docker');
  const withBrowser = browser || have.has('browser');
  const withGo = go || have.has('go');
  deps.log(`preparing the worker (node, git, rsync, build tools${withDocker ? ', docker' : ''}${withBrowser ? ', browser libraries' : ''}${withGo ? `, go ${GO_PIN.version}` : ''})...`);
  const r = await ssh(deps, w.ip, `bash -c ${shq(setupScript(major, { docker: withDocker, browser: withBrowser, go: withGo }))}`);
  if (r.status !== 0) throw new OffloadError(`worker setup failed (exit ${r.status}): ${r.cmdline}\n${(r.stderr || '').trim()}`);
  const st2 = loadState(deps);
  if (st2.worker) { st2.worker.setup = `r${SETUP_REV}:${major}` + (withDocker ? '+docker' : '') + (withBrowser ? '+browser' : '') + (withGo ? '+go' : ''); saveState(deps, st2); }
  return true;
}

// Each synced worktree carries its own node_modules (~2G); dozens of them filled the worker's disk (ENOSPC, 2026-10-15).
// Before a sync, drop synced dirs idle longer than the limit (dir mtime = last use, touched at every sync), never the
// one being synced and never one a run is busy in (.offload-busy younger than 6h; an older one is a crashed run).
export const PRUNE_IDLE_MIN = 120;
// Under disk pressure (free below minFreePct) the least recently used synced dirs go too, oldest first, never the
// current one or a busy one, until free space reaches targetFreePct (2026-10-20: ~30 dirs all used within the hour
// filled the shared worker and the idle rule freed nothing).
export const PRUNE_MIN_FREE_PCT = 20;
export const PRUNE_TARGET_FREE_PCT = 35;
const DF_FREE_PCT = 'df -P . | awk \'NR==2 { gsub("%", "", $5); print 100 - $5 }\'';
// A sibling dir (one with a .sibling-busy/<top> marker) is shared by every run that lists it, so it goes only when no
// run's stamp in that marker is younger than the busy window, and only while the prune holds the sibling lock, so it
// is never removed under a run that is syncing it (2026-11-27: two land runs died on 'rsync mkstemp ... code 23').
export function pruneScript(root, keep, maxIdleMin = PRUNE_IDLE_MIN, { minFreePct = PRUNE_MIN_FREE_PCT, targetFreePct = PRUNE_TARGET_FREE_PCT, freePctCmd = DF_FREE_PCT } = {}) {
  return [
    `cd ${shq(root)} 2>/dev/null || exit 0`,
    `SB=${shq(`${root}/.sibling-busy`)}; SL=${shq(`${root}/.locks/${SIBLING_LOCK_NAME}`)}`,
    'sib_busy() { [ -n "$(find "$SB/$1" -mindepth 1 -mmin -360 -print -quit 2>/dev/null)" ]; }',
    'drop() {',
    '  [ -d "$SB/$1" ] || { rm -rf -- "$1"; return 0; }',
    '  sib_busy "$1" && return 0',
    '  mkdir -p "$(dirname "$SL")" && mkdir "$SL" 2>/dev/null || return 0',
    '  echo prune > "$SL/owner"',
    '  sib_busy "$1" || { rm -rf -- "$1"; rm -rf -- "${SB:?}/$1"; }',
    '  rm -rf -- "$SL"',
    '}',
    'for d in */; do d=${d%/}; [ -d "$d" ] || continue',
    `  [ "$d" = ${shq(keep)} ] && continue`,
    '  [ -e "$d/.offload-busy" ] && [ -n "$(find "$d/.offload-busy" -mmin -360 2>/dev/null)" ] && continue',
    `  [ -n "$(find "$d" -maxdepth 0 -mmin +${Number(maxIdleMin)} 2>/dev/null)" ] && drop "$d"`,
    'done',
    // cache entries nobody has used for a day go too (each worktree's copy is only hard links into these)
    `find ${shq(`${root}/.nm-cache`)} -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf {} + 2>/dev/null; true`,
    `free_pct() { ${freePctCmd}; }`,
    `if [ "$(free_pct)" -lt ${Number(minFreePct)} ]; then`,
    '  for d in $(ls -1tr); do [ -d "$d" ] || continue',
    `    [ "$(free_pct)" -ge ${Number(targetFreePct)} ] && break`,
    `    [ "$d" = ${shq(keep)} ] && continue`,
    '    [ -e "$d/.offload-busy" ] && [ -n "$(find "$d/.offload-busy" -mmin -360 2>/dev/null)" ] && continue',
    '    drop "$d"',
    '  done',
    'fi',
    'true',
  ].join('\n');
}

/**
 * Create the synced dir, hand any path in it owned by someone else back to the worker user (a `docker --user root`
 * test run left root-owned dirs there on 2026-11-14 and every later rsync failed with exit 23), then mark it busy.
 * Scoped to this one dir; node_modules (hard links into the user's own cache) is skipped for speed.
 */
export function reclaimScript(remote, user = REMOTE_USER, sudo = 'sudo -n') {
  return [
    `R=${shq(remote)}`,
    'mkdir -p "$R" || exit 1',
    `if [ -n "$(find "$R" -path '*/node_modules' -prune -o ! -user ${user} -print -quit 2>/dev/null)" ]; then`,
    `  ${sudo} chown -R ${user}:${user} "$R" || { echo "could not reclaim foreign-owned paths in $R" >&2; exit 1; }`,
    '  echo "reclaimed foreign-owned paths in $R"',
    'fi',
    'touch "$R" && date +%s > "$R/.offload-busy"',
  ].join('\n');
}

/**
 * Remote dir for a local checkout: basename + 8 hex of the absolute path (quox#1849). Two worktrees that share a
 * basename (quox-dashboard here and in another session's clone) used to rsync --delete over each other on the worker.
 */
export function remoteDirName(dir) {
  const abs = path.resolve(dir);
  return `${path.basename(abs)}-${crypto.createHash('sha256').update(abs).digest('hex').slice(0, 8)}`;
}

export const LOCK_ROOT = `${REMOTE_ROOT}/.locks`;
// A held lock is touched every LOCK_HOLD_SEC by the client's hold ssh and every 60 s by the run's heartbeat, so one
// untouched for LOCK_STALE_MIN belongs to a dead client (2026-11-17: 360 min here hung land runs behind dead locks).
export const LOCK_STALE_MIN = 3;
export const LOCK_HOLD_SEC = 30;
// Worker-wide lock around sibling syncs: every run's siblings share <offload root>/<name>, whatever dir it syncs. Held
// only for the sibling rsyncs (touched per sibling), so one untouched for this long belongs to a dead run.
const SIBLING_LOCK_NAME = '_siblings';
export const SIBLING_LOCK_DIR = `${LOCK_ROOT}/${SIBLING_LOCK_NAME}`;
export const SIBLING_LOCK_STALE_MIN = 10;
export const SIBLING_LOCK_MAX_WAIT_SEC = 1800;
// <root>/.sibling-busy/<top>/<runId>: a run's stamp on a sibling dir it uses, removed when the run ends.
export const SIBLING_BUSY_ROOT = `${REMOTE_ROOT}/.sibling-busy`;

/**
 * Worker-side lock for one synced dir, held across sync+install+run so a second run of the same checkout waits
 * instead of rsync --delete-ing under the first (quox#1849). mkdir is atomic; the owner file names the run; a lock
 * untouched for staleMin (a run whose client died before its finally) is taken over. A waiter whose client is gone
 * (its live parent, the sshd that started it, changed or exited; pid reuse cannot fool a reparent check) stops waiting, so it never takes the lock for nobody.
 */
// The lock could not be CREATED and none exists (a full or read-only disk), as opposed to held by another run. The waiter
// used to read every failed mkdir as 'held' and wait forever (w3, 2026-11-28: disk full, every session's runs hung).
export const LOCK_UNWRITABLE_EXIT = 75;
export function lockScript(lockDir, runId, { pollSec = 5, staleMin = LOCK_STALE_MIN, maxWaitSec = 0, what = 'another offload run of this dir' } = {}) {
  return [
    `L=${shq(lockDir)}`,
    'mkdir -p "$(dirname "$L")" || exit 1',
    'said=', 'pp=$(ps -o ppid= -p $$ | tr -d " ")', 'start=$SECONDS',
    'until mkdir "$L" 2>/dev/null; do',
    // not held: nothing is at $L, so mkdir failed for another reason (no space, read-only). Try once more to capture the
    // error (or win the lock, if a holder just let go), and if it still fails with nothing there, say so and stop.
    `  [ -e "$L" ] || { e=$(mkdir "$L" 2>&1) && break; [ -e "$L" ] || { echo "OFFLOAD_LOCK_UNWRITABLE: could not create $L on the worker: \${e#*: }; $(df -Ph "$(dirname "$L")" 2>/dev/null | awk 'NR==2 { print $4 " free of " $2 }')" >&2; exit ${LOCK_UNWRITABLE_EXIT}; }; }`,
    // check + remove under one flock: two waiters can no longer both pass the check and remove a fresh lock
    `  if [ -n "$(find "$L" -maxdepth 0 -mmin +${Number(staleMin)} 2>/dev/null)" ]; then`,
    `    flock "$L.guard" bash -c ${shq(`[ -n "$(find "$1" -maxdepth 0 -mmin +${Number(staleMin)} 2>/dev/null)" ] && { echo "taking over a stale offload lock held by $(cat "$1/owner" 2>/dev/null || echo unknown)"; rm -rf -- "$1"; }; true`)} _ "$L"; continue`,
    '  fi',
    '  [ "$(ps -o ppid= -p $$ | tr -d " ")" = "$pp" ] && [ "$pp" != 1 ] && kill -0 "$pp" 2>/dev/null || { echo "offload lock waiter: client gone, giving up" >&2; exit 1; }',
    ...(Number(maxWaitSec) > 0 ? [`  [ $((SECONDS - start)) -ge ${Number(maxWaitSec)} ] && { echo "offload lock waiter: gave up after ${Number(maxWaitSec)} s, $L is held by $(cat "$L/owner" 2>/dev/null || echo unknown)" >&2; exit 1; }`] : []),
    `  [ -z "$said" ] && { echo "waiting for ${what} ($(cat "$L/owner" 2>/dev/null || echo unknown)) to finish"; said=1; }`,
    `  sleep ${Number(pollSec)}`,
    'done',
    `echo ${shq(runId)} > "$L/owner"`,
  ].join('\n');
}

/**
 * Keeps a lock fresh while the shell that starts it lives ($$ in the subshell is that shell, and exec keeps the pid),
 * so a run longer than the stale window is never taken over; it dies with the run, so a dead client's lock still ages.
 */
export function heartbeatSnippet(lockDir, everySec = 60, runId) {
  // with runId, refresh only while the lock is still this run's: never keep a new holder's lock alive by accident
  const own = runId === undefined ? '' : ` && [ "$(cat ${shq(lockDir)}/owner 2>/dev/null)" = ${shq(runId)} ]`;
  return `( while kill -0 $$ 2>/dev/null${own}; do touch -c ${shq(lockDir)} 2>/dev/null; sleep ${Number(everySec)}; done ) >/dev/null 2>&1 &`;
}

/**
 * Run over the client's own ssh for the whole locked phase (sync, install, run): touches the lock every everySec while
 * stdin stays open. When the client exits or is killed its ssh closes, read sees EOF, and the lock starts to age.
 */
export function holdScript(lockDir, runId, everySec = LOCK_HOLD_SEC, pidFile = null, { termWaitSec = 10 } = {}) {
  // On EOF the client is gone (or finished). A finished run has already removed its pid file; a run whose client died
  // has not, so its process group is killed: an orphan would otherwise keep heartbeating the lock (9251, 2026-11-17).
  // The pid must be a real group leader (all digits, > 1: '-1' would signal every process we can), and the lock is
  // released only once the group is gone (TERM, wait, then KILL), so the next run never rsyncs under a dying one.
  const release = `[ "$(cat "$L/owner" 2>/dev/null)" = ${shq(runId)} ] && rm -rf -- "$L"`;
  const tries = Math.max(1, Math.round(Number(termWaitSec) * 10));
  const reap = pidFile
    ? `p=$(cat ${shq(pidFile)} 2>/dev/null); case "$p" in ''|*[!0-9]*) p= ;; esac; [ -n "$p" ] && [ "$p" -gt 1 ] || p=; `
      + `if [ -n "$p" ]; then kill -TERM -- "-$p" 2>/dev/null; i=0; while kill -0 -- "-$p" 2>/dev/null && [ $i -lt ${tries} ]; do sleep 0.1; i=$((i+1)); done; `
      + `kill -0 -- "-$p" 2>/dev/null && kill -KILL -- "-$p" 2>/dev/null; fi; rm -f ${shq(pidFile)}; `
    : '';
  const onEof = `{ ${reap}${release}; exit 0; }`;
  return [
    `L=${shq(lockDir)}`,
    `while [ "$(cat "$L/owner" 2>/dev/null)" = ${shq(runId)} ]; do`,
    '  touch -c "$L" 2>/dev/null',
    `  read -r -t ${Number(everySec)} _; rc=$?`,
    `  [ $rc -gt 128 ] || ${onEof}`,   // >128 = timeout, keep holding; anything else = EOF
    'done',
  ].join('\n');
}

/** The non-TTY run's pid file, named by the run id so the client's hold can find (and on a dead client, kill) it. */
export const runPidFile = (runId) => `/tmp/quox-offload-${runId}.pid`;

/** Release only a lock this run owns, so a run that lost a stale takeover never frees the new holder's lock. */
export function unlockScript(lockDir, runId) {
  return `L=${shq(lockDir)}; [ "$(cat "$L/owner" 2>/dev/null)" = ${shq(runId)} ] && rm -rf -- "$L"; true`;
}

export async function syncDir(deps, w, dir) {
  const name = remoteDirName(dir);
  const remote = `${REMOTE_ROOT}/${name}`;
  const pr = await ssh(deps, w.ip, `bash -c ${shq(pruneScript(REMOTE_ROOT, name))}`);
  if (pr.status !== 0) deps.log(`could not prune idle synced dirs on the worker (exit ${pr.status}); continuing`);
  const args = [
    '-az', '--delete', ...rsyncFilterArgs(),
    '-e', fmtCmd('ssh', sshOpts(deps)),
    `${dir.replace(/\/+$/, '')}/`, `${REMOTE_USER}@${w.ip}:${remote}/`,
  ];
  const mk = await ssh(deps, w.ip, `bash -c ${shq(reclaimScript(remote))}`);
  if (mk.status !== 0) throw new OffloadError(`could not create ${remote} on the worker: ${mk.cmdline}\n${(mk.stderr || '').trim()}`);
  if ((mk.stdout || '').trim()) deps.log(mk.stdout.trim());
  const r = await deps.run('rsync', args);
  if (r.status !== 0) throw new OffloadError(`rsync failed (exit ${r.status}): ${fmtCmd('rsync', args)}\n${(r.stderr || '').trim()}`);
  return remote;
}

// A repo may name sibling checkouts its tests read (skillrights next to the repo, the dev skill pack sources) in
// .offload-siblings.json: {"siblings":[{"name":"skillrights","path":"~/skillrights"}]}. Each lands at
// <offload root>/<name>, next to the synced checkout, and only its git-TRACKED files travel (never untracked keys
// or local state); the usual secret excludes still apply. A missing or non-git sibling is skipped with a log line.
// A name is one or more '/'-separated segments (claude-root/metron), each a plain file name: no '..', no absolute path.
const SIBLING_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const siblingNameOk = (name) => name.split('/').every((seg) => SIBLING_SEGMENT_RE.test(seg) && !seg.includes('..'));
export function readSiblings(root, home = os.homedir()) {
  const f = path.join(root, '.offload-siblings.json');
  if (!fs.existsSync(f)) return [];
  const list = JSON.parse(fs.readFileSync(f, 'utf8')).siblings || [];
  return list.map((s) => {
    const name = String(s?.name ?? '');
    if (!siblingNameOk(name)) throw new OffloadError(`bad sibling name in ${f}: ${JSON.stringify(name)}`);
    const p = String(s.path || '').replace(/^~(?=$|\/)/, home);
    return { name, path: path.resolve(p) };
  });
}

export async function syncSiblings(deps, w, root, runId = crypto.randomBytes(4).toString('hex')) {
  const done = [];
  for (const sib of readSiblings(root, deps.home)) {
    if (!fs.existsSync(sib.path)) { deps.log(`sibling ${sib.name} skipped: ${sib.path} does not exist here`); continue; }
    // git ls-files run in the dir lists its tracked files relative to it, so a repo's subdir works too
    const ls = await deps.run('git', ['-C', sib.path, 'ls-files', '-z']);
    if (ls.status !== 0) { deps.log(`sibling ${sib.name} skipped: ${sib.path} is not in a git checkout (exit ${ls.status})`); continue; }
    const listFile = path.join(os.tmpdir(), `quox-offload-sib-${crypto.randomBytes(4).toString('hex')}`);
    fs.writeFileSync(listFile, ls.stdout || '');
    const remote = `${REMOTE_ROOT}/${sib.name}`;
    try {
      // touch the top-level dir too: the idle prune (pruneScript) judges <offload root>/<first segment> by its mtime
      const top = `${REMOTE_ROOT}/${sib.name.split('/')[0]}`;
      // stamp the top dir as in use by this run (the prune skips it while any stamp is live) and refresh the sibling lock
      const stamp = `${SIBLING_BUSY_ROOT}/${sib.name.split('/')[0]}`;
      const mk = await ssh(deps, w.ip, `mkdir -p ${shq(remote)} && touch ${shq(remote)} ${shq(top)} && mkdir -p ${shq(stamp)} && date +%s > ${shq(`${stamp}/${runId}`)} && touch -c ${shq(SIBLING_LOCK_DIR)}`);
      if (mk.status !== 0) throw new OffloadError(`could not create ${remote} on the worker: ${mk.cmdline}\n${(mk.stderr || '').trim()}`);
      const args = ['-az', '--from0', `--files-from=${listFile}`, ...rsyncFilterArgs(), '-e', fmtCmd('ssh', sshOpts(deps)),
        `${sib.path.replace(/\/+$/, '')}/`, `${REMOTE_USER}@${w.ip}:${remote}/`];
      const r = await deps.run('rsync', args);
      if (r.status !== 0) throw new OffloadError(`rsync of sibling ${sib.name} failed (exit ${r.status})\n${(r.stderr || '').trim()}`);
    } finally {
      try { fs.unlinkSync(listFile); } catch { /* best effort */ }
    }
    done.push(sib.name);
  }
  return done;
}

// One node_modules per distinct lockfile (+ node major), hard-linked into each synced worktree: dozens of worktrees
// at ~2G each filled the worker's disk twice on 2026-10-15. npm ci runs only on a cache miss and then fills the
// cache atomically (tmp + rename, so a racing run never sees a half-copied entry).
export const NM_CACHE_DIR = `${REMOTE_ROOT}/.nm-cache`;
// Native addons the suites load. A cache entry missing one's compiled .node is poisoned (2026-11-14, w2): every
// worktree hard-linked to it failed "Could not locate the bindings file", so neither fill nor link such an entry.
export const NATIVE_ADDONS = ['better-sqlite3'];
// puppeteer's postinstall downloads Chrome into the worker-wide ~/.cache/puppeteer. Concurrent installs from several
// sessions raced there and one died half-written: every later fresh npm ci then failed ('the browser folder exists but
// the executable is missing') and no session could run tests (w3, 2026-11-28). Tests need that browser only with
// --browser, so a plain run skips the download; a --browser run removes a half-written browser folder and installs
// under one worker-wide lock, so two downloads never overlap.
const PUPPETEER_LOCK = '$HOME/.cache/.offload-puppeteer.lock';
export function depsInstallScript(dirPath, cacheRoot, key, { browser = false } = {}) {
  const c = `${cacheRoot}/${key}`;
  const npmCi = browser ? `flock ${PUPPETEER_LOCK} npm ci --no-audit --no-fund` : 'npm ci --no-audit --no-fund';
  return [
    'set -e',
    ...(browser ? [
      'mkdir -p "$HOME/.cache"',
      `exec 9>${PUPPETEER_LOCK}`,
      'flock 9',
      'for b in "$HOME"/.cache/puppeteer/chrome/*/; do [ -d "$b" ] || continue; [ -x "$b/chrome-linux64/chrome" ] && continue; rm -r -- "$b"; echo "removed a half-written puppeteer browser: $b"; done',
      'flock -u 9',
    ] : ['export PUPPETEER_SKIP_DOWNLOAD=1 PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1']),
    `cd ${shq(dirPath)}`,
    `C=${shq(c)}`,
    `NATIVE=${shq(NATIVE_ADDONS.join(' '))}`,
    // prints each addon that is installed under $1/node_modules but has no compiled build/Release/*.node
    'unbuilt() { for p in $NATIVE; do d="$1/node_modules/$p"; [ -f "$d/binding.gyp" ] || continue; ls "$d"/build/Release/*.node >/dev/null 2>&1 || echo "$p"; done; }',
    'if [ -d "$C/node_modules" ] && [ -n "$(unbuilt "$C")" ]; then echo "NM_CACHE_POISONED $C: $(unbuilt "$C") has no build, dropping it"; rm -rf "$C"; fi',
    'if [ -d "$C/node_modules" ]; then',
    '  rm -rf node_modules; cp -al "$C/node_modules" node_modules; touch "$C"; echo NM_CACHE_HIT',
    'else',
    `  ${npmCi}`,
    '  for p in $(unbuilt .); do npm rebuild "$p"; done',
    '  u=$(unbuilt .); if [ -n "$u" ]; then echo "native addon not built after npm ci + npm rebuild: $u (not caching)" >&2; exit 1; fi',
    `  mkdir -p ${shq(cacheRoot)}; T="$C.tmp.$$"; rm -rf "$T"; mkdir -p "$T"`,
    '  if cp -al node_modules "$T/node_modules" && mv -T "$T" "$C" 2>/dev/null; then echo NM_CACHE_FILLED; else rm -rf "$T"; echo NM_CACHE_SKIPPED; fi',
    'fi',
  ].join('\n');
}

/** package.json dirs that also have a package-lock.json, up to depth 3, relative to root ('.' for root). */
export function findLockDirs(deps, root, maxDepth = 3) {
  const out = [];
  const skip = new Set(['node_modules', '.git', 'dist', 'coverage']);
  const walk = (rel, depth) => {
    const abs = path.join(root, rel);
    if (deps.fs.existsSync(path.join(abs, 'package.json')) && deps.fs.existsSync(path.join(abs, 'package-lock.json'))) out.push(rel || '.');
    if (depth >= maxDepth) return;
    let ents = [];
    try { ents = deps.fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of ents) if (e.isDirectory() && !skip.has(e.name) && !e.name.startsWith('.')) walk(path.join(rel, e.name), depth + 1);
  };
  walk('', 0);
  return out;
}

export const hashFile = (deps, f) => crypto.createHash('sha256').update(deps.fs.readFileSync(f)).digest('hex');

/** npm ci only where package-lock.json changed since the last sync, or node_modules is missing remotely. */
export async function installDeps(deps, w, dir, remote, { fresh = false, browser = false } = {}) {
  const dirs = findLockDirs(deps, dir);
  if (!dirs.length) return [];
  const st = loadState(deps);
  const rec = (st.dirs ||= {})[dir] ||= { remote, hashes: {} };
  const hashes = rec.hashes ||= {};
  const probe = dirs.map((d) => `[ -d ${shq(`${remote}/${d}/node_modules`)} ] || echo ${shq(d)}`).join('; ');
  const pr = await ssh(deps, w.ip, probe);
  const missing = new Set(String(pr.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean));
  const ran = [];
  for (const d of dirs) {
    const h = hashFile(deps, path.join(dir, d, 'package-lock.json'));
    if (!fresh && hashes[d] === h && !missing.has(d)) continue;
    deps.log(`npm ci in ${d}`);
    const major = String(deps.nodeVersion || '').replace(/^v/, '').split('.')[0] || 'x';
    const key = `${String(h).replace(/[^a-f0-9]/gi, '').slice(0, 32)}-node${major}`;
    const r = await ssh(deps, w.ip, `bash -c ${shq(depsInstallScript(`${remote}/${d}`, NM_CACHE_DIR, key, { browser }))}`);
    if (r.status !== 0) throw new OffloadError(`npm ci failed in ${d} (exit ${r.status}): ${r.cmdline}\n${(r.stderr || r.stdout || '').trim().split('\n').slice(-15).join('\n')}`);
    hashes[d] = h; ran.push(d);
    saveState(deps, st);   // persist per dir so an interrupted install resumes
  }
  rec.remote = remote; rec.synced_at = new Date(deps.now()).toISOString();
  saveState(deps, st);
  return ran;
}

// Pool default timeouts (SITE-CLI ruling 2026-10-16, policy rule C: fix the harness, never an assertion). On a
// shared pool worker vitest's 5 s test / 10 s hook defaults turned ~55 slow-but-green collector tests red per run.
// A vitest command gets 30 s defaults unless the caller set its own; per-test timeouts still win, no assertion moves.
const POOL_VITEST_TIMEOUTS = [['--testTimeout', '30000'], ['--hookTimeout', '30000']];
export function withPoolTimeouts(command) {
  if (!command.some((a) => /(^|\/)vitest(\.m?js)?$/.test(String(a)))) return command;
  const add = POOL_VITEST_TIMEOUTS.filter(([flag]) => !command.some((a) => String(a) === flag || String(a).startsWith(`${flag}=`)))
    .map(([flag, ms]) => `${flag}=${ms}`);
  return [...command, ...add];
}

/** Sibling syncs under the worker-wide sibling lock, so two runs of different dirs never write the shared path at once. */
async function syncSiblingsLocked(deps, w, root, runId) {
  if (!readSiblings(root, deps.home).length) return [];
  const lk = await ssh(deps, w.ip, `bash -c ${shq(lockScript(SIBLING_LOCK_DIR, runId, { staleMin: SIBLING_LOCK_STALE_MIN, maxWaitSec: SIBLING_LOCK_MAX_WAIT_SEC, what: 'another offload run syncing sibling repos' }))}`);
  if (lk.status !== 0) throw new OffloadError(`could not take the sibling lock ${SIBLING_LOCK_DIR} on the worker: ${lk.cmdline}\n${(lk.stderr || '').trim()}`);
  if ((lk.stdout || '').trim()) deps.log(lk.stdout.trim());
  try {
    return await syncSiblings(deps, w, root, runId);
  } finally {
    try { await ssh(deps, w.ip, `bash -c ${shq(unlockScript(SIBLING_LOCK_DIR, runId))}`); } catch { /* best effort */ }
  }
}

/** Full flow. Returns the remote command's exit code. */
export async function runOffload(deps, { dir, cwd, command, fresh, cores, memoryGb, diskGb, docker = false, browser = false, go = false, busyWaitS }) {
  if (!command?.length) throw new OffloadError('no command given: quox offload [options] -- <command...>');
  const root = path.resolve(dir);
  const maxWaitS = busyWaitSeconds(busyWaitS, deps.env);
  const w = await ensureWorker(deps, { cores, memoryGb, diskGb, fresh });
  deps.log(w.reused ? `reusing worker VM ${w.vmid}` : `leased worker VM ${w.vmid}`);
  // probe the load on the current IP before any handshake-heavy step, so a saturated worker is waited on, not piled on
  await refreshIp(deps, w);
  await waitForWorker(deps, {
    name: deps.worker || `vm ${w.vmid}`, maxWaitS, factor: deps.busyLoadFactor ?? BUSY_LOAD_FACTOR,
    probe: () => ssh(deps, w.ip, LOAD_PROBE_CMD),
  });
  await connect(deps, w);
  await ensureTooling(deps, w, { docker, browser, go });
  const runId = crypto.randomBytes(4).toString('hex');
  const name = remoteDirName(root);
  const lockDir = `${LOCK_ROOT}/${name}`;
  deps.log(`taking the offload lock for ${name} (waits while another run of this dir holds it)`);
  let lk = await ssh(deps, w.ip, `bash -c ${shq(lockScript(lockDir, runId))}`);
  if (lk.status === LOCK_UNWRITABLE_EXIT) {
    // the worker cannot write (usually a full disk): the idle prune, which normally runs inside the sync, frees space
    deps.log(`the worker cannot write the offload lock (${(lk.stderr || '').trim().replace(/^OFFLOAD_LOCK_UNWRITABLE: /, '')}); pruning idle synced dirs and retrying once`);
    const pr = await ssh(deps, w.ip, `bash -c ${shq(pruneScript(REMOTE_ROOT, name))}`);
    if (pr.status !== 0) deps.log(`the prune failed too (exit ${pr.status})`);
    lk = await ssh(deps, w.ip, `bash -c ${shq(lockScript(lockDir, runId))}`);
    if (lk.status === LOCK_UNWRITABLE_EXIT) {
      throw new OffloadError(`the worker cannot write: ${(lk.stderr || '').trim().replace(/^OFFLOAD_LOCK_UNWRITABLE: /, '')}. The idle prune did not free enough; the worker needs space (a bigger disk on its next lease: quox offload --fresh --disk-gb <n>)`);
    }
  }
  if (lk.status !== 0) throw new OffloadError(`could not take the offload lock ${lockDir} on the worker: ${lk.cmdline}\n${(lk.stderr || '').trim()}`);
  if ((lk.stdout || '').trim()) deps.log(lk.stdout.trim());
  const hold = deps.hold ? deps.hold('ssh', sshArgs(deps, w.ip, [], `bash -c ${shq(holdScript(lockDir, runId, LOCK_HOLD_SEC, deps.isTTY ? null : runPidFile(runId)))}`)) : null;
  try {
    const out = await runLocked(deps, w, { root, cwd, command, fresh, docker, browser, go, lockDir, runId });
    // the hold died before we stopped it: the lock may have aged out and been taken mid-run, so the result is suspect
    if (hold?.lost?.()) throw new OffloadError(`lost the offload lock ${lockDir} during the run (its hold ssh exited early); another run may have synced over this one, so rerun it`);
    return out;
  } finally {
    try { hold?.stop(); } catch { /* best effort */ }
    try { await ssh(deps, w.ip, `bash -c ${shq(unlockScript(lockDir, runId))}`); } catch { /* best effort */ }
    // drop this run's sibling stamps only (never another run's), so the prune may reclaim siblings nobody uses
    try { if (readSiblings(root, deps.home).length) await ssh(deps, w.ip, `rm -f ${shq(SIBLING_BUSY_ROOT)}/*/${runId}`); } catch { /* best effort */ }
  }
}

async function runLocked(deps, w, { root, cwd, command, fresh, docker, browser, go, lockDir, runId }) {
  const sibs = await syncSiblingsLocked(deps, w, root, runId);
  if (sibs.length) deps.log(`synced sibling repos: ${sibs.join(', ')}`);
  const remote = await syncDir(deps, w, root);
  await installDeps(deps, w, root, remote, { fresh, browser });
  if (browser) {
    const r = await ssh(deps, w.ip, `bash -c ${shq(browserInstallScript(remote))}`);
    if (r.status !== 0) throw new OffloadError(`browser install failed (exit ${r.status}): ${r.cmdline}\n${((r.stdout || '') + (r.stderr || '')).trim()}`);
    if ((r.stdout || '').trim()) deps.log(r.stdout.trim());
  }
  if (docker) {
    const r = await ssh(deps, w.ip, `bash -c ${shq(sandboxImagesScript(remote))}`);
    if (r.status !== 0) throw new OffloadError(`sandbox image build failed (exit ${r.status}): ${r.cmdline}\n${((r.stdout || '') + (r.stderr || '')).trim()}`);
    if ((r.stdout || '').trim()) deps.log(r.stdout.trim());
  }
  const rel = path.relative(root, path.resolve(cwd || root));
  const workdir = rel && !rel.startsWith('..') ? `${remote}/${rel}` : remote;
  // No TMPDIR override: any non-default TMPDIR turned 6 CLI test files red on the worker (2026-11-16, quox#1849 follow-up)
  const hasGo = go || setupFlags(String(loadState(deps).worker?.setup || '')).has('go');
  const envPrefix = goPathPrefix(hasGo) + (deps.env.FORCE_COLOR ? `FORCE_COLOR=${shq(deps.env.FORCE_COLOR)} ` : '');
  const user = withPoolTimeouts(command).map(shq).join(' ');
  const tty = !!deps.isTTY;
  let remoteCmd; let pidFile = null;
  if (tty) {
    remoteCmd = `cd ${shq(workdir)} || exit 1; ${heartbeatSnippet(lockDir, 60, runId)} ${envPrefix}${user}`;
  } else {
    pidFile = runPidFile(runId);
    // setsid makes the command its own process group (pgid = pid) so Ctrl-C can kill the whole group.
    remoteCmd = `cd ${shq(workdir)} && exec setsid -w bash -c ${shq(`echo $$ > ${pidFile}; ${heartbeatSnippet(lockDir, 60, runId)} ${envPrefix}exec "$@"`)} _ ${user}`;
  }
  const args = sshArgs(deps, w.ip, tty ? ['-t'] : [], remoteCmd);
  const off = deps.onSigint(async () => {
    if (pidFile) await ssh(deps, w.ip, `kill -INT -- -$(cat ${pidFile}) 2>/dev/null; true`);
  });
  try {
    return await deps.runLive('ssh', args);
  } finally {
    off();
    try { await ssh(deps, w.ip, `rm -f ${pidFile ? `${pidFile} ` : ''}${shq(`${remote}/.offload-busy`)}`); } catch { /* best effort */ }
  }
}

export async function releaseWorker(deps) {
  const st = loadState(deps);
  if (!st.worker) return null;
  const vmid = st.worker.vmid;
  await poolDone(deps.rest, vmid);
  delete st.worker; st.dirs = {};
  saveState(deps, st);
  return vmid;
}

export async function workerStatus(deps) {
  const st = loadState(deps);
  if (!st.worker) return { worker: null };
  let live = null;
  try { live = vmOf(await poolStatus(deps.rest), st.worker.vmid); } catch { /* report cached */ }
  return {
    worker: {
      vmid: st.worker.vmid, ip: live?.ip || st.worker.ip, state: live?.state || 'unknown',
      lessee: st.worker.lessee, lease_expires_at: live?.lease_expires_at || st.worker.expires,
    },
    dirs: Object.entries(st.dirs || {}).map(([local, r]) => ({ local, remote: r.remote, synced_at: r.synced_at || null })),
  };
}

// 2026-11-07: three worker leases expired overnight with no warning and the nightly suite died on the human-lease
// error. Every offload command now warns inside this window, and status/leases list every configured worker.
export const LEASE_WARN_H = 12;
const STATE_FILE_RE = /^offload(?:-([a-z0-9][a-z0-9-]{0,31}))?\.json$/;

/** Configured workers from the state files: '' is the shared default, then named ones sorted. */
export function listWorkerNames(deps) {
  let files = [];
  try { files = deps.fs.readdirSync(configDir(deps.home)); } catch { return []; }
  const names = [];
  for (const f of files) {
    const m = STATE_FILE_RE.exec(f);
    if (m) names.push(m[1] || '');
  }
  return names.sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
}

/** Lease state for an expiry timestamp: EXPIRED, EXPIRING (within LEASE_WARN_H), OK, or UNKNOWN. */
export function leaseInfo(expiresAt, now) {
  const t = expiresAt ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(t)) return { lease: 'UNKNOWN', hours_left: null };
  const hours = Math.round(((t - now) / 3600000) * 10) / 10;
  if (t <= now) return { lease: 'EXPIRED', hours_left: hours };
  return { lease: hours <= LEASE_WARN_H ? 'EXPIRING' : 'OK', hours_left: hours };
}

/** What a HUMAN runs to renew: there is no lease-extend verb, so lease a fresh worker (the old one is released after). */
export function renewCommand(name) {
  return `quox -p <human-profile> offload --fresh${name ? ` --worker ${name}` : ''} -- true`;
}

const fmtLeft = (h) => (Math.abs(h) < 1 ? `${Math.round(Math.abs(h) * 60)}m` : `${Math.round(Math.abs(h))}h`);
export function describeLease(l) {
  if (l.lease === 'EXPIRED') return l.hours_left == null ? 'EXPIRED (the pool no longer holds it)' : `EXPIRED ${fmtLeft(l.hours_left)} ago`;
  if (l.lease === 'EXPIRING' || l.lease === 'OK') return `${l.lease}, expires in ${fmtLeft(l.hours_left)}`;
  return l.lease;
}

function leaseEntry(name, st, live, now) {
  const base = { worker: name || 'default', vmid: null, ip: null, lessee: null, pool_state: null, lease_expires_at: null, lease: 'NONE', hours_left: null, renew: null };
  if (!st.worker) return base;
  const expires = live?.lease_expires_at || st.worker.expires || null;
  let info = leaseInfo(expires, now);
  const pool = live === undefined ? 'unknown' : live ? live.state : 'missing';
  // The pool is the truth when it answered: a VM it no longer holds (or holds for someone else) is gone.
  if (live === null || (live && (live.state !== 'leased' || (st.worker.lessee && live.lessee && live.lessee !== st.worker.lessee)))) {
    info = { lease: 'EXPIRED', hours_left: info.lease === 'EXPIRED' ? info.hours_left : null };
  }
  return {
    ...base, vmid: st.worker.vmid, ip: live?.ip || st.worker.ip || null, lessee: st.worker.lessee || null,
    pool_state: pool, lease_expires_at: expires, ...info,
    renew: info.lease === 'EXPIRED' || info.lease === 'EXPIRING' ? renewCommand(name) : null,
  };
}

/**
 * Every configured worker's lease. `live: true` asks the pool once (a failure is reported, the cached expiry is
 * used); `live: false` reads only the local state files (the pre-run warning must not add a pool call).
 * Read-only: never leases, renews or releases.
 */
export async function allLeases(deps, { live = true } = {}) {
  const now = deps.now();
  let pool = null; let poolErr = null;
  if (live) {
    try { pool = await poolStatus(deps.rest); } catch (e) { poolErr = String(e?.message || e); }
  }
  const leases = listWorkerNames(deps).map((name) => {
    const st = loadState({ ...deps, worker: name || undefined });
    const v = pool && st.worker ? vmOf(pool, st.worker.vmid) : undefined;
    return leaseEntry(name, st, v, now);
  });
  return {
    checked_at: new Date(now).toISOString(), warn_within_h: LEASE_WARN_H, source: pool ? 'pool' : 'cache',
    ...(poolErr ? { pool_error: poolErr } : {}),
    any_attention: leases.some((l) => l.renew), leases,
  };
}

/** One line per expired or expiring lease, naming the command a human runs. */
export function leaseWarnings(report) {
  return report.leases.filter((l) => l.renew).map((l) => `warning: worker ${l.worker} (vm ${l.vmid}) lease ${l.lease === 'EXPIRED' ? describeLease(l) : `expires in ${fmtLeft(l.hours_left)} (${l.lease_expires_at})`}; leasing needs a human, who renews it with: ${l.renew}`);
}

/** Real side effects. */
export function realDeps({ rest, env = process.env, log = (m) => process.stderr.write(`offload: ${m}\n`) }) {
  return {
    rest, env, log, fs, home: os.homedir(), nodeVersion: process.version, isTTY: !!process.stdout.isTTY,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    run: (cmd, args) => new Promise((resolve) => {
      const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
      p.on('error', (e) => resolve({ status: 127, stdout, stderr: `${stderr}${e.message}` }));
      p.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
    }),
    hold: (cmd, args) => {
      const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('error', () => {});
      p.stdin.on('error', () => {});
      let stopped = false; let exited = false;
      p.on('exit', () => { exited = true; });
      return { stop: () => { stopped = true; p.stdin.end(); setTimeout(() => p.kill(), 5000).unref(); }, lost: () => exited && !stopped };
    },
    runLive: (cmd, args) => new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { stdio: 'inherit' });
      p.on('error', (e) => reject(new OffloadError(`${cmd} failed to start: ${e.message}`)));
      p.on('close', (code, sig) => resolve(code ?? (sig ? 128 : 1)));
    }),
    onSigint: (fn) => {
      const h = () => { Promise.resolve(fn()).catch(() => {}); };
      process.on('SIGINT', h);
      return () => process.off('SIGINT', h);
    },
  };
}

export function gitToplevel(cwd) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : cwd;
}

// #1485: the git repo root for cwd, or null when cwd is not inside a repo.
// Unlike gitToplevel (which falls back to cwd), this reports the no-repo case
// so resolveSyncDir can refuse rather than sync an unbounded tree.
export function gitRepoRoot(cwd, { run = (c, a, o) => spawnSync(c, a, o) } = {}) {
  const r = run('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

// #1485: resolve the ONE directory offload rsyncs to the shared worker, and
// refuse an unbounded one. `quox offload` from a non-repo dir used to fall
// back to cwd, so running it from the home directory rsynced all ~29G of $HOME
// (including a live token file) onto the worker and filled its disk. The sync
// must be a bounded git repo root, never $HOME and never an ancestor of it.
export function resolveSyncDir(cwd, optionDir, { home = os.homedir(), repoRoot = gitRepoRoot } = {}) {
  const h = path.resolve(home);
  const guardHome = (dir, what) => {
    if (dir === h) {
      throw new OffloadError(`offload refuses to sync your home directory (${dir}). cd into a project repo, or pass --dir <repo-root>.`);
    }
    if (h === dir || h.startsWith(dir + path.sep) || dir === path.parse(dir).root) {
      throw new OffloadError(`offload refuses to sync ${what} (${dir}): it contains your home directory, so the whole tree would be copied to the shared worker. Pass --dir <repo-root>.`);
    }
  };
  if (optionDir) {
    const d = path.resolve(optionDir);
    guardHome(d, 'the --dir path');
    return d;
  }
  const root = repoRoot(cwd);
  if (!root) {
    throw new OffloadError(`offload must run from inside a git repository (cwd ${cwd} is not one). cd into a repo, or pass --dir <repo-root>. Refusing so your whole home directory is not synced to the shared worker.`);
  }
  const d = path.resolve(root);
  guardHome(d, 'the resolved repo root');
  return d;
}
