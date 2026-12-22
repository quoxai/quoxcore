/**
 * Dragon companions (the runtime catalogue is vendor/dragonlab/integration/companions-v1/characters.mjs CHARACTERS; AGENT_DRAGON below maps
 * agent ids and display names onto it): which one, whether to show it, and where its art lives.
 * Pure. The art, animation and activity reducer stay in quoxai/dragonlab (integration/companions-v1);
 * Quox only chooses and loads. See docs/dragons/COMPANION-UX.md for the decisions behind each rule.
 */
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artColour } from './colour.js';

/** The dragonlab art bundled with the CLI (cli/vendor/dragonlab, refreshed by scripts/sync-dragonlab.sh). */
export const VENDORED_DRAGONLAB = fileURLToPath(new URL('../../vendor/dragonlab', import.meta.url));

/** Registry agent ids (and display names) to approved dragon. Others, including quox/commanderq, get none. */
export const AGENT_DRAGON = Object.freeze({ lucid: 'lucid', hyperion: 'hyperion', atlas: 'hyperion', seer: 'seer', sentinel: 'sentinel', warden: 'sentinel', security_lead: 'drago', drago: 'drago', cipher: 'cipher', vulcan: 'vulcan', forge: 'vulcan', quoxperticus: 'quoxperticus', janus: 'janus', argus: 'argus', daedalus: 'daedalus', nova: 'daedalus', archivist: 'archivist', architect: 'architect', roady: 'roady', weaver: 'weaver',
  // DRAGONS-TUI 2026-12-13: the newer lab art, keyed by native registry id (src/config/entities/assistants/<id>.json) plus the
  // display name where it differs (HERALD is xtwitter, VIGIL is beacon). Dockula is reached by its registry id dockeragent only.
  dockeragent: 'dockeragent', keeper: 'keeper', horus: 'horus', 'loop-q': 'loop-q', gripe: 'gripe', oculus: 'oculus', praxis: 'praxis',
  auditus: 'auditus', scout: 'scout', xtwitter: 'herald', herald: 'herald', scribe: 'scribe', brando: 'brando', quartermaster: 'quartermaster',
  beacon: 'vigil', vigil: 'vigil', concierge: 'concierge', sesha: 'sesha', nucleus: 'nucleus', regula: 'regula', toolsmith: 'toolsmith',
  meshnet: 'meshnet', scholar: 'scholar', arbiter: 'arbiter', corey: 'corey' });
export const COMPANION_MODES = ['on', 'greeting', 'off'];
/** One-line change: the owner decides this after his Mac check (docs/dragons/COMPANION-UX.md section 4). */
export const DEFAULT_COMPANION_MODE = 'on';

export function dragonForAgent(agent) {
  const k = String(agent ?? '').trim().toLowerCase();
  return Object.hasOwn(AGENT_DRAGON, k) ? AGENT_DRAGON[k] : null;
}

export function normaliseMode(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return COMPANION_MODES.includes(s) ? s : null;
}

/** env QUOX_DRAGON_COMPANION beats the saved profile setting beats the default. */
export function companionMode(settings = {}, env = process.env) {
  return normaliseMode(env.QUOX_DRAGON_COMPANION) || normaliseMode(settings?.dragonCompanion) || DEFAULT_COMPANION_MODE;
}

/**
 * Motion policy from the existing Quox switches. lite or a dumb terminal = off; reduced motion = still
 * (no entrance, every channel frozen, captions still update); NO_COLOR = mono render.
 */
export function motionPolicy(env = process.env) {
  const lite = Boolean(env.QUOX_TUI_LITE) || env.TERM === 'dumb';
  const quiet = env.QUOX_REDUCED_MOTION === '1' || String(env.QUOX_MOTION || '').trim().toLowerCase() === 'quiet';
  return { off: lite, still: quiet, mono: 'NO_COLOR' in env };
}

/**
 * Where dragonlab lives: QUOX_DRAGONLAB beats the saved quoxon.dragonLab beats `bundled` (hosts pass
 * VENDORED_DRAGONLAB). With no bundled path and no override, null = art not available.
 */
export function dragonLabRoot(settings = {}, env = process.env, bundled = null) {
  const p = env.QUOX_DRAGONLAB || settings?.dragonLab;
  if (typeof p === 'string' && p.trim()) return resolve(p.trim());
  return bundled ? resolve(bundled) : null;
}
export const companionModuleFile = (root, id) => join(root, 'integration', 'companions-v1', `${id}.mjs`);
export const viewModuleFile = (root) => join(root, 'integration', 'companions-v1', 'view.mjs');

/**
 * Everything a host needs, or { enabled:false, why } (the reason is what `/dragon companion status` prints).
 * `exists` is injected so this stays pure.
 */
export function companionPlan({ agent, settings = {}, env = process.env, isTTY = true, exists = () => true, bundled = null }) {
  const mode = companionMode(settings, env), policy = motionPolicy(env);
  const id = dragonForAgent(agent);
  const no = (why) => ({ enabled: false, why, mode, id });
  if (mode === 'off') return no('companion is off');
  if (!isTTY) return no('output is not a terminal');
  if (policy.off) return no('QUOX_TUI_LITE or a dumb terminal turns decoration off');
  if (!id) return no(agent ? `${agent} has no approved dragon` : 'no agent attached');
  const root = dragonLabRoot(settings, env, bundled);
  if (!root) return no('dragon art not found (the bundled copy is missing; set QUOX_DRAGONLAB or quoxon.dragonLab to a dragonlab checkout)');
  const file = companionModuleFile(root, id);
  if (!exists(file) || !exists(viewModuleFile(root))) return no(`dragon art not found at ${root}`);
  return { enabled: true, mode, id, root, file, viewFile: viewModuleFile(root), still: policy.still, mono: policy.mono, colour: artColour(env), persist: mode === 'on' };
}
