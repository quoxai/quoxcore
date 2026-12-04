/**
 * `quox server install`: the existing guided installer behind a CLI verb (ONBOARD-P1).
 *
 * Not a second installer. Preflight (onboarding/preflight.js), the real runner (installRunner.js: get.quox.ai ->
 * setup.sh) and the finisher (finish.js: owner account, sign-in, one-time link) are the same modules the Getting
 * started screen uses; this file only sequences them and turns their events into stage events:
 *
 *   preflight  docker  download  compose-up  health  owner  vault  link
 *
 * The runner's own stages fold in as: fetch + configure + build -> download, start -> compose-up, health -> health.
 * `vault` is skipped here (no AI key is taken on argv); the next step is printed.
 * Nothing is claimed ok that did not answer: health is the runner's own 2xx probe of the auth service.
 */
import { resolve } from 'node:path';
import { QuoxUserError } from '../core/errors.js';
import { confirmInteractive } from '../core/confirm.js';
import { runPreflight, preflightPassed, defaultDeps as preflightDeps } from '../quoxon/onboarding/preflight.js';
import { defaultInstallDir } from '../quoxon/onboarding/installRunner.js';
import { passwordProblem, emailOk } from '../quoxon/onboarding/finish.js';
import { SIGNIN_LINK_WARNING } from '../core/signinLinkWarning.js';

export const INSTALL_STAGES = ['preflight', 'docker', 'download', 'compose-up', 'health', 'owner', 'vault', 'link'];
const FOLD = { fetch: 'download', configure: 'download', build: 'download', start: 'compose-up', health: 'health' };
export const PLAN_STEPS = [
  'check Docker, Compose, git, openssl, disk, RAM and ports (read-only)',
  'download the installer from get.quox.ai and show its SHA256',
  'clone the Quox source into the install directory',
  'write secrets (.env) and a self-signed certificate',
  'download the Quox images',
  'start the services with docker compose up -d',
  'wait until the auth service answers /health with a 2xx',
  'create your owner account and sign in',
  'print a one-time dashboard sign-in link (10 minutes)'
];
const AGAIN = 'quox server install';
const LINK_HOW = 'quox -p <profile> dashboard (mints a fresh one-time sign-in link), or re-run with --print-login-link';

/** The preflight copy is shared with the TUI ("press r"); the CLI/JSON path speaks CLI. */
const cliWords = (t) => String(t == null ? t : t).replace(/,? then press r to check again\.?/gi, ` Then run: ${AGAIN}`).replace(/,? then press r( to try again)?\.?/gi, '.').replace(/\s+\./g, '.').replace(/\.\s*\./g, '.');
/** This verb never installs Docker: the honest offer is a manual one with the doc link. */
const cliRow = (r) => ({
  ...r,
  ...(r.fix ? { fix: cliWords(r.fix) } : {}),
  ...(r.offer === 'install' ? { offer: 'manual' } : {})
});

/** First line of stdin, no trailing newline. */
export async function readPasswordStdin(readStdin) {
  const first = String(await readStdin()).split(/\r?\n/)[0];
  if (!first) throw new QuoxUserError('--password-stdin got an empty first line. Pipe the password in, for example: printf %s "$PW" | quox server install --password-stdin', { exitCode: 2, code: 'empty_password' });
  return first;
}

export async function defaultReadStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function defaultPrompt(message, type) {
  const { default: inquirer } = await import('inquirer');
  const a = await inquirer.prompt([{ type, name: 'v', message, ...(type === 'password' ? { mask: '*' } : {}) }]);
  return a.v;
}

export async function defaultMakeInstall({ dir, env = process.env } = {}) {
  const { realInstall } = await import('../quoxon/onboarding/index.js');
  return realInstall({ env, installDir: dir });
}

/**
 * -> { ok, ... }. Throws QuoxUserError (exit 2) for refusals made before anything changes.
 * opts: { dir, dryRun, yes, email, passwordStdin }; deps: see defaults; emit(event).
 */
export async function runInstallFlow(opts = {}, deps = {}, emit = () => {}) {
  const d = {
    runChecks: runPreflight, makeInstall: defaultMakeInstall, confirm: confirmInteractive,
    isTTY: () => Boolean(process.stdin.isTTY), readStdin: defaultReadStdin,
    promptEmail: () => defaultPrompt('Owner email', 'input'), promptPassword: () => defaultPrompt('Owner password (hidden)', 'password'),
    ...deps
  };
  const { dryRun = false, yes = false, passwordStdin = false } = opts;
  const dir = resolve(opts.dir || defaultInstallDir());
  const printLink = Boolean(opts.printLink);
  const stage = (s, status, extra = {}) => emit({ type: 'stage', stage: s, status, ...extra });
  const fail = (failedStage, error, next, extra = {}) => {
    stage(failedStage, 'fail', { error, next });
    const res = { ok: false, failedStage, error, next, ...extra };
    emit({ type: 'result', ...res });
    return res;
  };

  // ---- refusals first: nothing has been touched --------------------------------------------------------------
  if (!dryRun) {
    if (!yes && !d.isTTY()) throw new QuoxUserError('No terminal to answer y/N here. Read the plan with --dry-run, then re-run with --yes to install.', { exitCode: 2, code: 'no_terminal' });
    if (!d.isTTY() && !passwordStdin) throw new QuoxUserError('No terminal for the owner password prompt. Pipe it in with --password-stdin (the password is never taken as an argument).', { exitCode: 2, code: 'no_terminal' });
  }

  // ---- preflight (read-only, also in a dry run) --------------------------------------------------------------
  stage('preflight', 'running');
  const rows = (await d.runChecks(preflightDeps(), () => {})).map(cliRow);
  const dockerRows = rows.filter(r => r.id === 'docker' || r.id === 'compose');
  const otherRows = rows.filter(r => r.id !== 'docker' && r.id !== 'compose');
  const nextFor = (rs) => rs.filter(r => r.status === 'fail').map(r => `${r.fix || r.body}`).join(' ');
  const bad = rows.filter(r => r.status === 'fail');
  const otherBad = bad.filter(r => r.id !== 'docker' && r.id !== 'compose');
  if (otherBad.length) return fail('preflight', bad.map(r => r.body).join('; '), `${nextFor(bad)} Then run: ${AGAIN}`, { checks: rows });
  stage('preflight', 'ok', { detail: otherRows.map(r => r.body).join('; ') });
  if (bad.length) return fail('docker', bad.map(r => r.body).join('; '), `${nextFor(bad)} Then run: ${AGAIN}`, { checks: rows });
  stage('docker', 'ok', { detail: dockerRows.map(r => r.body).join('; ') });

  if (dryRun) {
    emit({ type: 'plan', dir, installerUrl: 'https://get.quox.ai', checks: rows.map(r => ({ id: r.id, status: r.status, body: r.body })), steps: PLAN_STEPS, changed: 'nothing' });
    const res = { ok: true, dryRun: true };
    emit({ type: 'result', ...res });
    return res;
  }

  // ---- confirm, then collect the owner credentials BEFORE the long install -----------------------------------
  if (!yes && !(await d.confirm(`Install Quox into ${dir} now?`, { flag: '--yes', purpose: 'install' }))) {
    const res = { ok: false, declined: true, error: 'not confirmed', next: `Nothing was changed. Run ${AGAIN} --dry-run to see the plan.` };
    emit({ type: 'result', ...res });
    return res;
  }
  let email = opts.email ? String(opts.email).trim() : null;
  if (!email && d.isTTY()) email = String(await d.promptEmail()).trim();
  if (!emailOk(email)) throw new QuoxUserError('A valid owner email is needed: pass --email <address>.', { exitCode: 2, code: 'bad_email' });
  const password = passwordStdin ? await readPasswordStdin(d.readStdin) : await d.promptPassword();
  const weak = passwordProblem(password);
  if (weak) throw new QuoxUserError(`The owner password is not accepted: ${weak}`, { exitCode: 2, code: 'weak_password' });

  // ---- the install itself (the same runner Getting started uses) ----------------------------------------------
  const { runner, finisher } = await d.makeInstall({ dir });
  const open = {};
  const res = await runner.run({
    onEvent: (e) => {
      if (e.type === 'log') { emit({ type: 'log', line: e.line }); return; }
      if (e.type !== 'stage') return;
      const s = FOLD[e.id]; if (!s) return;
      if (e.status === 'running') { if (!open[s]) { open[s] = true; stage(s, 'running'); } return; }
      if (e.status === 'ok' && (e.id === 'build' || e.id === 'start' || e.id === 'health')) { stage(s, 'ok', e.ms != null ? { ms: e.ms } : {}); open[s] = false; }
    }
  });
  if (!res.ok) {
    const failed = FOLD[res.failedStage] || res.failedStage || 'download';
    if (res.interrupted) return fail(failed, 'interrupted', `Run ${AGAIN} again; finished steps are kept.`);
    const next = [res.cause?.next || res.cause?.fix, res.hint || 'Finished steps are kept.', `Then run: ${AGAIN}`].filter(Boolean).join(' ');
    return fail(failed, res.error || 'the installer failed', next, { logPath: res.logPath, ...(res.dashboardUrl ? { dashboardUrl: res.dashboardUrl } : {}) });
  }

  // ---- owner account, sign-in, vault, link ---------------------------------------------------------------------
  stage('owner', 'running');
  const made = await finisher.createOwner({ email, password });
  if (!made.ok) {
    return fail('owner', made.error || 'the owner account was not created',
      made.existed ? 'An owner already exists on this server. Sign in with: quox login' : `The server is running. Create the owner with: quox setup`, { dashboardUrl: res.dashboardUrl, logPath: res.logPath });
  }
  const signed = await finisher.signIn({ email, password });
  if (!signed.ok) return fail('owner', `owner created, but sign-in failed: ${signed.error}`, 'Sign in with: quox login', { dashboardUrl: res.dashboardUrl, logPath: res.logPath });
  stage('owner', 'ok', { detail: email });
  stage('vault', 'skip', { detail: 'no AI key was given here', next: 'Add one with: quox provider connect' });
  const link = await finisher.loginLink(res.dashboardUrl);
  if (!link.ok) return fail('link', link.error || 'could not create the sign-in link', `Open ${res.dashboardUrl || 'https://localhost:3000'} and sign in with ${email}.`, { dashboardUrl: res.dashboardUrl, logPath: res.logPath });
  stage('link', 'ok', { ttlSeconds: link.ttlSeconds, linkIssued: true, ...(printLink ? {} : { linkHow: LINK_HOW }) });
  const done = { ok: true, dashboardUrl: res.dashboardUrl, link: link.url, warning: SIGNIN_LINK_WARNING, installDir: runner.installDir, logPath: res.logPath };
  const { link: liveLink, warning: _linkWarning, ...safe } = done;
  emit({ type: 'result', ...(printLink ? done : { ...safe, linkIssued: true, linkHow: LINK_HOW }) });
  return done;
}
