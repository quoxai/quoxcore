/**
 * /budget lists the org's governed spend caps; /budget <id> shows one. Read-only: the same calls as
 * `quox budget list` and `quox budget get <id>` (budgets.list / budgets.get on quoxflow, org scoped).
 * Pure helpers here: wording only. Unset limits are skipped, never shown as null.
 */
import { safeForeignLine } from '../foreignText.js';

export const NO_BUDGETS = 'No budgets for this org yet. Set one with quox budget create --scope org --scope-id <id> --period-start <iso> --period-end <iso> --max-cost-usd-micro <n>.';

const set = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const int = (v) => Number(v).toLocaleString('en-US');

/** micro-USD -> "$5.00"; sub-cent amounts keep their digits ("$0.001234"). */
export function usd(micro) {
  const n = Number(micro) / 1e6;
  if (Number.isInteger(Number(micro) / 1e4)) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(6).replace(/0+$/, '')}`;
}

/** ms -> "1h 30m", "1m 30s", "45s", "2h". */
export function duration(ms) {
  let s = Math.round(Number(ms) / 1000);
  if (s < 60) return `${s}s`;
  const hh = Math.floor(s / 3600); s -= hh * 3600;
  const mm = Math.floor(s / 60); s -= mm * 60;
  return [hh ? `${hh}h` : '', mm ? `${mm}m` : '', s ? `${s}s` : ''].filter(Boolean).join(' ');
}

/** The limits that are set, in a fixed order. */
export function budgetLimits(b) {
  const out = [];
  if (set(b?.max_tool_calls)) out.push(`tool calls ${int(b.max_tool_calls)}`);
  if (set(b?.max_tokens)) out.push(`tokens ${int(b.max_tokens)}`);
  if (set(b?.max_cost_usd_micro)) out.push(`cost ${usd(b.max_cost_usd_micro)}`);
  if (set(b?.max_duration_ms)) out.push(`duration ${duration(b.max_duration_ms)}`);
  if (set(b?.max_iterations)) out.push(`iterations ${int(b.max_iterations)}`);
  return out;
}

const day = (t) => (t ? String(t).slice(0, 10) : '?');
const hardStop = (b) => (b?.hard_stop === false || b?.hard_stop === 0 || b?.hard_stop === '0' || b?.hard_stop === 'false' ? 'no' : 'yes');
// Ids come from the server and some are set by org members: strip escapes and line breaks before drawing.
const txt = (v) => safeForeignLine(v) || '?';
const scope = (b) => `${txt(b?.scope_kind)} ${txt(b?.scope_id)}`;
const limitsLine = (b) => { const l = budgetLimits(b); return l.length ? l.join(', ') : 'none set'; };

/** The /budget list: two lines per budget, or the one-line empty message. */
export function budgetListText(list) {
  if (!list || !list.length) return NO_BUDGETS;
  const head = `${list.length} budget${list.length === 1 ? '' : 's'} for this org. /budget <id> shows one:`;
  return [head, ...list.flatMap(b => [
    `  ${txt(b.id)}  ${scope(b)}  ends ${day(b.period_end)}  hard stop ${hardStop(b)}`,
    `    limits: ${limitsLine(b)}`,
  ])].join('\n');
}

/** /budget <id>: one budget, the same fields. */
export function budgetDetailText(b) {
  return [
    `Budget ${txt(b?.id)}`,
    `scope: ${scope(b)}`,
    `period: ${day(b?.period_start)} to ${day(b?.period_end)}`,
    `limits: ${limitsLine(b)}`,
    `hard stop: ${hardStop(b)}`,
  ].join('\n');
}
