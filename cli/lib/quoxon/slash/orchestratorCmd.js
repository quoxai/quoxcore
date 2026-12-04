/**
 * quoxai/quox#1819 slice 2: the words of `/orchestrator [on [names...] [--nudge] | off | status]`. Pure: app.js runs
 * the tick (core/sessionsWatch.js watchOnce, the same as `quox sessions watch`); this only reads what was typed.
 */
import { subOf } from './subcommands.js';
import { SAFE_NAME, unsafeNameLine } from './sessionsCmd.js';

export const ORCHESTRATOR_USAGE = 'Usage: /orchestrator [on [names...] [--nudge] | off | status]';

/** -> { kind: 'status' } | { kind: 'off' } | { kind: 'on', names, nudge } | { kind: 'usage', message } */
export function parseOrchestratorArgs(arg) {
  const words = String(arg || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { kind: 'status' };
  const verb = subOf('orchestrator', words[0].toLowerCase());
  if (verb === 'status' || verb === 'off') return words.length === 1 ? { kind: verb } : { kind: 'usage', message: ORCHESTRATOR_USAGE };
  if (verb !== 'on') return { kind: 'usage', message: ORCHESTRATOR_USAGE };
  const rest = words.slice(1);
  const flag = rest.find((w) => w.startsWith('--') && w !== '--nudge');
  if (flag) return { kind: 'usage', message: `${flag} is not an /orchestrator flag. ${ORCHESTRATOR_USAGE}` };
  const names = [...new Set(rest.filter((w) => !w.startsWith('--')))];
  const bad = names.find((n) => !SAFE_NAME.test(n));
  if (bad) return { kind: 'usage', message: unsafeNameLine(bad) };
  return { kind: 'on', names, nudge: rest.includes('--nudge') };
}
