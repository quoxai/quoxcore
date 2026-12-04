'use strict';
/**
 * READ-COLD (owner 2026-11-18: "form fields should indicate the details without any additional context").
 * A card a session or agent files for a person (a question, an approval request, a run request) is read cold:
 * on a phone, hours later, by someone who never saw the session's terminal. Ids, branch names and "as discussed"
 * only make sense inside the asker's own context. ONE deterministic check (no model, no network), shared by:
 *   - `quox ask` before it sends (cli/lib/core/readCold.cjs is a byte-identical copy, because the CLI package
 *     cannot reach services/; a drift test pins them)
 *   - the auth decisions route and the internal inbox route (agent-filed questions and approvals)
 *   - the collector slot say route (run request whys) and the tool-approval mint (flags a session's reason)
 *
 * readColdGaps({ title, why, options, yn }) -> plain-English gap strings; an empty list passes.
 *   title: at least 4 plain words. why: at least 15 plain words. Plain words are alphabetic words of 2+ letters,
 *   counted after removing ULIDs (incl. PREFIX_ULID), UUIDs, hex SHAs (7-40, with a digit), branch names
 *   (session/x, feature/x ...), file paths and URLs, ALLCAPS-WITH-DASHES slot or session names, --flags and
 *   `backticked code`. A field that falls short because of what was removed (or is mostly ids) is told so specifically.
 *   Context-only phrases ("as discussed", "see above" ...) anywhere are a gap.
 *   options: each option's text needs at least 3 plain words; a bare yes/no/ok/approve/reject/a/b says nothing;
 *   two options with the same text are a gap. A yes/no card (yn: true, or options exactly y: Yes | n: No) has no
 *   option text, so its why must say what a yes does (yes, approve, if, will or would).
 * Pure, no dependencies, CommonJS, so the services load it with require and the ESM CLI with an import.
 */

const MIN_TITLE = 4;
const MIN_WHY = 15;
const MIN_OPTION = 3;

const READ_COLD_RULE = 'Write every card so a person reading it cold, on a phone and hours later, can act on it '
  + 'without your session: the title says in at least 4 plain words what you are asking, the why says in at least '
  + '15 plain words what changes and what a yes does, and each option says in at least 3 plain words what happens '
  + 'if it is chosen. Ids, SHAs, branch names, file paths, session names, flags and code do not count as words, and '
  + 'phrases like "as discussed" or "see above" point at context the reader does not have.';

const CONTEXT_PHRASES = ['as above', 'as discussed', 'see above', 'see earlier', 'per my last', 'same as before',
  'the thing', 'this one', 'that one', 'like we said'];
const CONTEXT_RE = new RegExp(`\\b(${CONTEXT_PHRASES.map((p) => p.replace(/ /g, '\\s+')).join('|')})\\b`, 'i');

// VULCAN (read-cold review): the checker runs on the collector request path, so no pattern may scan unbounded or
// backtrack: every field is capped BEFORE any pattern (over-long text is a gap, never scanned), backticked code goes
// first (a linear pattern), then each whitespace-separated token is judged on its own with anchored, linear tests.
const MAX_FIELD = { title: 300, why: 4000, option: 400 };
const ID_TOKEN = [
  (t) => /^https?:\/\//i.test(t), // URLs
  (t) => t.includes('/'), // branch names and file paths (anything with a slash between name parts)
  (t) => /^[\w-]{1,200}\.(?:js|cjs|mjs|ts|tsx|jsx|json|md|py|go|sh|yml|yaml|sql|rs|css|html|txt|toml|lock|env)$/i.test(t), // bare file names
  (t) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t), // UUIDs
  (t) => /^(?:[A-Za-z]{1,12}_)?[0-9A-HJKMNP-TV-Z]{26}$/.test(t), // ULIDs, incl. FND_/ENG_ prefixed ones
  (t) => t.length >= 7 && t.length <= 40 && /^[0-9a-f]+$/i.test(t) && /\d/.test(t), // hex SHAs (need a digit: "defaced" survives)
  (t) => /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/.test(t), // ALLCAPS-WITH-DASHES slot/session names
  (t) => /^--?[A-Za-z][\w-]*(?:=\S*)?$/.test(t), // --flags
];

/** Drop leading and trailing punctuation by hand (a regex anchored at both ends can backtrack on long runs). */
function trimPunct(t) {
  let a = 0; let b = t.length;
  while (a < b && /[^\w~./@-]/.test(t[a])) a += 1;
  while (b > a && /[^\w/@-]/.test(t[b - 1])) b -= 1;
  return t.slice(a, b);
}

function strip(text) {
  let removed = 0;
  const noCode = String(text == null ? '' : text).replace(/`[^`]*`/g, () => { removed += 1; return ' '; });
  const kept = [];
  for (const raw of noCode.split(/\s+/)) {
    if (!raw) continue;
    const t = trimPunct(raw);
    if (t && ID_TOKEN.some((test) => test(t))) { removed += 1; continue; }
    kept.push(raw);
  }
  return { text: kept.join(' '), removed };
}

const isLetter = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
/** Alphabetic words of 2+ letters (an inner ' or - is allowed: don't, read-only). */
function plainWords(text) {
  return String(text == null ? '' : text).split(/\s+/)
    .map((t) => { let a = 0; let b = t.length; while (a < b && !isLetter(t[a])) a += 1; while (b > a && !isLetter(t[b - 1])) b -= 1; return t.slice(a, b); })
    .filter((t) => t.length >= 2 && t.length <= 60 && /^[A-Za-z]+(?:['’-][A-Za-z]+)*$/.test(t));
}

function countPlain(text) {
  const s = strip(text);
  return { count: plainWords(s.text).length, removed: s.removed };
}

const capOf = (field) => (field === 'title' ? MAX_FIELD.title : field === 'why' ? MAX_FIELD.why : MAX_FIELD.option);
const tooLong = (field, text) => String(text == null ? '' : text).length > capOf(field);

function lengthGap(field, text, min) {
  if (tooLong(field, text)) return `${field} is too long to read on a phone (over ${capOf(field)} characters); say it shorter`;
  const { count, removed } = countPlain(text);
  if (count >= min) return null;
  // Short only because of what was removed, or mostly ids/branches/paths: say so, rather than just "too short".
  if (removed > 0 && (count + removed >= min || removed >= count)) return `${field} only names ids/branches; say in plain words what changes`;
  return `${field} needs at least ${min} plain words (has ${count})`;
}

function contextGap(field, text) {
  if (tooLong(field, text)) return null; // already a gap; never scanned
  const m = CONTEXT_RE.exec(String(text == null ? '' : text));
  return m ? `${field} leans on earlier context ("${m[1].toLowerCase().replace(/\s+/g, ' ')}"); say it here` : null;
}

const BARE = new Set(['yes', 'no', 'ok', 'okay', 'approve', 'reject', 'a', 'b', 'y', 'n']);

/** [{key,label}] | ["a: text"] | "a: x|b: y" -> [{ key, text }] */
function normaliseOptions(options) {
  if (options == null || options === '') return [];
  const list = typeof options === 'string' ? options.split('|') : Array.isArray(options) ? options : [];
  return list.map((o, i) => {
    if (o && typeof o === 'object') return { key: String(o.key == null ? i + 1 : o.key), text: String(o.label == null ? '' : o.label) };
    const s = String(o == null ? '' : o).trim();
    const m = /^([A-Za-z0-9]{1,8})\s*[:=]\s*(.*)$/.exec(s);
    return m ? { key: m[1].toLowerCase(), text: m[2].trim() } : { key: s.toLowerCase(), text: s };
  }).filter((o) => o.key || o.text);
}

function isYesNo(opts) {
  if (opts.length !== 2) return false;
  const by = Object.fromEntries(opts.map((o) => [o.key.toLowerCase(), o.text.trim().toLowerCase()]));
  return by.y === 'yes' && by.n === 'no';
}

const sameText = (t) => t.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?\s]+$/, '').trim();

function readColdGaps({ title, why, options, yn } = {}) {
  const gaps = [];
  const push = (g) => { if (g) gaps.push(g); };
  push(lengthGap('title', title, MIN_TITLE));
  push(contextGap('title', title));
  push(lengthGap('why', why, MIN_WHY));
  push(contextGap('why', why));

  const opts = normaliseOptions(options);
  const yesNo = yn === true || isYesNo(opts);
  if (yesNo) {
    if (!/\b(yes|approv(?:e|ed|es|ing)|if|will|would)\b/i.test(String(why == null ? '' : why))) gaps.push('why does not say what a yes does');
    return gaps;
  }
  for (const o of opts) {
    const field = `option ${o.key}`;
    const bare = o.text.trim().toLowerCase().replace(/[.!?]+$/, '');
    if (!bare || BARE.has(bare) || bare === o.key.toLowerCase()) { gaps.push(`${field} does not say what happens`); continue; }
    const g = lengthGap(field, o.text, MIN_OPTION);
    push(g ? g.replace(/^(option \S+) needs at least (\d+) plain words/, '$1 needs at least $2 plain words saying what happens') : null);
    push(contextGap(field, o.text));
  }
  const seen = new Map();
  for (const o of opts) {
    const k = sameText(o.text);
    if (!k) continue;
    if (seen.has(k)) gaps.push(`options ${seen.get(k)} and ${o.key} say the same thing`);
    else seen.set(k, o.key);
  }
  return gaps;
}

/**
 * One session-written field on a card the platform writes (a tool approval's supplied reason): the why rules
 * (length, ids-only, context phrases) under the field's own name. Used to FLAG, never to refuse.
 */
function readColdFieldGaps(field, text, { min = MIN_WHY } = {}) {
  return [lengthGap(field, text, min), contextGap(field, text)].filter(Boolean);
}

module.exports = { readColdGaps, readColdFieldGaps, READ_COLD_RULE, plainWords, CONTEXT_PHRASES, MIN_TITLE, MIN_WHY, MIN_OPTION };
