/**
 * QuoxDeck compatibility shim. The deck is no longer part of core: it is an installable extension ("quoxdeck") run by the
 * generic host in extensions.js (see EXTENSIONS.md). This file only keeps the old deck-shaped surface (on/off/status, the
 * QUOXDECK_MODULE override, the "not installed" text) as a thin wrapper over that host. New code should use extensions.js.
 */
import { createExtensionHost, buildSnapshot, pickDraft, notInstalled, THROTTLE_MS } from './extensions.js';

export const DECK_PACKAGE = 'quoxdeck';
export const DECK_NOT_INSTALLED = notInstalled(DECK_PACKAGE);
export const DECK_THROTTLE_MS = THROTTLE_MS;
export const buildDeckState = buildSnapshot;
export const deckPickDraft = pickDraft;

export function createDeckHost({ env = process.env, ...rest } = {}) {
  const legacy = env?.QUOXDECK_MODULE; // the old override still works, mapped to QUOX_EXT_QUOXDECK_MODULE
  const h = createExtensionHost({ ...rest, env: legacy ? { ...env, QUOX_EXT_QUOXDECK_MODULE: legacy } : env });
  return {
    armed: h.armed,
    emit: (msg) => h.emit(msg),
    push: h.push,
    async on() {
      if (h.armed()) return { ok: true, text: 'QuoxDeck is already on.' };
      const r = await h.load(DECK_PACKAGE);
      if (r.ok) return { ok: true, text: 'QuoxDeck is on. Pads can open an approval or preselect an answer; you confirm in this window.' };
      return { ok: false, text: r.notFound ? `QuoxDeck ${DECK_NOT_INSTALLED}` : `QuoxDeck ${r.text.replace(/^quoxdeck /, '')}`.replace('could not load: the package has no create().', 'could not load: the package has no createDeck.') };
    },
    off() { const was = h.armed(); h.unloadAll(); return was ? { ok: true, text: 'QuoxDeck is off.' } : { ok: true, text: 'QuoxDeck was not on.' }; },
    status: () => (h.armed() ? 'QuoxDeck: on (armed).' : 'QuoxDeck: off. /deck on arms it.')
  };
}
