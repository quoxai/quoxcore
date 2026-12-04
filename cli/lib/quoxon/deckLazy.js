/**
 * LAZY PATH (QUOXON, 2026-10-29; plan first-run-onboarding-plan.md section 4): /deck on a machine that lacks the
 * quoxdeck extension, or the ALSA headers its native midi dependency builds against, OFFERS one y/N instead of a raw
 * build error. Pure planning plus an injected runner: nothing here touches the machine until the user says y, and
 * sudo is the user's own (the exact command is shown first; no password is ever read, stored or passed).
 */
import { spawnSync } from 'node:child_process';

export const DECK_PKG = 'quoxdeck';
export const ALSA_PKG = 'libasound2-dev';
const SYSTEM = { apt: { cmd: `sudo apt-get install -y ${ALSA_PKG}`, pkg: ALSA_PKG }, dnf: { cmd: 'sudo dnf install -y alsa-lib-devel', pkg: 'alsa-lib-devel' } };
const NPM_CMD = `npm i -g ${DECK_PKG}`;
const ADD_CMD = `quox ext add ${DECK_PKG}`;

const quick = (file, args) => { try { return spawnSync(file, args, { stdio: 'ignore', timeout: 3000 }); } catch { return { status: 1 }; } };
/** Cheap ALSA header check: pkg-config, else the header path. */
export async function defaultHasAlsa() {
  if (quick('pkg-config', ['--exists', 'alsa']).status === 0) return true;
  return ['/usr/include/alsa/asoundlib.h'].some((p) => quick('test', ['-f', p]).status === 0);
}
/** apt or dnf only; anything else is null (we never guess further). */
export async function defaultPackageManager() {
  for (const pm of ['apt-get', 'dnf']) if (quick('sh', ['-c', `command -v ${pm}`]).status === 0) return pm === 'dnf' ? 'dnf' : 'apt';
  return null;
}

/**
 * -> null (nothing to offer) | { text } (no automatic path: say it, show manual commands)
 *    | { question, steps:[{label, cmd, interactive?}], manual:[cmd] }
 */
export async function deckOffer({ platform = process.platform, isInstalled, hasAlsa = defaultHasAlsa, packageManager = defaultPackageManager } = {}) {
  const installed = Boolean(await isInstalled());
  const alsaMissing = platform === 'linux' && !(await hasAlsa());
  if (installed && !alsaMissing) return null;
  const pm = alsaMissing ? await packageManager() : null;
  if (alsaMissing && !pm) {
    return { steps: null, text: `quoxdeck needs the ALSA development headers (${ALSA_PKG} on Debian, alsa-lib-devel on Fedora). This machine has neither apt or dnf, so install them with your own package manager, then run: ${NPM_CMD} && ${ADD_CMD}` };
  }
  const steps = [];
  if (alsaMissing) steps.push({ label: `system package ${SYSTEM[pm].pkg}`, cmd: SYSTEM[pm].cmd, interactive: true });
  steps.push({ label: installed ? 'rebuild the quoxdeck extension' : 'install the quoxdeck extension', cmd: NPM_CMD });
  steps.push({ label: 'list it in quoxon', cmd: ADD_CMD });
  const need = [...(alsaMissing ? [`system package ${SYSTEM[pm].pkg}`] : []), 'the quoxdeck extension'];
  return { steps, manual: steps.map((s) => s.cmd), question: `quoxdeck needs: ${need.join(', then ')}. Install now?` };
}

export const declineText = (o) => `Nothing to turn off. When you want it: ${o.manual.join(' && ')}`;

/** Runs the steps in order via the injected run(step); stops at the first failure; re-runs /deck only on full success. */
export async function runDeckOffer(o, { run, say = () => {}, rerun = async () => {} }) {
  for (const s of o.steps) {
    say(`Running: ${s.cmd}`);
    let r; try { r = await run(s); } catch (e) { r = { code: 1, error: e?.message }; }
    if (r?.code !== 0) { say(`Stopped at: ${s.cmd} (${r?.error || `exit ${r?.code ?? 'unknown'}`}). Nothing after it ran. To finish by hand: ${o.manual.slice(o.steps.indexOf(s)).join(' && ')}`, 'warn'); return { ok: false, failed: s.cmd }; }
  }
  await rerun();
  return { ok: true };
}
