/**
 * `quox fairness` — the Fair Testing ledger for a second reviewer (ARBITER rung 2).
 *
 * WHY. A loosened test change (a check removed, an accepted answer widened)
 * must not count until an identity other than its author reviews it
 * (docs/matrix/TEST_FAIRNESS_POLICY.md). A reviewer, person or agent, needs
 * three things from the terminal: what is waiting (`queue`), what exactly
 * changed, in all three places a case keeps guards (checks, steps,
 * resume.steps) (`show`), and whether a plausible bad reply now slips through
 * (`try`: judge one reply against the old AND the new checks; exit 3 when the
 * new checks pass a reply the old ones failed).
 *
 * ONE ENGINE. This is a thin wrapper over scripts/matrix/fairness.mjs in a
 * quox-dashboard checkout, the same shape as `quox done` over DoneEngine. The
 * ledger and the check evaluator already exist there (ledger.mjs, engine.mjs);
 * a second implementation in the CLI is how two judges of the same check
 * drift apart, which is the failure this ledger exists to catch.
 *
 * READ ONLY. Nothing here writes a request, a decision, an evidence line or a
 * git ref. Signing a decision comes later (no `decide` verb yet).
 *
 * CHECKOUT RESOLUTION, in order: --repo <path>, QUOX_MATRIX_REPO, the git
 * toplevel of the cwd when it carries scripts/matrix/fairness.mjs. None:
 * a clear message and exit 2 ("cannot tell", as `quox done` does).
 *
 * EXIT CODES pass through from the script unchanged:
 *   0  ok          1  usage or not found
 *   2  incomplete  (try could not judge a side without --truth / --tools)
 *   3  LOOSER      (try: the reply passes the new checks and failed the old)
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SCRIPT = path.join('scripts', 'matrix', 'fairness.mjs');
export const MISSING_REPO_MESSAGE = 'quox fairness needs a quox-dashboard checkout: pass --repo or set QUOX_MATRIX_REPO\n';

function defaultGitToplevel(cwd) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  return r.status === 0 ? String(r.stdout || '').trim() || null : null;
}

/** The checkout to run the script in, or null. Exported so the order is testable with injected fs/env/git. */
export function resolveMatrixRepo({ repo, env = process.env, cwd = process.cwd(), existsSync = fs.existsSync, gitToplevel = defaultGitToplevel } = {}) {
  if (repo) return path.resolve(repo);
  if (env.QUOX_MATRIX_REPO) return path.resolve(env.QUOX_MATRIX_REPO);
  const top = gitToplevel(cwd);
  if (top && existsSync(path.join(top, SCRIPT))) return top;
  return null;
}

export function registerFairnessCommands(program, ctx = {}) {
  const env = ctx.env || process.env;
  const spawn = ctx.spawnSync || spawnSync;
  const existsSync = ctx.existsSync || fs.existsSync;
  const gitToplevel = ctx.gitToplevel || defaultGitToplevel;
  const cwd = () => ctx.cwd || process.cwd();

  function run(cmd, args) {
    const o = cmd.optsWithGlobals ? cmd.optsWithGlobals() : cmd.opts();
    const repo = resolveMatrixRepo({ repo: o.repo, env, cwd: cwd(), existsSync, gitToplevel });
    if (!repo) {
      process.stderr.write(MISSING_REPO_MESSAGE);
      return 2;
    }
    const script = path.join(repo, SCRIPT);
    if (!existsSync(script)) {
      process.stderr.write(`quox fairness: ${script} not found; ${MISSING_REPO_MESSAGE}`);
      return 2;
    }
    const full = [...args];
    if (o.days) full.push('--days', String(o.days));
    if (o.ref) full.push('--ref', String(o.ref));
    if (o.json || o.output === 'json') full.push('--json');
    const r = spawn(process.execPath, [script, ...full], { cwd: repo, stdio: 'inherit' });
    if (r.error) {
      process.stderr.write(`quox fairness: the engine failed to run: ${r.error.message}\n`);
      return 2;
    }
    return r.status ?? 2;
  }

  const fairness = program
    .command('fairness')
    .description('Fair Testing ledger for a second reviewer: queue, show and try loosened test changes (read only)');

  const common = (c) => c
    .option('--repo <path>', 'quox-dashboard checkout to read (default: QUOX_MATRIX_REPO, else the git checkout you are in)')
    .option('--days <n>', 'how far back to look (default 30)')
    .option('--ref <ref>', 'suites ref to read (default origin/main)')
    .option('--json', 'machine-readable output');

  common(fairness
    .command('queue')
    .description('Loosened changes and proposals still waiting on a second reviewer'))
    .action((options, cmd) => { process.exitCode = run(cmd, ['queue']); });

  common(fairness
    .command('show <target>')
    .description('One change (change id or domain/case): plain request, status, decision, history, original vs new checks, steps and resume.steps'))
    .action((target, options, cmd) => { process.exitCode = run(cmd, ['show', target]); });

  common(fairness
    .command('try <target>')
    .description('Judge a hypothetical reply against the old and new checks; exit 3 LOOSER when only the new ones pass it, 2 incomplete')
    .requiredOption('--reply <text>', 'the reply to judge')
    .option('--truth <file>', 'truth JSON, so truth checks are judged instead of needs_truth')
    .option('--tools <file>', 'tool calls JSON ([{ tool, status }]), so tool checks are judged instead of needs_tools'))
    .action((target, options, cmd) => {
      const args = ['try', target, '--reply', options.reply];
      if (options.truth) args.push('--truth', path.resolve(options.truth));
      if (options.tools) args.push('--tools', path.resolve(options.tools));
      process.exitCode = run(cmd, args);
    });

  return fairness;
}

export default registerFairnessCommands;
