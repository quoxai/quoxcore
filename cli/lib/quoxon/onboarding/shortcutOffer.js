/**
 * QUOXON-Q: after first-run onboarding succeeds, ONE offer (y/N, default No, asked once) to make `q` run quox.
 * The answer is remembered in the CLI config (shortcutOffer = 'yes' | 'no'). A yes runs the same code as
 * `quox shortcut add`. Nothing is offered when q already resolves to something (ours or not): never shadow.
 */
import { askText } from '../ask.js';
import { addShortcut, whichOnPath, DEFAULT_NAME } from '../../core/shortcut.js';

export const SHORTCUT_QUESTION = 'Want a shorter command? Type `q` instead of `quox`.';
export const shortcutOfferLine = () => askText(SHORTCUT_QUESTION, { keys: 'y/N', who: 'Quox', action: `make \`${DEFAULT_NAME}\` a link to quox in a folder you own (no sudo, no shell edits); undo with: quox shortcut remove` });

/** -> true when the offer should be shown now. */
export function shouldOfferShortcut({ config, env = process.env, which = whichOnPath } = {}) {
  if (config?.get?.('shortcutOffer')) return false; // asked once
  return !which(DEFAULT_NAME, env);
}

/** Runs the offer. ask(line) -> string answer. -> { offered, accepted, result? } */
export async function offerShortcut({ config, ask, out = (s) => process.stdout.write(s), env = process.env, add = addShortcut, which = whichOnPath } = {}) {
  if (!shouldOfferShortcut({ config, env, which })) return { offered: false };
  const answer = String(await ask(shortcutOfferLine()) ?? '').trim();
  const accepted = /^y(es)?$/i.test(answer);
  config.set('shortcutOffer', accepted ? 'yes' : 'no');
  if (!accepted) return { offered: true, accepted: false };
  const result = add({ name: DEFAULT_NAME, env });
  out(`${result.ok ? '✔' : '✖'} ${result.message}\n`);
  return { offered: true, accepted: true, result };
}
