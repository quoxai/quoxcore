/**
 * NQ-KUMA-11 polish (owner 2026-12-17: "vig's board is messy and colourless"): colour for the Kuma board in chat.
 *
 * The board reaches chat as PLAIN text in a code fence (the collector strips control characters, so no ANSI ever
 * rides the stream). A fence is the board when its first line is the board's glyph header (isKumaBoard), whatever
 * its language, so a board a model copied into a reply is coloured too. Both chat clients use this one tokenizer:
 *   - the dashboard (src/components/ui/MarkdownContent.jsx) maps roles to CSS classes,
 *   - the TUI (cli/lib/quoxon/markdown.js) maps roles to its palette.
 * cli/lib/quoxon/kumaBoardTokens.js is a BYTE-IDENTICAL copy (the CLI ships as its own package). After any edit:
 *   cp src/lib/kumaBoardTokens.js cli/lib/quoxon/kumaBoardTokens.js
 * cli/test/commands/kumaBoard.test.js fails when the two drift.
 *
 * Text in, runs out: kumaBoardRuns(text) -> [[{ text, role }]] one array per line; joining every run's text gives
 * the input back unchanged (characters are never added or dropped). Roles: ok, warn, error, info, muted, spark,
 * name, label, brand, or null (default text).
 */

const STATE_ROLE = { '✔': 'ok', '✖': 'error', '◐': 'warn', '◆': 'info', '‖': 'muted', '?': 'muted' };
const BEAT_ROLE = { '█': 'ok', x: 'error', '~': 'warn', m: 'info', '·': 'muted' };
const WORD_ROLE = { UP: 'ok', DOWN: 'error', PENDING: 'warn', MAINTENANCE: 'info', PAUSED: 'muted', UNKNOWN: 'muted' };
const BAR_RUN = /[█x~m·]{8,}/g;
const SPARK_LINE = /^\s+[▁▂▃▄▅▆▇█ ]+$/;
const PCT = /\d+(?:\.\d+)?%/g;

const isBar = (line) => { BAR_RUN.lastIndex = 0; const hit = BAR_RUN.test(line); BAR_RUN.lastIndex = 0; return hit; };

function pctRole(s) {
  const n = parseFloat(s);
  return n >= 99 ? 'ok' : n >= 95 ? 'warn' : 'error';
}

/** Split `s` by a global regex, giving matches `roleOf(match)` and the gaps `gapRole`. */
function splitBy(s, re, roleOf, gapRole = null) {
  const out = [];
  let i = 0;
  for (const m of s.matchAll(re)) {
    if (m.index > i) out.push({ text: s.slice(i, m.index), role: gapRole });
    out.push(...[].concat(roleOf(m[0])));
    i = m.index + m[0].length;
  }
  if (i < s.length) out.push({ text: s.slice(i), role: gapRole });
  return out;
}

/** A heartbeat bar: one run per stretch of the same beat state. */
function barRuns(bar) {
  const out = [];
  for (const ch of bar) {
    const role = BEAT_ROLE[ch];
    const last = out[out.length - 1];
    if (last && last.role === role) last.text += ch;
    else out.push({ text: ch, role });
  }
  return out;
}

/** One line's runs. `afterBar`: the line above was a heartbeat bar, so a block-character line here is its sparkline. */
function lineRuns(line, afterBar = false) {
  if (!line) return [];
  // Glyph header: `Ⓠ KUMA │ board vault │ 9/9 up ✔`
  const head = line.match(/^(Ⓠ KUMA)(.*?)([✔✖⚠])?$/u);
  if (head) {
    const out = [{ text: head[1], role: 'brand' }];
    out.push(...splitBy(head[2], /\d+ (?:down|pending|unknown)\b|\d+ maintenance\b|\d+ paused\b/g, (t) => ({
      text: t, role: /down/.test(t) ? 'error' : /maintenance/.test(t) ? 'info' : /paused/.test(t) ? 'muted' : 'warn',
    }), 'muted'));
    if (head[3]) out.push({ text: head[3], role: head[3] === '✔' ? 'ok' : head[3] === '✖' ? 'error' : 'warn' });
    return out;
  }
  if (/^source /.test(line)) return splitBy(line, /⚠ STALE[^·]*/g, (t) => ({ text: t, role: 'warn' }), 'muted');
  if (/^\s+MONITOR\b/.test(line)) return [{ text: line, role: 'label' }];
  if (/^beats /.test(line)) return [{ text: line, role: 'muted' }];
  // An all-up bar is all █, which is also a sparkline character: the line under a bar is the sparkline, any other
  // line with a run of beats is a bar.
  if (afterBar && SPARK_LINE.test(line)) return [{ text: line, role: 'spark' }];
  // Legend keys: `  █ up  x down  ~ pending ...`
  if (/^\s+(?:[█x~m·] (?:up|down|pending|maintenance|no beat)\s*)+$/.test(line)) {
    return splitBy(line, /[█x~m·](?= )/g, (t) => ({ text: t, role: BEAT_ROLE[t] }), 'muted');
  }
  // A monitor row: state glyph, name, then numbers (table) or the state word (stacked).
  const row = line.match(/^([✔✖◐◆‖?]) (.*)$/u);
  if (row) {
    const rest = row[2];
    const cut = rest.search(/\s{2,}|$/);
    const out = [{ text: row[1], role: STATE_ROLE[row[1]] }, { text: ' ', role: null }, { text: rest.slice(0, cut), role: 'name' }];
    out.push(...splitBy(rest.slice(cut), /\b(?:UP|DOWN|PENDING|MAINTENANCE|PAUSED|UNKNOWN)\b|\d+(?:\.\d+)?%/g,
      (t) => ({ text: t, role: WORD_ROLE[t] || pctRole(t) })));
    return out;
  }
  // A state line under a monitor that is not up: `  DOWN · connect ECONNREFUSED`
  const st = line.match(/^(\s+)(DOWN|PENDING|MAINTENANCE|PAUSED|UNKNOWN)\b(.*)$/);
  if (st) return [{ text: st[1], role: null }, { text: st[2], role: WORD_ROLE[st[2]] }, ...(st[3] ? [{ text: st[3], role: 'muted' }] : [])];
  // Heartbeat bar row (and the stacked layout's stats rows, which carry percentages).
  if (isBar(line)) return splitBy(line, BAR_RUN, barRuns);
  if (SPARK_LINE.test(line)) return [{ text: line, role: 'spark' }];
  return splitBy(line, PCT, (t) => ({ text: t, role: pctRole(t) }));
}

/** True when a code block is the Kuma board: its first line is `Ⓠ KUMA │ board ...`. */
export function isKumaBoard(text) {
  return /^Ⓠ KUMA │ board /u.test(String(text));
}

export function kumaBoardRuns(text) {
  let afterBar = false;
  return String(text).split('\n').map((line) => {
    const runs = lineRuns(line, afterBar);
    afterBar = !(afterBar && SPARK_LINE.test(line)) && /^\s+[█x~m·]+$/.test(line) && isBar(line);
    return runs;
  });
}
