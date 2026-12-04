/**
 * QUOXON-FW: a slash line whose words name a real `quox` CLI leaf (`/plans list`, `/notes new "x"`) is that command.
 * Pure resolution only; app.js runs it (read: in-window like a ! command; write: asks "Run it? y/N"; never: refuses).
 * LEAVES is cliLeaves.json: path -> read|write|never, vendored from docs/matrix/sources/cli-leaf-policy.json
 * (a test fails if they drift; regenerate with the one-liner in that test's failure message).
 */
import { createRequire } from 'node:module';
import { tokenize } from '../bang.js';

export const LEAVES = createRequire(import.meta.url)('./cliLeaves.json');

// verbs people type that the CLI spells differently (only used when the result is a real leaf)
const ALIASES = { ls: 'list', lists: 'list', rm: 'remove', del: 'delete', new: 'add', create: 'add', info: 'show', get: 'show', aware: 'lucid', neighbors: 'neighbours' };

function variants(w) {
  const lw = w.toLowerCase();
  const out = new Set([lw]);
  if (lw.endsWith('ies')) out.add(`${lw.slice(0, -3)}y`);
  if (lw.endsWith('es')) out.add(lw.slice(0, -2));
  if (lw.endsWith('s')) out.add(lw.slice(0, -1)); else out.add(`${lw}s`);
  if (ALIASES[lw]) out.add(ALIASES[lw]);
  for (const v of [...out]) if (ALIASES[v]) out.add(ALIASES[v]);
  return [...out];
}

const MAX_DEPTH = 4;

// CONTACTSQ: `/contact new Cristina example --relationship Wife --mobile +44...` must become a command the verb accepts.
// Per-leaf flag tables (value flags and bare switches), synonyms people type, and a clear refusal for anything else.
const CONTACTS_ADD = {
  value: ['phone', 'email', 'kind', 'organisation', 'job-title', 'relationship', 'notes', 'given', 'family', 'middle', 'prefix', 'suffix', 'nickname', 'phonetic-given', 'phonetic-family'],
  bare: ['org-kind'],
  synonyms: { mobile: 'phone', tel: 'phone', telephone: 'phone', cell: 'phone', number: 'phone', 'e-mail': 'email', rel: 'relationship', org: 'organisation', company: 'organisation', title: 'job-title' },
  lower: ['relationship', 'kind'],
};
const NORMALISERS = { 'contacts add': (args) => normaliseFlags(args, CONTACTS_ADD, 'quox contacts add') };

/** args = [...path, ...rest]. Positional words before the first flag become ONE name; flags are mapped and checked. */
function normaliseFlags(args, spec, verb) {
  const head = args.slice(0, 2);
  const rest = args.slice(2);
  const name = [];
  const out = [];
  let i = 0;
  while (i < rest.length && !rest[i].startsWith('-')) name.push(rest[i++]);
  while (i < rest.length) {
    const tok = rest[i++];
    if (!tok.startsWith('--')) return { error: `Unexpected "${tok}" after the flags. Quote values with spaces. ${verb} takes: ${[...spec.value, ...spec.bare].map(f => `--${f}`).join(' ')}` };
    const eq = tok.indexOf('=');
    const raw = (eq > 0 ? tok.slice(2, eq) : tok.slice(2)).toLowerCase();
    const flag = spec.synonyms[raw] || raw;
    if (spec.bare.includes(flag)) { out.push(`--${flag}`); continue; }
    if (!spec.value.includes(flag)) return { error: `--${raw} is not a flag of ${verb}. It takes: ${[...spec.value, ...spec.bare].map(f => `--${f}`).join(' ')}` };
    const vals = eq > 0 ? [tok.slice(eq + 1)] : [];
    while (i < rest.length && !rest[i].startsWith('--')) vals.push(rest[i++]);
    if (!vals.length || !vals.join('')) return { error: `--${raw} needs a value.` };
    let v = vals.join(' ');
    if (spec.lower.includes(flag)) v = v.toLowerCase();
    out.push(`--${flag}`, v);
  }
  return { args: [...head, ...(name.length ? [name.join(' ')] : []), ...out] };
}

/** -> { path, cls, args, display } | null. args is the full argv after `quox` (quoted args preserved). */
export function resolveCliSlash(cmd, restArg, leaves = LEAVES) {
  const first = String(cmd || '').replace(/^\//, '');
  if (!first || first.startsWith('-')) return null;
  const rest = tokenize(String(restArg || ''));
  const words = [first, ...rest];
  const walk = (n) => { // all path spellings for the first n words
    let acc = [[]];
    for (let i = 0; i < n; i++) {
      if (words[i].startsWith('-')) return [];
      const vs = variants(words[i]);
      acc = acc.flatMap(p => vs.map(v => [...p, v]));
    }
    return acc;
  };
  for (let n = Math.min(MAX_DEPTH, words.length); n >= 1; n--) {
    for (const p of walk(n)) {
      const path = p.join(' ');
      if (Object.prototype.hasOwnProperty.call(leaves, path)) {
        let args = [...p, ...words.slice(n)];
        if (NORMALISERS[path]) {
          const nr = NORMALISERS[path](args);
          if (nr.error) return { path, cls: leaves[path], args, display: `quox ${args.join(' ')}`, error: nr.error };
          args = nr.args;
        }
        return { path, cls: leaves[path], args, display: `quox ${args.map(a => (/[\s"']/.test(a) || a === '' ? JSON.stringify(a) : a)).join(' ')}` };
      }
    }
  }
  return null;
}

/**
 * Owner 2026-11-16: bare `/proposals` said "Unknown command". A bare slash word (no further words) that names a CLI
 * command GROUP (some leaf starts with it) shows that group's subcommands: `quox <group> --help`, a read that changes
 * nothing. app.js consults this only after resolveCliSlash found no leaf. -> { path, cls, args, display } | null.
 */
export function resolveCliGroupHelp(cmd, restArg, leaves = LEAVES) {
  const first = String(cmd || '').replace(/^\//, '');
  if (!first || first.startsWith('-') || String(restArg || '').trim()) return null;
  // Exact group word only: plural/singular variants would turn a typo (`/hats`) into another group's help.
  const v = first.toLowerCase();
  if (!Object.keys(leaves).some((k) => k.startsWith(`${v} `))) return null;
  return { path: v, cls: 'read', args: [v, '--help'], display: `quox ${v} --help` };
}
