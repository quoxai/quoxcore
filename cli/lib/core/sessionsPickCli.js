/**
 * QUOXIDENTITY AS-5 (pick by number), the CLI half: `quox sessions peek|attach|kill <n>` and bare
 * `quox sessions attach`.
 *
 * A number is a row of the plain `quox sessions` listing (the one that shows numbers). AS-22 (owner 2026-11-20: the
 * list is newest last active first, so it reorders as sessions work): the numbers of the LAST list shown are kept
 * (names only, ~/.quox/sessions-last-list.json, LAST_LIST_MAX_AGE_MS) and row n is taken from that; with no list kept,
 * it re-lists the same way now. It prints which name it resolved to before acting (`3 = VULCAN`); attach and kill
 * then keep their own y/N. A number that names no row says so and does nothing.
 * The attach picker numbers its own rows (the ones attach can go into) from 1, in the order it shows them.
 */
import readline from 'node:readline';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { line as glyphLine } from './quoxglyph.js';
import { overviewDefaults, loadListing, overviewListing, paintLines, OFF_MAX, OFF_DAYS, viewTypes, listingTypeContext } from './sessionsOverview.js';
import { parsePickArg, pickTarget, pickedLine, WHICH_ONE, attachPicker, pickableName } from './sessionsPick.js';

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

function askLineTTY(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let done = false;
    rl.question(`${question} `, (a) => { done = true; rl.close(); resolve(String(a)); });
    rl.once('close', () => { if (!done) resolve(''); });
  });
}

function deps(over = {}) {
  return {
    isTTY: !!(process.stdin.isTTY && process.stdout.isTTY),
    askLine: askLineTTY,
    ...overviewDefaults(over),
  };
}

const errText = (e) => `${e && e.status ? `HTTP ${e.status}: ` : ''}${(e && e.message) || 'request failed'}`;

/**
 * AS-22: the numbers of the last `quox sessions` list shown, kept on this machine (names and row numbers only, 0600)
 * so `peek|attach|kill N` means the row the person saw. A list older than LAST_LIST_MAX_AGE_MS is not used.
 */
export const LAST_LIST_PATH = () => path.join(os.homedir(), '.quox', 'sessions-last-list.json');
export const LAST_LIST_MAX_AGE_MS = 12 * 3600000;
export function fileLastList({ fs = nodeFs, file = LAST_LIST_PATH() } = {}) {
  return {
    read: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } },
    write: (v) => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(v), { mode: 0o600 });
      } catch { /* best effort: a number then re-lists */ }
    },
  };
}
/** The kept list, when it is there, recent and well formed. -> [{ n, name, kind }] | null */
export function keptTargets(d) {
  if (!d.lastList || typeof d.lastList.read !== 'function') return null;
  let v;
  try { v = d.lastList.read(); } catch { return null; }
  if (!v || !Array.isArray(v.targets) || !Number.isFinite(v.at)) return null;
  const age = d.now() - v.at;
  if (age < 0 || age > LAST_LIST_MAX_AGE_MS) return null;
  return v.targets.filter((t) => t && Number.isInteger(t.n) && pickableName(t.name)).map((t) => ({ n: t.n, name: String(t.name), kind: t.kind || null }));
}

/**
 * The plain `quox sessions` listing, listed again now, as it shows (d.types, else the plain default types).
 * -> { lines, targets }. Chat titles are not read (they carry no number), so no local file is touched here.
 */
async function currentListing(d) {
  const { idx } = await loadListing({ offAgents: false }, d);
  const types = viewTypes(Array.isArray(d.types) ? d.types : null);
  const typeCtx = await listingTypeContext(d);
  const offCount = Array.isArray(idx && idx.resting) ? idx.resting.length : 0;
  const V = overviewListing(idx, { now: d.now(), localHost: d.localHost, names: d.names || {}, compact: true, width: d.columns, types, typeCtx });
  return { lines: V.lines, targets: V.targets };
}

/** The attach picker's rows: the live ones and the recent off ones, newest first, renumbered from 1. */
async function pickerListing(d) {
  const { idx } = await loadListing({ offAgents: false }, d);
  const now = d.now();
  const offRows = (Array.isArray(idx && idx.resting) ? idx.resting : []).map((c) => ({ name: c.name, lastActive: Date.parse(c.last_active) }))
    .filter((c) => Number.isFinite(c.lastActive) && c.lastActive >= now - OFF_DAYS * 86400000).slice(0, OFF_MAX);
  const typeCtx = await listingTypeContext(d);
  const L = overviewListing(idx, { now, localHost: d.localHost, names: d.names || {}, compact: true, width: d.columns, offRows, typeCtx });
  return attachPicker(L.raw);
}

/** Row n of the last list shown (else the plain listing now). -> { ok: true, name, line } | { ok: false, line }. */
export async function resolvePickCli(n, verb, over = {}) {
  const d = deps(over);
  const kept = keptTargets(d);
  const targets = kept || (await currentListing(d)).targets;
  const hit = pickTarget(targets, n, { cmd: `quox sessions ${verb}` });
  return hit.ok ? { ...hit, line: pickedLine(n, hit.name) } : hit;
}

const usageLine = 'Usage: quox sessions attach <number or name>  (a session named like a number: quox sessions attach =3)';

/**
 * Bare `quox sessions attach`: the rows it can go into (live here, or off) with their `quox sessions` numbers,
 * then "Which one?" (a terminal only). An answer must be one of the numbers shown.
 */
async function pickToAttach(d, { yes = false } = {}) {
  let cur;
  try { cur = await pickerListing(d); } catch (e) { d.write(`quox sessions: ${errText(e)}\nNothing was done.\n`); return { code: 1 }; }
  const { lines, targets: shown } = cur;
  if (!shown.length) {
    d.write('Nothing to go into: no session is running here and no conversation is saved. See: quox sessions all\n');
    return { code: 1 };
  }
  d.write(`${stripAnsi(glyphLine('quox', 'sessions attach', { result: `${shown.length} to pick from` }))}\n${paintLines(lines, d.color)}\n`);
  if (!d.isTTY) { d.write(`${usageLine}\n`); return { code: 2 }; }
  let a = '';
  try { a = String(await d.askLine(WHICH_ONE)).trim(); } catch { a = ''; }
  const p = parsePickArg(a);
  if (p.kind === 'none') { d.write('Nothing done.\n'); return { code: 1 }; }
  if (p.kind === 'name') return { name: p.name };
  const hit = pickTarget(shown, p.n, { cmd: 'quox sessions attach' }); // only a number shown above
  if (!hit.ok) { d.write(`${hit.line}\n`); return { code: 1 }; }
  if (yes) { d.write(`${numberWithYesLine('attach', hit.name)}\nNothing was done.\n`); return { code: 2 }; }
  d.write(`${pickedLine(p.n, hit.name)}\n`);
  return { name: hit.name };
}

/**
 * The <name> of `quox sessions peek|attach|kill`, a row number resolved. -> { name } (act on it) | { code } (done).
 * over: the overview deps, or a function returning them.
 * quiet: do not print `3 = VULCAN` (peek --json keeps its output pure JSON).
 * yes (VULCAN review): a number never combines with --yes. A script or a re-run from history would act on whatever
 * row n is now, unread; the number is resolved only to name the session in the refusal, and nothing is done.
 */
export const numberWithYesLine = (verb, name) => `A number can't be used with --yes; use the session name: quox sessions ${verb} ${name} --yes`;
export async function resolveSessionArg(verb, arg, over = {}, { quiet = false, yes = false } = {}) {
  const p = parsePickArg(arg);
  if (p.kind === 'name') return { name: p.name }; // a name never needs the listing
  const d = deps(typeof over === 'function' ? over() : over); // over may be a thunk: built only when a list is needed
  if (p.kind === 'none') {
    if (verb === 'attach' || verb === 'connect') return pickToAttach(d, { yes });
    d.write(`Usage: quox sessions ${verb} <number or name>\n`);
    return { code: 2 };
  }
  let r;
  try { r = await resolvePickCli(p.n, verb, d); } catch (e) { d.write(`quox sessions: ${errText(e)}\nNothing was done.\n`); return { code: 1 }; }
  if (!r.ok) { d.write(`${r.line}\n`); return { code: 1 }; }
  if (yes) { d.write(`${numberWithYesLine(verb, r.name)}\nNothing was done.\n`); return { code: 2 }; }
  if (!quiet) d.write(`${r.line || pickedLine(p.n, r.name)}\n`);
  return { name: r.name };
}
