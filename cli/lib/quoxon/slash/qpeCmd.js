/**
 * TUI-QPE (owner 2026-10-19): /qpe 0|1|2|3|4, how many Quox Proof Engine lines show above the status bar.
 * The lines are the ones whose status-row JSON says grid "qpe" (quox-qpe-row all prints the four-line PROOF PROGRESS
 * scoreboard, owner 2026-11-11: title, PASS/PROOF, AREAS/REL, TOOLS/CLI; /qpe detail shows the rest). The count is a CLI setting
 * on the active profile (quoxon.qpeRows); unset shows every QPE row. 0 hides them; the rows keep refreshing, so
 * turning them back on shows a current value at once. Narrow windows still drop the coverage row (min_cols).
 */
export const QPE_GRID = 'qpe';
export const QPE_MAX = 4;
/** QPE-SCOREBOARD (owner 2026-11-11): what each of the four rows is (quox-qpe-row all). */
const ROWS_ARE = '0 hides them; 1 the title, 2 PASS and PROOF, 3 AREAS and REL, 4 TOOLS and CLI';

/** The saved count, or null (show all) when unset or not a whole number 0..4. */
export function qpeRowsSetting(settings) {
  const n = settings?.qpeRows;
  return Number.isInteger(n) && n >= 0 && n <= QPE_MAX ? n : null;
}

/** "/qpe <arg>" -> { text, tone, save? }. save is the value to store under qpeRows. Pure. */
export function qpeCommand(arg, settings) {
  const words = String(arg || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const cur = qpeRowsSetting(settings);
  const now = cur == null ? 'all 4 rows of the scoreboard' : String(cur);
  if (!words.length || (words[0] === 'rows' && words.length === 1)) {
    return { text: `QPE rows above the status bar: ${now}. /qpe 0|1|2|3|4 or /qpe all changes it (${ROWS_ARE}). /qpe detail shows the rest.` };
  }
  // QPE-SCOREBOARD (owner 2026-11-11): the expanded view (content, guides, weakest, the strict breakdown) the
  // scoreboard rows leave out. The caller runs qpeDetailCmd(rows) and shows its lines; nothing is saved.
  if ((words[0] === 'detail' || words[0] === 'report') && words.length === 1) return { text: 'QPE detail: reading the proof board…', detail: true };
  // Owner typed `/qpe 3` and `/qpe all` (2026-10-20): "rows" is optional and words map to counts.
  const vals = words[0] === 'rows' ? words.slice(1) : words;
  const WORD = { all: 4, full: 4, on: 4, show: 4, max: 4, off: 0, hide: 0, none: 0, hidden: 0 };
  const v = vals.length === 1 ? (/^[0-4]$/.test(vals[0]) ? Number(vals[0]) : WORD[vals[0]]) : undefined;
  if (v === undefined) {
    return { text: `Usage: /qpe 0|1|2|3|4, or all / off: how many proof progress rows show (${ROWS_ARE}). /qpe detail (or report) shows the rest: content, guides, weakest, the strict breakdown.`, tone: 'warn' };
  }
  const n = v;
  const what = ['hidden', 'the title only', 'the title, PASS and PROOF', 'the title, PASS / PROOF and AREAS / REL', 'the whole scoreboard'][n];
  return { text: `QPE rows: ${n} (${what}). Saved to this profile.`, tone: 'ok', save: n };
}

/**
 * QPE-SCOREBOARD: the expanded-view command for the QPE row the user has, or null. It is that row's own producer
 * (`quox-qpe-row all --json`) asked for `detail` as plain text, so it reads the same board the rows draw from.
 */
export function qpeDetailCmd(states) {
  for (const st of states || []) {
    const src = st?.row?.source;
    if (src?.type !== 'cmd' || typeof src.cmd !== 'string') continue;
    const m = /^(\S*quox-qpe-row)\b/.exec(src.cmd.trim());
    if (m) return `${m[1]} detail`;
  }
  return null;
}
