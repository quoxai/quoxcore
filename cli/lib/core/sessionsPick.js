/**
 * QUOXIDENTITY AS-5 (owner: "sessions should be intuitive"): pick a session by its row NUMBER.
 *
 * `quox sessions` and Quoxon `/sessions` put a small number before each row you can act on (a terminal session on
 * this machine, a slot, an Off conversation, an agent that is off). `peek|attach|kill <n>` take that number. A number
 * only ever resolves to a row of the listing the person saw; it never indexes into hidden rows, and a number that
 * names no row says so and does nothing. A session literally named like a number is reached with `=3` (or "3").
 *
 * Pure helpers only: the CLI flow lives in sessionsPickCli.js, the Quoxon flow in quoxon/app.js.
 */

/** A row name that can be handed to the one resolver: plain words, never an option. */
const PICK_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const pickableName = (v) => (v != null && PICK_NAME_RE.test(String(v)) && !String(v).startsWith('-') ? String(v) : null);

/** What a row number can point at. attach takes the live ones and the ones that are off. */
export const PICK_KINDS = ['live', 'slot', 'off', 'agent'];
export const ATTACHABLE = new Set(['live', 'off', 'agent']);

const NUMBER_RE = /^[0-9]{1,6}$/;

/**
 * -> { kind: 'none' } (nothing typed) | { kind: 'number', n } | { kind: 'name', name, literal }.
 * `=3`, `"3"` and `'3'` are the literal name 3, never a row number.
 */
export function parsePickArg(arg) {
  const s = String(arg ?? '').trim();
  if (!s) return { kind: 'none' };
  if (s.length > 1 && s.startsWith('=')) return { kind: 'name', name: s.slice(1), literal: true };
  const q = /^(["'])(.+)\1$/.exec(s);
  if (q) return { kind: 'name', name: q[2], literal: true };
  if (NUMBER_RE.test(s)) return { kind: 'number', n: Number.parseInt(s, 10) };
  return { kind: 'name', name: s, literal: false };
}

/**
 * Number every line that carries `pick: { name, kind }`, in the order shown, from 1. The number replaces nothing:
 * it goes in front of the row's own text, so the row reads the same after it (` 3  ◐ busy  VULCAN ...`).
 * -> { lines, targets: [{ n, name, kind }] }
 */
export function numberLines(lines) {
  const targets = [];
  const out = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    if (!l || !l.pick || !pickableName(l.pick.name)) { out.push(l); continue; }
    // AS-22 (owner 2026-11-20): the number is the row's place in the list SHOWN; a row the view hides is not in the
    // lines at all, so it gets no number (its name always works).
    const n = targets.length + 1;
    targets.push({ n, name: l.pick.name, kind: l.pick.kind || null });
    const t = String(l.text ?? '');
    out.push({ ...l, text: t.startsWith('  ') ? `${String(n).padStart(2)}${t}` : `${n} ${t}` });
  }
  return { lines: out, targets };
}

/**
 * The attach picker from a numbered listing: only the rows attach can go into (live here, or off), each keeping its
 * listing number, so a number means the same row in the list and in the picker. -> { lines, targets }
 */
export function attachPick({ lines, targets }) {
  const numbered = (Array.isArray(lines) ? lines : []).filter((l) => l && l.pick && pickableName(l.pick.name)); // in target order
  const vis = (targets || []).filter((t) => !t.hidden); // AS-22: a type-hidden target has no line
  const keep = vis.map((t) => ATTACHABLE.has(t.kind));
  return { lines: numbered.filter((_, i) => keep[i]), targets: vis.filter((_, i) => keep[i]) };
}

/**
 * AS-22: the attach picker from the UNNUMBERED rows of a listing (compactSessionLines with offRows): only the rows
 * attach can go into, numbered from 1 in the order shown, so the picker's numbers are its own list's. -> { lines, targets }
 */
export function attachPicker(raw) {
  const rows = (Array.isArray(raw) ? raw : []).filter((l) => l && l.pick && pickableName(l.pick.name) && ATTACHABLE.has(l.pick.kind));
  return numberLines(rows);
}

/** The numbers a list has, in words: `rows 1 to 4`, or `rows 1, 2, 4` when the list shows only some of them. */
function rowsWord(list) {
  const ns = list.map((t) => t.n);
  if (!ns.length) return 'no numbered rows';
  if (ns.length === 1) return `one numbered row (${ns[0]})`;
  const run = ns.every((v, i) => v === ns[0] + i);
  return run ? `rows ${ns[0]} to ${ns[ns.length - 1]}` : `rows ${ns.join(', ')}`;
}

/** How to reach a session literally named like a number. */
export const literalHint = (cmd, n) => `A session named ${n}: ${cmd} =${n}`;

/**
 * Row n of the targets the person saw. -> { ok: true, name, kind } | { ok: false, line } (nothing is done on a miss).
 * cmd is the verb as typed here (`quox sessions attach`, `/sessions peek`), for the literal-name hint.
 */
export function pickTarget(targets, n, { cmd = 'quox sessions attach' } = {}) {
  const list = (Array.isArray(targets) ? targets : []).filter((t) => t && Number.isInteger(t.n) && pickableName(t.name));
  const hit = Number.isInteger(n) && n >= 1 ? list.find((t) => t.n === n) : null; // only a number that was shown
  if (!hit) {
    return { ok: false, line: `There is no ${n} in the list: it has ${rowsWord(list)}. Nothing was done. ${literalHint(cmd, n)}` };
  }
  return { ok: true, name: hit.name, kind: hit.kind || null, ...(hit.hidden ? { hidden: hit.hidden } : {}) };
}

/** Said before acting, so the person sees what the number meant: `3 = VULCAN`. */
export const pickedLine = (n, name) => `${n} = ${name}`;

/**
 * AS-20 (VULCAN): the tidy default view folds its Off rows into one line but keeps their numbers. A typed number that
 * lands on one of those rows names it, in one line, before acting: `4 = OLD1, off, hidden`.
 */
export const hiddenPickedLine = (n, name, status) => `${n} = ${name}, ${status}, hidden`;
const STATUS_WORD = { off: 'off', agent: 'off', live: 'live', slot: 'slot' };
/** The status word of a numbered target (its kind), for hiddenPickedLine. */
export const pickStatusWord = (kind) => STATUS_WORD[kind] || String(kind || 'off');
/** True when row n (name) is numbered but not among the rows the person was shown. */
export function isHiddenPick(shownTargets, n, name) {
  const list = Array.isArray(shownTargets) ? shownTargets : [];
  return !list.some((t) => t && t.n === n && t.name === name && !t.hidden); // AS-22: a type-hidden row is hidden too
}
/** AS-22: the word for a hidden row n: its type when its type hid it (`agent`), else its status word (`off`). */
export function hiddenStatusFor(shownTargets, n, name, kind) {
  const t = (Array.isArray(shownTargets) ? shownTargets : []).find((x) => x && x.n === n && x.name === name && x.hidden);
  return t ? t.hidden : pickStatusWord(kind);
}
/** The one line said before acting on row n: hidden rows say so, visible ones keep `n = NAME`. */
export function pickedLineFor(n, hit, shownTargets) {
  if (shownTargets && isHiddenPick(shownTargets, n, hit.name)) return hiddenPickedLine(n, hit.name, hiddenStatusFor(shownTargets, n, hit.name, hit.kind));
  return pickedLine(n, hit.name);
}

/** The question when attach is given no name. */
export const WHICH_ONE = 'Which one? (number or name, Enter to cancel)';
