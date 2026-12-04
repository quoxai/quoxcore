/**
 * Connect this machine to a QuoxCORE server: the one implementation behind the TUI's `/connect server <url>` and
 * the CLI's `quox connect <url>` (ONBOARD-P1).
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { probeQuoxCore, probeMessage } from './probe.js';
import { clearJourney } from './journey.js';
import { defaultInstallDir } from './installRunner.js';
import { isTrustFixable, readPeerChain, untrustableReason, certCard, storeProfileCert, removeProfileCert, fetchTrusting } from '../../core/profileTrust.js';
import * as T from './copy.js';

/**
 * H5: run the sign-in child so it can NEVER outlive this process. Resolves { status, signal } like spawnSync.
 * The child is killed on every way out: this process receiving SIGTERM/SIGHUP (cancel from a script or chat),
 * SIGINT (forwarded; in a terminal the child also gets it from the foreground group), an exit of this process,
 * a spawn error, and a final belt-and-braces kill once settled. Listeners are always removed.
 * opts.input: text written to the child's stdin (the password for --password-stdin), then stdin is closed.
 */
export function runSignInChild(exe, args, { input = null, env = null, spawnFn = nodeSpawn, proc = process } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    const kill = (sig = 'SIGTERM') => { try { if (child && child.exitCode == null && child.signalCode == null) child.kill(sig); } catch { /* already gone */ } };
    const handlers = {};
    const finish = (r) => {
      if (settled) return;
      settled = true;
      for (const [ev, h] of Object.entries(handlers)) proc.removeListener(ev, h);
      kill('SIGTERM');
      resolve(r);
    };
    // The parent must live through Ctrl-C to restore the profile, so SIGINT is held and forwarded, not fatal.
    // A child sitting at a prompt may ignore a lone SIGINT (only a terminal's group Ctrl-C reaches it reliably):
    // after a short grace, end it and settle as cancelled so connect exits 130 with nothing saved.
    handlers.SIGINT = () => {
      kill('SIGINT');
      const t = setTimeout(() => { if (!settled) { kill('SIGTERM'); finish({ status: null, signal: 'SIGINT' }); } }, 1500);
      t.unref?.();
    };
    handlers.SIGTERM = () => { kill('SIGTERM'); finish({ status: null, signal: 'SIGTERM' }); };
    handlers.SIGHUP = () => { kill('SIGTERM'); finish({ status: null, signal: 'SIGHUP' }); };
    handlers.exit = () => kill('SIGKILL');
    for (const [ev, h] of Object.entries(handlers)) proc.on(ev, h);
    try {
      child = spawnFn(exe, args, { stdio: [input == null ? 'inherit' : 'pipe', 'inherit', 'inherit'], ...(env ? { env } : {}) });
    } catch (e) { return finish({ status: null, signal: null, error: e }); }
    child.on('error', (error) => finish({ status: null, signal: null, error }));
    child.on('close', (status, signal) => finish({ status, signal }));
    if (input != null && child.stdin) {
      child.stdin.on('error', () => { /* child closed stdin early: its exit tells the story */ });
      child.stdin.end(`${input}\n`);
    }
  });
}

const QUOX_BIN = fileURLToPath(new URL('../../../bin/quox.js', import.meta.url));

/**
 * /connect server <url>: check the URL is a real QuoxCORE (#1101), point a profile at it and run the existing
 * login. Any outcome but a completed sign-in (failure, Ctrl-C at Email or Password) puts the previous profile
 * state and the last-good config.json.bak back, so no half-saved profile is left behind.
 *
 * ONBOARD-P1:
 *   profile  a NAMED profile to create or update (the sign-in then runs as `quox -p <profile> login`). Without
 *            it the active profile is pointed at the URL, as before.
 *   trust    async (card) => boolean. When the server answers with its own untrusted certificate, the certificate
 *            is read and shown; if trust() says yes it is stored ON THAT PROFILE (never the global environment,
 *            never with TLS checks off). Without trust() the old message is printed and nothing is saved.
 */
export async function connectServer(url, {
  demo = false, spawn = (exe, a, o) => runSignInChild(exe, a, o), out = (s) => process.stdout.write(s),
  probe = probeQuoxCore, loadConfigImpl = null, bakFile = join(homedir(), '.config', 'quox', 'config.json.bak'),
  localCertPath = join(defaultInstallDir(), 'quox', 'ssl', 'quox.crt'), // the guided install's own certificate, if this is the server
  profile = null, trust = null, email = null, password = null,
  readChain = readPeerChain, storeCert = storeProfileCert, removeCert = removeProfileCert, trustingFetch = fetchTrusting
} = {}) {
  if (demo) { out(`${T.connectHandoff(url)}\n(demo: not connecting)\n`); return { action: 'exit' }; }
  const load = loadConfigImpl || (await import('../../core/config.js')).loadConfig;
  const config = load();
  const name = profile || config.getActiveProfileName?.() || null;
  let p = await probe(url);
  let trusted = null; // { file } once this run stored a certificate for the profile
  const hadCert = profile ? Boolean(config.getProfile?.(profile)?.caCert) : false;
  if (!p?.ok && p?.kind === 'tls' && isTrustFixable(p.code) && typeof trust === 'function') {
    const r = await trustServerCert(url, name, { readChain, storeCert, removeCert, trustingFetch, probe, trust, out });
    if (!r.ok) return { action: 'connect-failed' };
    trusted = { file: r.file };
    p = { ok: true };
  }
  if (!p?.ok) { out(`${probeMessage(url, p, { localCert: existsSync(localCertPath) ? localCertPath : null })}\n`); return { action: 'connect-failed' }; }
  const snapshot = profile ? JSON.parse(JSON.stringify(config.getProfile?.(profile) ?? null)) : null;
  const prev = profile ? null : (config.getActiveProfile()?.url || null);
  const prevCert = profile ? null : (config.getActiveProfile()?.caCert || null);
  let bak = null;
  try { bak = readFileSync(bakFile); } catch { /* no backup yet */ }
  if (profile) config.upsertProfile(profile, { url, ...(trusted ? { caCert: trusted.file } : {}) });
  else {
    config.setProfileConnection({ url });
    if (trusted) { const ap = config.getActiveProfile(); ap.caCert = trusted.file; config.save(); }
  }
  out(`${T.connectHandoff(url)}\n`);
  // H1: --email/--password-stdin make the sign-in non-interactive; the password goes to the child's stdin, never argv.
  const loginArgs = [...(profile ? ['-p', profile, 'login'] : ['login']), ...(email ? ['--email', email] : []), ...(email && password ? ['--password-stdin'] : [])];
  // H5: runSignInChild kills the child on every exit path (the default spawn); a spawn override may return sync or async.
  // Ctrl-C reaches the whole foreground group: the login child handles it, the parent must live to restore.
  const hold = () => {};
  process.on('SIGINT', hold);
  // TRUST-LAYER: the sign-in child must trust the certificate this profile holds. Its own start-up re-run
  // (reexecWithProfileTrust) steps aside when the user already set NODE_EXTRA_CA_CERTS for something else, which
  // left the just-pinned certificate untrusted and the login refused. The child only talks to this profile's
  // server, so hand it exactly this profile's certificate (marked as ours, so the child does not re-run again).
  // TLS verification stays on: this only names which certificate to trust.
  const caFile = trusted?.file || (profile ? config.getProfile?.(profile)?.caCert : config.getActiveProfile?.()?.caCert) || null;
  const childEnv = caFile && existsSync(caFile) ? { ...process.env, NODE_EXTRA_CA_CERTS: caFile, QUOX_PROFILE_TRUST_APPLIED: caFile } : null;
  let r;
  try { r = await spawn(process.execPath, [QUOX_BIN, ...loginArgs], { stdio: 'inherit', ...(email && password ? { input: password } : {}), ...(childEnv ? { env: childEnv } : {}) }); } finally { process.removeListener('SIGINT', hold); }
  const cfg = load();
  // A named profile must really hold a sign-in: `quox login` exits 0 when its prompt is closed without an answer.
  const signedIn = !profile || Boolean(cfg.getProfile?.(profile)?.auth?.access_token);
  if (r?.status === 0 && signedIn) { clearJourney(); out(`${T.CONNECT_DONE}\n`); return { action: 'connected', profile: name }; }
  if (profile) {
    cfg.restoreProfile(profile, snapshot);
    if (trusted && !hadCert) removeCert(profile);
  } else {
    if (prev) cfg.setProfileConnection({ url: prev });
    else { const prof = cfg.getActiveProfile(); if (prof) { delete prof.url; cfg.save(); } }
    if (trusted) {
      const prof = cfg.getActiveProfile();
      if (prof) { if (prevCert) prof.caCert = prevCert; else delete prof.caCert; cfg.save(); }
      if (!prevCert) removeCert(name);
    }
  }
  if (bak) { try { writeFileSync(bakFile, bak, { mode: 0o600 }); } catch { /* best effort */ } }
  if (r?.status === 130 || r?.signal === 'SIGINT' || r?.signal === 'SIGTERM' || r?.signal === 'SIGHUP') { out(`\x1b[?25h${T.CONNECT_CANCELLED}\n`); return { action: 'connect-cancelled' }; }
  out(`${T.connectFailed(url)}\n`);
  return { action: 'connect-failed' };
}

/**
 * The untrusted-certificate step: read it, refuse what trusting cannot fix, show the card, ask, store it for the
 * profile, then prove the server is a QuoxCORE when that certificate (and only it) is trusted.
 * -> { ok: true, file } | { ok: false }. Prints why on every refusal; stores nothing unless it verified.
 */
async function trustServerCert(url, name, { readChain, storeCert, removeCert, trustingFetch, probe, trust, out }) {
  let peer;
  try { peer = await readChain(url); } catch (e) {
    out(`Could not read the certificate from ${url}: ${e.message}. Nothing was saved.\n`);
    return { ok: false };
  }
  const reason = untrustableReason(peer, peer.host);
  if (reason) { out(`${url} cannot be trusted: ${reason} Nothing was saved.\n`); return { ok: false }; }
  const card = certCard(url, peer);
  out(`${card}\n`);
  const yes = await trust(card, peer);
  if (!yes) { out('Not trusted. Nothing was saved and no password was asked for.\n'); return { ok: false }; }
  const file = storeCert(name, peer);
  const check = await probe(url, { fetchImpl: trustingFetch(peer.chain.map((c) => c.pem).join('')) });
  if (!check?.ok) {
    removeCert(name);
    out(`${url} still did not answer as a QuoxCORE with that certificate trusted (${check?.kind || 'unknown'}${check?.code ? ` ${check.code}` : ''}). The certificate was removed. Nothing was saved.\n`);
    return { ok: false };
  }
  out(`Trusted for profile "${name}" only (stored at ${file}).\n`);
  return { ok: true, file };
}
