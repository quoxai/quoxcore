'use strict';
/**
 * QUOXON-ENGINE lane N, class 5 ("can't, and doesn't say how"): when a request maps to a
 * TUI or CLI command, the answer names the exact real command.
 *
 * Grounded in two generated snapshots, never in model memory:
 *  - config/cliCommandTree.json   (cli/scripts/export-command-tree.mjs, from `quox --help`)
 *  - config/tuiSlashRegistry.json (cli/scripts/export-tui-slash.mjs, the TUI /help registry)
 * Exact CLI forms with flags come from the TUI registry's own detail text (e.g. /slot says
 * it runs `quox slot checkout <name> --create --session <session>`), and every suggested
 * `quox` form is checked against the command tree before it is returned.
 *
 * Used by the quox_command_lookup tool and by the grounding contract, which appends the
 * real command when an answer says it cannot do something (or was asked how) and names none.
 */
const path = require('path');
const fs = require('fs');

let _tui = null;
function loadTuiRegistry() {
  if (_tui) return _tui;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'tuiSlashRegistry.json'), 'utf8'));
    _tui = Array.isArray(raw && raw.commands) ? raw.commands : [];
  } catch { _tui = []; }
  return _tui;
}
let _tree = null;
function loadTree() {
  if (_tree) return _tree;
  try { _tree = require('./answerGrounding.js').loadCommandTree() || {}; } catch { _tree = {}; }
  return _tree;
}

const STOP = new Set(('a an the and or but if then so to of in on at by for with from as is are was were be it its this that i me my we our you your '
  + 'what which who how when where why can could would should will do does did please just also there here about into up out only one get give show tell ok '
  // QINTEL (main red 2026-11-23, qintelPlanReadsOffered): pronouns are not command words. 'them' scored a /sessions
  // match on a plan ask once that entry's detail named stream types, offering the lookup and pushing quoxplan_roadmaps out.
  + 'they them their '
  + 'yes no not said say it\'s im i\'m use using want need like let quox command commands cli tui terminal').split(/\s+/));
const SYN = {
  new: 'create', make: 'create', add: 'create', creat: 'create', created: 'create', creating: 'create', setup: 'create',
  join: 'checkout', claim: 'checkout', take: 'checkout', hold: 'checkout',
  remove: 'delete', rm: 'delete', del: 'delete',
  show: 'list', ls: 'list', view: 'list',
  // CONTACTS-Q 2026-11-23: "which calendars have I got connected" means the `connections` subcommand.
  connected: 'connection',
  slots: 'slot', agents: 'agent', approvals: 'approval', grants: 'grant', skills: 'skill',
  // #913: the roadmap is the `plan` CLI group; users say QuoxPlan, roadmap or stream.
  quoxplan: 'plan', roadmap: 'plan', stream: 'plan',
  // CONTACTS-Q 2026-11-19: users say ContactsQ for the `contacts` group (norm strips the plural, so map to 'contact').
  contactsq: 'contact',
  // quox#1505: "I can't prove the engagement is witnessed" is about `verify` (no CLI leaf is named prove).
  prove: 'verify',
  // QINTEL 4a: the `investigate` group is asked for by its noun ("open an investigation", "list my investigations").
  investigation: 'investigate', investigating: 'investigate',
};
// journey-wazuh-incident-loop (run_mwgcfdfh, 2026-11-14): governance incidents live under `quox monitoring incidents`,
// and nobody says "monitoring": "claim the incident" found no CLI form and the turn told the user it had no tool.
const GROUP_ALIAS = { monitoring: ['incident'] };
// LUCID-INTELLIGENCE LI-4 (live 2026-11-20, QXC_72de0fd0): a named setting is switched by a leaf whose name shares no
// word with it. "goal ranking" met the leaf name `lucid goals` and the footer named it; the switch is value_scorer on
// `lucid herald set` (the interruption budget is focus_budget / focus_daily_budget there too; both Pro).
const SETTING_LEAF = [
  { re: /\bgoal[\s-]+ranking\b|\bvalue[_\s-]?scorer\b|\binterruption[\s-]+budget\b|\bfocus[_\s-]+(?:daily[_\s-]+)?budget\b/i, command: 'quox lucid herald set' },
];
// SEER Lane B journey-mailbox-is-mine (ev_mwp61gls_6deb1f, 2026-11-20): `mail accounts share` is three words deep and
// nobody says "accounts", so "share my mailbox" / "let my assistant read my mailbox" found `quox rows` or only the
// unshare leaf, and chat said no sharing command exists. A share or unshare ask that names a mailbox is that leaf.
// "let me ..." is the person's own read, not a grant, and "who can read my mailbox" names no grant at all.
const MAILBOX_NOUN = /\b(?:mail\s?box(?:es)?|inbox(?:es)?|e-?mails?(?:\s+accounts?)?|mail\s+accounts?)\b/i;
const MAILBOX_REVOKE = /\b(?:unshare|stop\s+sharing|revoke|take\s+away|remove\s+(?:\S+\s+){0,3}?(?:as\s+a\s+)?(?:reader|access))\b/i;
const MAILBOX_GRANT = /\b(?:share|sharing|shared\s+with|give|grant|add\s+(?:a\s+|another\s+)?readers?)\b|\b(?:let|allow)\s+(?!me\b|us\b)\w+/i;
/** -> `quox mail accounts share|unshare` when the ask shares or stops sharing a mailbox, else null. */
function mailShareLeaf(text) {
  const t = String(text || '');
  if (!MAILBOX_NOUN.test(t)) return null;
  if (MAILBOX_REVOKE.test(t)) return 'quox mail accounts unshare';
  if (MAILBOX_GRANT.test(t)) return 'quox mail accounts share';
  return null;
}
/** -> the leaf that switches a setting the text names, or null. */
function settingLeaf(text) {
  const hit = SETTING_LEAF.find((x) => x.re.test(String(text || '')));
  return hit ? hit.command : null;
}
function norm(w) {
  let s = String(w || '').toLowerCase();
  if (SYN[s]) return SYN[s];
  // SCOUT 2026-11-23: a product name is quox + its CLI group (QuoxSignal -> signal, QuoxLens -> lens). Only when that
  // group really exists in the command tree, so quoxify or quoxon stay as they are.
  if (s.length > 5 && s.startsWith('quox') && Object.prototype.hasOwnProperty.call(loadTree(), s.slice(4))) return s.slice(4);
  if (s.length > 4 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  return SYN[s] || s;
}
const READ_INTENT = /\b(?:read|reading|details?|describe|inspect|look(?:ing)?\s+up|lookup|who\s+created|created\s+by)\b/i;
// quox#1505: "that new one" / "the new finding" is an adjective, not the verb create ("make a new slot" still is).
const ADJ_NEW = /\b(the|that|this|these|those|its|their|our|my|your|his|her)\s+new\b/gi;
function toks(text) {
  return String(text || '').replace(ADJ_NEW, '$1').toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w && w.length > 1 && !STOP.has(w)).map(norm);
}

/** A name the user gave ("slot QUOX1", "make the slot quox1"): the word after a known noun. */
function nameArg(query, noun) {
  const re = new RegExp(`\\b${noun}s?\\s+(?:called\\s+|named\\s+)?([A-Za-z][A-Za-z0-9_-]{1,40})\\b`, 'i');
  const m = String(query || '').match(re);
  if (!m) return null;
  const w = m[1];
  if (STOP.has(w.toLowerCase()) || SYN[w.toLowerCase()] || /^(?:create|delete|list|checkout|address|pool)$/i.test(w)) return null;
  return w;
}

// quox#1505: an id argument takes an id from the ask (ENG_..., FND_..., a ULID), never a name. With several ids,
// the one whose prefix starts like the argument's noun (engagementId / `engagement` -> ENG_, findingId -> FND_).
const PREFIXED_ID = /\b[A-Z]{2,6}_[0-9A-Z]{16,}\b/g;
const ULID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/g;
function isIdArg(argName) { return /^id$|[a-z]Id$/.test(String(argName || '')); }
function idFor(query, argName, verb) {
  const q = String(query || '');
  const ids = q.match(PREFIXED_ID) || [];
  const noun = String(argName === 'id' ? verb : argName.replace(/Id$/, '')).toLowerCase();
  // QINTEL-R4 2026-11-20: an id whose prefix belongs to another noun (ENG_ in a `reports show <id>` slot) is not this
  // leaf's id; leave the slot to the placeholder rather than fill in a foreign one.
  if (ids.length) return ids.find((x) => noun && x[0].toLowerCase() === noun[0]) || null;
  return (q.match(ULID) || [])[0] || null;
}
// QINTEL-R4 2026-11-20: a group whose name begins with an id prefix in the ask (ENG_ -> engagement) is the group the
// ask is about, so its leaves outrank a group the ask only meets by a word ("give me the report" -> `quox reports`).
function idGroups(query) {
  return (String(query || '').match(PREFIXED_ID) || []).map((x) => x.split('_')[0].toLowerCase());
}

function fill(template, name) {
  if (!name) return template;
  return template.replace(/<name>|<slot>|<agent>|<id>/, name);
}

/** -> true when `quox <verb> [<sub>]` exists in the generated tree. */
function realCli(form, tree = loadTree()) {
  const t = String(form || '').trim().split(/\s+/);
  if (t[0] !== 'quox' || !t[1]) return false;
  if (!Object.prototype.hasOwnProperty.call(tree, t[1])) return false;
  const subs = Array.isArray(tree[t[1]]) ? tree[t[1]] : [];
  return !subs.length || !t[2] || t[2].startsWith('<') || t[2].startsWith('-') || subs.includes(t[2]) ? true : !/^[a-z][a-z-]*$/.test(t[2]);
}

/** The three-word leaves under `quox <verb> <sub>` from the vendored leaf tree (cached per tree). */
let _deep = null;
/** A runnable CLI leaf (not a group or an alias group): the quox_cli policy tree's own leaf list. */
function isLeaf(key) {
  try { return Object.prototype.hasOwnProperty.call(require('./quoxCli/policy.js').loadTree().leaves || {}, key); } catch { return false; }
}
/** -> the canonical group's runnable leaves (list, then show, then the rest) when `verb sub` is a CLI group alias
 *  the leaf tree records (group_aliases), else null. */
function aliasGroupLeaves(verb, sub) {
  let tree;
  try { tree = require('./quoxCli/policy.js').loadTree(); } catch { return null; }
  // A recorded alias resolves to its canonical group; a real group (not itself a leaf) is its own canonical (SCOUT
  // 2026-12-01, signal-sources-honest: `signal sources` came back bare and quox_cli refused it as a group).
  const alias = tree && tree.group_aliases && tree.group_aliases[`${verb} ${sub}`.toLowerCase()];
  const canon = typeof alias === 'string' ? alias : `${verb} ${sub}`;
  if (isLeaf(`${verb} ${sub}`)) return null;
  const rank = (k) => ({ list: 0, show: 1 }[k.split(' ').pop()] ?? 2);
  const keys = Object.keys(tree.leaves || {}).filter((k) => k.startsWith(`${canon} `) && k.split(' ').length === canon.split(' ').length + 1);
  return keys.length ? keys.sort((a, b) => rank(a) - rank(b)) : null;
}
function deepLeafKeys(verb, sub) {
  if (!_deep) {
    _deep = new Map();
    try {
      for (const key of Object.keys(require('./quoxCli/policy.js').loadTree().leaves || {})) {
        const w = key.split(' ');
        if (w.length !== 3) continue;
        const k = `${w[0]} ${w[1]}`;
        if (!_deep.has(k)) _deep.set(k, []);
        _deep.get(k).push(key);
      }
    } catch { /* no leaf tree: two-word matching only */ }
  }
  return _deep.get(`${verb} ${sub}`) || [];
}

// QUOXON-DELIGHT: "fun / cool / surprise me / what can you do" asks get the curated things-to-try set.
// "try" alone is deliberately not a trigger ("try to create a slot" is an ordinary lookup).
const TRY_INTENT = /\b(fun|cool|coolest|neat|awesome|fancy|delightful|surprise me|show off|impress\w*|what can (?:you|quox) do|things? to try|something to try|worth trying|favou?rites?|best commands?)\b/i;
let _try = null;
/** The things-to-try entries that still resolve to a real slash command or CLI leaf (a stale one is dropped, never shown). */
function tryThese() {
  if (!_try) {
    let entries = [];
    try { entries = require('../config/tryThese.json').entries || []; } catch { entries = []; }
    const names = new Set(loadTuiRegistry().filter((e) => e.status === 'active').flatMap((e) => [e.id, ...(e.aliases || [])]));
    _try = entries
      .filter((e) => (e.kind === 'tui' ? names.has(String(e.command).split(/[\s,]/)[0].replace(/^\//, '')) : realCli(e.command)))
      .map(({ command, hook }) => ({ command, hook }));
  }
  return _try;
}

/**
 * -> { tui: [{command, usage, desc}], cli: [{command, source}], matched: boolean }
 * Deterministic. Only active TUI commands and real CLI verbs are returned.
 */
// Perf (QUOXON 2026-10-29): every chat turn runs lookupCommands, and re-tokenising every TUI entry's description plus
// re-normalising every CLI verb per call cost ~40ms. Both are pure functions of the cached registry / tree, so memoise
// them per object identity (a reloaded registry or tree is a new object and rebuilds).
const _descCache = new WeakMap();
function entryTokens(e) {
  let c = _descCache.get(e);
  if (!c) { c = { id: norm(e.id), about: new Set([norm(e.id), ...toks(`${e.desc} ${e.detail || ''}`)]), descT: new Set(toks(`${e.desc} ${e.detail || ''}`)) }; _descCache.set(e, c); }
  return c;
}
const _verbCache = new WeakMap();
function verbDomains(tree) {
  let m = _verbCache.get(tree);
  if (!m) { m = new Set(Object.keys(tree).filter((v) => norm(v) === v.toLowerCase()).map((v) => v.toLowerCase())); _verbCache.set(tree, m); }
  return m;
}
// SCOUT 2026-11-30 (quox#1996, held case chatgen-scout-opportunities-qualify-held): "can you mark that finding as
// qualified?" names no group ("finding", not "opportunity"), so `quox opportunities qualify` was never offered. A WRITE
// subcommand that belongs to exactly one group (aliases with an identical subcommand list, opp and opportunities, count
// as one) is offered from its own word, ranked AFTER every leaf of a group the ask names. An ambiguous word (promote:
// notes and opportunities) is never guessed, nor a sub that is itself a group name or a synonym of another verb.
// Plain English reuses many of these words ("block port 22", "pull up the cert", "warm the caches"), so the word alone
// is not enough:
//  - "mark it as qualified": the sub's past participle right after "as" is the state being set; offered as is.
//  - the sub used as the ask's verb ("can you reassess", "please defer", sentence start): offered only when the
//    utterance ranker also puts that leaf in its top UNIQUE_SUB_RANK_TOP for the ask.
//  - no sub word, but two or more of a write leaf's own option words ("high value and medium effort" -> --value and
//    --effort of `opportunities score`), held by that one group only: offered on the same ranker condition.
const UNIQUE_SUB_RANK_TOP = 3;
const _uniqueSubs = new WeakMap();
function uniqueSubIndex(tree) {
  let idx = _uniqueSubs.get(tree);
  if (idx) return idx;
  idx = { forms: new Map(), opts: [] };
  try {
    const pol = require('./quoxCli/policy.js');
    const leaves = pol.loadTree().leaves || {};
    const groupsOf = new Map();
    for (const [verb, subs] of Object.entries(tree)) for (const s of Array.isArray(subs) ? subs : []) {
      if (!groupsOf.has(s)) groupsOf.set(s, []);
      groupsOf.get(s).push(verb);
    }
    const writeLeaf = (key) => Object.prototype.hasOwnProperty.call(leaves, key) && pol.classifyLeaf(key).class === 'write';
    for (const [sub, verbs] of groupsOf) {
      if (new Set(verbs.map((v) => JSON.stringify(tree[v]))).size !== 1) continue; // in two different groups: ambiguous
      if (Object.prototype.hasOwnProperty.call(tree, sub) || SYN[sub] || STOP.has(sub) || !/^[a-z]+$/.test(sub)) continue;
      const verb = verbs.find((v) => writeLeaf(`${v} ${sub}`));
      if (!verb) continue;
      for (const [f, past] of subForms(sub)) if (!idx.forms.has(f)) idx.forms.set(f, { key: `${verb} ${sub}`, past });
    }
    for (const key of Object.keys(leaves)) {
      const w = key.split(' ');
      if (w.length !== 2 || !writeLeaf(key)) continue;
      const opts = (leaves[key].options || []).map((o) => String(o.long || '').replace(/^--/, '')).filter((o) => /^[a-z]{4,}$/.test(o) && !STOP.has(o));
      if (opts.length >= 2) idx.opts.push({ key, verb: w[0], opts });
    }
  } catch { /* no leaf tree: no fallback */ }
  _uniqueSubs.set(tree, idx);
  return idx;
}
/** The forms a subcommand verb takes in an ask -> [[form, isPastParticiple]]: defer, defers, deferring, deferred. */
function subForms(sub) {
  const f = [[sub, false], [`${sub}s`, false], [`${sub}ing`, false], [sub.endsWith('e') ? `${sub}d` : `${sub}ed`, true]];
  if (/[^aeiou]y$/.test(sub)) f.push([`${sub.slice(0, -1)}ies`, false], [`${sub.slice(0, -1)}ied`, true]);
  if (/[^aeiou][aeiou][bdglmnprt]$/.test(sub)) f.push([`${sub}${sub.slice(-1)}ing`, false], [`${sub}${sub.slice(-1)}ed`, true]);
  return f;
}
const VERB_LEAD = new Set(['you', 'please', 'to', 'and', 'then', 'lets', 'just', 'now', 'also']);
/** -> ['group sub', ...] write leaves the ask names by their own verb or options alone (see the note above). */
function uniqueSubLeaves(query, tree) {
  const idx = uniqueSubIndex(tree);
  const state = [];
  const ranked = [];
  for (const clause of String(query || '').toLowerCase().replace(/[\u2019']/g, '').split(/[.?!;\n]+/)) {
    const w = clause.split(/[^a-z_]+/).filter(Boolean); // a code name (activate_workflow) is one word, not a verb
    w.forEach((word, i) => {
      const hit = idx.forms.get(word);
      if (!hit) return;
      const prev = i ? w[i - 1] : null;
      if (prev === 'as' && hit.past) state.push(hit.key);
      else if (!hit.past && (prev === null || VERB_LEAD.has(prev))) ranked.push(hit.key);
    });
  }
  const words = new Set(String(query || '').toLowerCase().split(/[^a-z]+/).filter(Boolean));
  const optHits = idx.opts.map((l) => ({ ...l, named: l.opts.filter((o) => words.has(o)) })).filter((l) => l.named.length >= 2);
  for (const l of optHits) {
    const others = optHits.filter((x) => x.verb !== l.verb && l.named.every((o) => x.named.includes(o)));
    if (!others.some((x) => JSON.stringify(tree[x.verb]) !== JSON.stringify(tree[l.verb]))) ranked.push(l.key);
  }
  let top = new Set();
  if (ranked.length) {
    try { top = new Set(require('./quoxCli/candidates.js').topCandidates(query, 5).candidates.slice(0, UNIQUE_SUB_RANK_TOP).map((c) => c.leaf)); } catch { top = new Set(); }
  }
  return [...new Set([...state, ...ranked.filter((k) => top.has(k))])];
}

// routeTextCap: routing reads only the first ROUTE_TEXT_MAX (4000) chars of an ask (turnToolSelection.js), and this
// runs on every turn from there, so it reads the same prefix: a 100k hostile ask costs what its first 4000 chars cost.
const LOOKUP_TEXT_MAX = 4000;
function lookupCommands(query, { max = 3 } = {}) {
  query = String(query || '');
  if (query.length > LOOKUP_TEXT_MAX) query = query.slice(0, LOOKUP_TEXT_MAX);
  const q = toks(query);
  const qs = new Set(q);
  const tree = loadTree();
  // `connect` is both /connect (AI providers + vault integrations) and `quox connect <url>` (another Quox server).
  // "connect my calendar" is neither: with no server or provider cue the word alone must not match either.
  if (qs.has('connect')) {
    const raw = String(query || '');
    const serverCue = /https?:\/\/|\b(?:other|another|remote)\s+(?:machine|server|instance|quox)|\bquox\b[^.?!]{0,40}\b(?:server|machine|instance|running)\b/i.test(raw);
    const providerCue = /\b(?:openai|anthropic|claude|ollama|gemini|providers?|api\s*keys?|keys?|vault|integrations?)\b/i.test(raw);
    if (!serverCue && !providerCue && q.some((w) => w !== 'connect')) return { tui: [], cli: [], matched: false };
    if (serverCue && !providerCue) {
      const url = (raw.match(/https?:\/\/[^\s<>"'),]+/) || [])[0];
      return { tui: [], cli: [{ command: `quox connect ${url || '<url>'}`, source: 'cli-tree' }], matched: true };
    }
  }
  const setting = settingLeaf(query);
  if (setting && realCli(setting, tree)) return { tui: [], cli: [{ command: setting, source: 'setting' }], matched: true };
  const share = mailShareLeaf(query);
  if (share && realCli(share, tree)) return { tui: [], cli: [{ command: share, source: 'mail-share' }], matched: true };
  const tui = loadTuiRegistry().filter((e) => e.status === 'active');
  const scored = [];
  // Domain nouns the user named that are CLI groups (calendar, slot...): a TUI match must be
  // about that domain, or "connect my calendar" would suggest /connect (model providers).
  // Only a verb named as itself is a domain: 'setup' normalises to 'create' and must not turn every
  // "create ..." ask into a domain-less one (#913: "create a QuoxPlan stream" fell through to /clear).
  const vd = verbDomains(tree);
  const domains = [...qs].filter((w) => vd.has(w));
  for (const e of tui) {
    let score = 0;
    if (domains.length) {
      if (!domains.some((d) => entryTokens(e).about.has(d))) continue;
    }
    const id = entryTokens(e).id;
    if (qs.has(id)) score += 4;
    for (const a of e.aliases || []) if (qs.has(norm(a))) score += 3;
    const descT = entryTokens(e).descT;
    for (const w of qs) if (w !== id && descT.has(w)) score += 1;
    if (score >= 4) scored.push({ e, score });
  }
  scored.sort((a, b) => b.score - a.score || a.e.id.localeCompare(b.e.id));
  const out = { tui: [], cli: [], matched: false };
  if (TRY_INTENT.test(String(query || ''))) {
    const t = tryThese();
    if (t.length) { out.try = t; out.matched = true; return out; }
  }
  const seenCli = new Set();
  let cap = max;
  const pushCli = (command, source) => { if (!seenCli.has(command) && out.cli.length < cap && realCli(command, tree)) { seenCli.add(command); out.cli.push({ command, source }); } };
  // fleet-recipe-reboot-check (ev_mwdphr7u_958fc3): a ready-made check, runbook or recipe for the servers is a fleet
  // recipe; "reboot check" shares no word with `fleet recipe`, so lead with it (the named built-in first).
  const recipe = require('./fleetRecipeAsk.js').fleetRecipeAsk(query);
  if (recipe) {
    if (recipe.name) pushCli(`quox fleet recipe show ${recipe.name}`, 'fleet-recipe');
    pushCli('quox fleet recipe list', 'fleet-recipe');
  }
  for (const { e } of scored.slice(0, 1)) {
    const name = nameArg(query, e.id);
    out.tui.push({ command: fill(e.usage, name), usage: e.usage, desc: e.desc });
    for (const m of String(e.detail || '').matchAll(/`(quox [^`]+)`/g)) pushCli(fill(m[1], name), 'tui-detail');
  }
  // CLI leaves: verb match, then subcommand match
  // "who created it / created by" asks for an author (a read), not for the `create` leaf.
  const qsSub = /\b(?:who|when|what|which)\s+(?:\w+\s+)?created\b|\bcreated\s+by\b/i.test(String(query || '')) ? new Set([...qs].filter((w) => w !== 'create')) : qs;
  const leaves = [];
  // qortex/chatgen-brain-status (ev_mwileb6p_48ff2d): "show me my brain status? ... how many sources" hit `brain source`,
  // `brain sources` and `brain status` at one score and tree order led with `brain source`. A subcommand the ask says
  // right after its group word ("brain status") is the one it named, so that pair outranks a word met elsewhere.
  const rawWords = String(query || '').toLowerCase().split(/[^a-z0-9-]+/).filter(Boolean).map(norm);
  const productGroups = new Set(String(query || '').toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length > 5 && w.startsWith('quox')).map(norm).filter((w) => !w.startsWith('quox')));
  const askIds = idGroups(query);
  const ownsId = (verb) => askIds.some((p) => verb.toLowerCase().startsWith(p));
  const saidAsPair = (verb, sub) => rawWords.some((w, i) => i > 0 && w === norm(sub) && rawWords[i - 1] === norm(verb));
  for (const [verb, subs] of Object.entries(tree)) {
    if (!qs.has(norm(verb)) && !(GROUP_ALIAS[verb] || []).some((w) => qs.has(w))) continue;
    const list = Array.isArray(subs) && subs.length ? subs : [null];
    let anySub = false;
    for (const sub of list) {
      // #913: a sub named like its group ("plan plan") is not matched by the group word itself.
      const s = sub ? (norm(sub) !== norm(verb) && qsSub.has(norm(sub)) ? (saidAsPair(verb, sub) ? 3.5 : 3) : 0) : 1;
      if (sub && s) anySub = true;
      // SCOUT 2026-11-30 (ev_mx3ewvee_f67a1e): a matched sub that is a CLI group ALIAS (`signal ideas` for `signal
      // proposals`) is not runnable; offer the canonical group's runnable leaves, list first, never the bare group.
      const aliasLeaves = sub && s ? aliasGroupLeaves(verb, sub) : null;
      if (aliasLeaves) {
        aliasLeaves.forEach((key, i) => leaves.push({ verb, sub: key.split(' ').slice(1).join(' '), s: s - i * 0.01, noName: true }));
        continue;
      }
      leaves.push({ verb, sub, s: s && ownsId(verb) ? s + 1 : s });
    }
    // journey-vault-folder-tidy-held (ev_mwdtet7f_4f1ccb): the command tree stops at two words, so "make / rename /
    // delete a vault folder" ranked `vault create` and `vault delete` (credentials) and never `vault folder create`.
    // A three-word leaf whose middle and last words the ask both names outranks the two-word match.
    for (const sub of list) {
      if (!sub || !qsSub.has(norm(sub))) continue;
      for (const key of deepLeafKeys(verb, sub)) {
        const last = key.split(' ')[2];
        if (qsSub.has(norm(last))) { anySub = true; leaves.push({ verb, sub: `${sub} ${last}`, s: 4 }); }
      }
    }
    // #913: the ask is only the group ("quox plan") and no subcommand matched: the group itself is the answer.
    if (list[0] !== null && !anySub && q.length && q.every((w) => w === norm(verb))) leaves.push({ verb, sub: null, s: 2 });
    // plugins/plugins-tool-detail: "read / details of / who created <thing>" names the group but no subcommand word
    // ('get' is a stop word, and read/details are not synonyms of it), so the lookup returned nothing and the turn
    // guessed `quox tool custom get`. A read-intent ask on a matched group offers its real read leaves, get first.
    if (list[0] !== null && !anySub && READ_INTENT.test(String(query || ''))) {
      for (const [sub, s] of [['get', 2], ['list', 1]]) if (list.includes(sub)) leaves.push({ verb, sub, s, noName: true });
    }
    // SCOUT 2026-11-23 (signal proofs ev_mwtmjpqm, ev_mwtmi2ug): "What has QuoxSignal picked up lately?" names the
    // product but no subcommand word, so nothing came back and chat guessed agents and malformed paths. A group named
    // as its product (quox + group) with no subcommand matched offers that group's own subcommands, so the turn sees
    // the real menu instead of inventing one.
    else if (list[0] !== null && !anySub && productGroups.has(norm(verb))) {
      // SCOUT 2026-11-24 (ev_mwu4i1fw): offer runnable leaves, never a bare group (`quox signal items` is refused as
      // unknown); a group's own leaves, list first, then show, then the rest.
      const rank = (k) => ({ list: 0, show: 1 }[k.split(' ')[2]] ?? 2);
      let n = 0;
      for (const sub of list) {
        const deep = deepLeafKeys(verb, sub).slice().sort((a, b) => rank(a) - rank(b));
        if (deep.length) for (const key of deep) { leaves.push({ verb, sub: key.split(' ').slice(1).join(' '), s: 0.5, noName: true }); n++; }
        else if (isLeaf(`${verb} ${sub}`)) { leaves.push({ verb, sub, s: 0.5, noName: true }); n++; }
      }
      cap = Math.max(cap, Math.min(n, 12)); // the whole small menu, so sources, items or stats are not cut off
    }
  }
  leaves.sort((a, b) => b.s - a.s);
  for (const l of leaves.filter((x) => x.s > 0).slice(0, cap)) {
    // qortex/brain-note-count: append a name only to a leaf that takes a positional argument, and
    // never the subcommand itself ("brain status status", "status total" were invented this way).
    const leafKey = `${l.verb}${l.sub ? ` ${l.sub}` : ''}`;
    const args = leafDetails(leafKey)?.arguments || [];
    const takesArg = args.length > 0;
    const raw = takesArg && !l.noName ? nameArg(query, l.verb) : null;
    // ...nor a sibling subcommand of the same group ("brain source status": `status` is `brain status`, not a source type).
    const sibs = Array.isArray(tree[l.verb]) ? tree[l.verb] : [];
    let name = raw && (!l.sub || norm(raw) !== norm(l.sub)) && !sibs.some((x) => norm(x) === norm(raw)) ? raw : null;
    // quox#1505: never a name in an id slot; the ask's id, else the placeholder when the ask named the thing.
    if (takesArg && !l.noName && isIdArg(args[0].name)) name = idFor(query, args[0].name, l.verb) || (name ? `<${args[0].name}>` : null);
    pushCli(`quox ${leafKey}${name ? ` ${name}` : ''}`, 'cli-tree');
  }
  // quox#1996: a write leaf named only by its own verb or options comes after every leaf of a group the ask named, and
  // only fills a free slot, so it never displaces or reorders those. A word a named group's leaf already used
  // ("rename the vault folder" -> `vault folder rename`) is not offered again under another group.
  for (const key of uniqueSubLeaves(query, tree)) {
    const sub = key.split(' ')[1];
    if (out.cli.some((c) => c.command.replace(/^quox\s+/, '').split(/\s+/).includes(sub))) continue;
    pushCli(`quox ${key}`, 'unique-sub');
  }
  // CONTACTS-Q 2026-11-23: the tree stops at two words, so a matched key can be a group with no action of its own
  // (`contacts scheduled`, refused by quox_cli as no such leaf) or a group whose own action writes (`contacts
  // settings`). A bare group is replaced by its read child; a writing group action keeps its place after the child.
  // A group offered as a product's menu (QuoxSignal -> signal) is left as the menu. Added children never push an
  // earlier match out of the list.
  out.cli = out.cli.flatMap((c) => {
    const key = c.command.replace(/^quox\s+/, '');
    // Only a bare two-word key (`contacts scheduled`) can be a group; an entry carrying a name or id from the ask is a
    // runnable leaf already, and its text must never become a cache key (a 100k ask would grow the cache per turn).
    if (c.source !== 'cli-tree' || !/^[a-z][a-z-]* [a-z][a-z-]*$/.test(key) || productGroups.has(norm(key.split(' ')[0]))) return [c];
    const rc = readChildOf(key);
    if (!rc || seenCli.has(`quox ${rc.child}`)) return [c];
    seenCli.add(`quox ${rc.child}`);
    const child = { command: `quox ${rc.child}`, source: 'cli-tree' };
    return rc.isLeaf ? [child, c] : [child];
  });
  out.matched = out.tui.length > 0 || out.cli.length > 0;
  return out;
}

// VAULT-OAUTH P4 (proof vault-connect-cli-mint-github, VULCAN 2026-11-23): a question about a connect link (how long it
// stays valid, could someone else use it) is answered from this read, never quoted from connect_link's description and
// never by minting a link. The facts are the same constants that build that description (lib/connectChatTools.js).
const CONNECT_FACT_LEAVES = new Set(['vault connect', 'vault connect status']);
function connectLinkFacts() { return [...require('./connectChatTools.js').CONNECT_LINK_FACTS]; }

/** For a two-word key that is not a runnable read (a bare group, or a group whose own action writes): its first read
 * child among list, show, status, and whether the key itself is a runnable (writing) leaf. Null otherwise. */
// Memoised: the vendored tree is static for the process, and the lookup runs on every chat turn, so the per-key
// classification must not repeat (routeTextCap holds lookupCommands under 100 ms on a 100k hostile ask).
const _readChild = new Map();
function readChildOf(key) {
  if (_readChild.has(key)) return _readChild.get(key);
  let out = null;
  try {
    const pol = require('./quoxCli/policy.js');
    const leaves = pol.loadTree().leaves || {};
    const isLeaf = Object.prototype.hasOwnProperty.call(leaves, key);
    if (!isLeaf || pol.classifyLeaf(key).class !== 'read') {
      for (const c of ['list', 'show', 'status']) {
        const child = `${key} ${c}`;
        if (Object.prototype.hasOwnProperty.call(leaves, child) && pol.classifyLeaf(child).class === 'read') { out = { child, isLeaf }; break; }
      }
    }
  } catch { out = null; }
  _readChild.set(key, out);
  return out;
}

/** A leaf's options and arguments from the vendored CLI tree, or null (never-class leaves give only the refusal). */
function leafDetails(leafPath) {
  try {
    const { loadTree: lt, classifyLeaf } = require('./quoxCli/policy.js');
    const key = String(leafPath || '').replace(/^quox\s+/, '').trim().toLowerCase().replace(/\s+/g, ' ');
    const leaf = lt().leaves[key];
    if (!leaf) return null;
    const cls = classifyLeaf(key);
    if (cls.class === 'never') return { leaf: `quox ${key}`, class: 'never', reason: cls.reason };
    const { refusedOption } = require('./quoxCli/validate.js');
    // Path-valued flags (--out, --file ...) are real CLI flags that quox_cli will not pass from chat. Say so, so chat
    // never claims the flag does not exist (probe #51); credential and identity flags stay unlisted.
    const termOnly = (leaf.options || []).filter((o) => o.long && /filesystem/.test(refusedOption(o.long, key) || '')).map((o) => ({ flag: o.long, takes: o.value === 'none' ? 'nothing (a true/false flag)' : o.value, why: 'a real flag the user can run in their own terminal; chat cannot pass it (it names a file path on the server)' }));
    return {
      leaf: `quox ${key}`,
      class: cls.class,
      description: leaf.description || '',
      arguments: (leaf.args || []).map((a) => ({ name: a.name, required: !!a.required, variadic: !!a.variadic })),
      options: (leaf.options || []).filter((o) => o.long && !refusedOption(o.long, key)).map((o) => ({ flag: o.long, takes: o.value === 'none' ? 'nothing (a true/false flag)' : o.value, required: !!o.mandatory })),
      ...(termOnly.length ? { terminal_only_options: termOnly } : {}),
      ...(CONNECT_FACT_LEAVES.has(key) ? { facts: connectLinkFacts() } : {}),
    };
  } catch { return null; }
}

// SEER ruling 2026-10-29: a credential verb (signup, login, connect) is handed to the user's terminal. Chat proposes the
// exact governed command, never asks for or handles a password, and never puts a secret in argv (--password-stdin or the
// prompt). The policy text mirrors services/auth/utils/passwordValidation.js (pinned by test/credentialHandoff.test.js).
const PASSWORD_POLICY = 'Password policy: at least 12 characters (at most 256), with an uppercase letter, a lowercase letter, a number and a special character.';
const CRED_NOTE = 'Credential verb: hand it to the user\'s own terminal. Give the exact command below and tell them to type the password there when prompted (or pipe it with --password-stdin). Never ask for a password in chat, never put one in a command\'s arguments, and do not call quox_cli for it (it refuses these verbs).';
function credentialHandoff(query) {
  const q = String(query || '');
  const SIGNUP = /\b(?:sign\s*up|sign\s+me\s+up|signup|register)\b|\b(?:create|make|add|new|set\s*up)\b[^.?!]{0,40}\b(?:account|user|login)\b|\b(?:account|user)\b[^.?!]{0,30}\b(?:create|new)\b/i;
  const CONNECT = /\bconnect\b[^.?!]{0,60}(?:https?:\/\/|\bquox\b[^.?!]{0,40}\b(?:server|machine|instance|running)\b|\b(?:other|another|remote)\s+(?:machine|server|instance))/i;
  const LOGIN = /\b(?:sign|log)\s*(?:me\s+)?in(?:to)?\b|\blog\s*in\b|\bquox\s+login\b|\bauthenticate\b/i;
  let cli;
  let extra;
  if (CONNECT.test(q)) {
    cli = [{ command: 'quox connect <url>', source: 'credential-handoff' }];
    extra = 'It probes the server, prints the certificate SHA256 fingerprint for the user to compare with `quox server status` on that server, trusts it for that one profile only after a yes (or `--fingerprint <sha256>`), then signs in with a password prompt.';
  } else if (SIGNUP.test(q)) {
    cli = [{ command: 'quox signup --email <email> --name "<display name>" --password-stdin', source: 'credential-handoff' }];
    extra = 'Run it in the terminal and type the password at the prompt (one line on stdin).';
  } else if (LOGIN.test(q)) {
    cli = [{ command: 'quox login', source: 'credential-handoff' }];
    extra = 'It prompts for email and password in the terminal. `quox whoami` shows the current session.';
  } else return null;
  return { success: true, matched: true, tui: [], cli, handoff: 'terminal', policy: cli[0].command.startsWith('quox signup') ? PASSWORD_POLICY : undefined, note: cli[0].command.startsWith('quox signup') ? `${PASSWORD_POLICY} State this policy alongside the command. ${CRED_NOTE} ${extra}` : `${CRED_NOTE} ${extra}` };
}

const quox_command_lookup = {
  name: 'quox_command_lookup',
  description: 'Find the exact real Quox command for something the user wants to do: the TUI slash command and the `quox` CLI form, from the generated command registries. Use it whenever you cannot do the thing yourself or the user asks how, and give the user the command it returns. Also answers "fun / cool / surprise me / what can you do" asks with a curated, verified things-to-try set (there is no "fun" category to mention). Also searches the quoxpert skills (the exact verbs per domain) and returns the matching sections as `quoxpert`. Read-only.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What the user wants to do, in their words (e.g. "create slot QUOX1").' },
      leaf: { type: 'string', description: 'Optional: an exact command (e.g. "contacts list") to get its options and arguments.' },
      domain: { type: 'string', description: 'Optional: a quoxpert domain (see the list in your prompt, e.g. "cli", "quoxplan") to read that domain\'s skill: the exact quox verbs for the area.' },
    },
    required: [],
  },
  execute: async (input) => {
    const q = input && typeof input.query === 'string' && !(input && input.leaf) && !(input && input.domain) ? input.query.slice(0, 300) : '';
    return withSuggestOnly(q, withRunnableLeaves(await lookupResult(input)));
  },
};

// QUOXON CHAT-LEAF (2026-11-10): the lookup found the right READ leaf and chat handed it to the user instead of running it
// (qortex/chatgen-brain-status: "Running `quox brain sources` in your terminal will give you..."). A read leaf is runnable
// here through quox_cli; the offer widens to quox_cli on that signal (turnToolSelection noteToolResult). Writes never
// auto-run: they get no run_with and go through quox_cli_write's approval card.
const RUN_NOTE = 'A command of class read here runs in chat: call quox_cli with its run_with input now and answer the user from its output (hand the command over only when they asked how to run it themselves). A write command is never run directly: quox_cli_write raises the approval card for the user.';
// journey-wazuh-incident-loop (run_mwgem9wg, 2026-11-14): the lookup returned the claim WRITE leaf with only "Give the
// user these exact commands", so chat said it was read-only and handed over `quox monitoring incidents claim`. A write
// leaf names its governed path (write_with: quox_cli_write, which runs it as the user or raises their approval card);
// it is never run_with, and the leaf policy and approval gate still decide.
const WRITE_NOTE = 'A command of class write is a change: when the user asked for that change, call quox_cli_write with its write_with input (plus the positionals and args the leaf needs) now. It runs as them or raises their approval card; do not say you are read-only and do not hand them the command (only when they asked how to run it themselves).';
function withRunnableLeaves(r) {
  if (!r || !Array.isArray(r.leaf_details) || r.handoff === 'terminal') return r;
  let any = false;
  let anyWrite = false;
  for (const d of r.leaf_details) {
    if (!d || typeof d.leaf !== 'string') continue;
    const path = d.leaf.replace(/^quox\s+/, '').trim().split(/\s+/).filter(Boolean);
    if (!path.length) continue;
    if (d.class === 'read') { d.run_with = { tool: 'quox_cli', input: { path } }; any = true; }
    else if (d.class === 'write') { d.write_with = { tool: 'quox_cli_write', input: { path } }; anyWrite = true; }
  }
  if (anyWrite) r.note = r.note ? `${WRITE_NOTE} ${r.note}` : WRITE_NOTE;
  if (any) r.note = r.note ? `${RUN_NOTE} ${r.note}` : RUN_NOTE;
  return r;
}

// QORTEX 2026-11-12 (proof case chatgen10-research-domains-list, ev_mwdrkgkh_d8ae23): "which sites is the research
// agent allowed to trust? is that our own list or the default?" got `quox agent list` here (the word "agent") and the
// turn named no domains, while the utterance ranker had research domains list on top by a clear lead; a long question
// only kept it under strongCliMatch's share bar. When the ranker's top leaf is a READ in a group the ask names, leads
// the runner-up by the same margin strongCliMatch uses, and the word matcher offered nothing in that group, the lookup
// offers that leaf first. Writes never come from here: they stay with the word matcher and quox_cli_write's card.
const UTTERANCE_LEAD_MARGIN = 1.1;
const GENERIC_LEAF_WORDS = new Set(['list', 'get', 'show', 'status', 'read', 'search', 'count']);
// Does the ask name an id? A 26-character Quox id or ULID (bare or with a short prefix: ENG_, FND_, prp_; '_' is a word character, so a
// plain \b never fires before a prefixed one, VULCAN on bfeab7be1), 8+ hex, or a UUID. Flat patterns, linear time.
function asksWithId(query) {
  return /(?:^|[^A-Za-z0-9])(?:[A-Za-z]{2,5}_)?[0-9A-Z]{26}\b|\b[0-9a-f]{8,}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-/i.test(String(query || ''));
}
function utteranceReadLead(query, cli) {
  try {
    const r = require('./quoxCli/candidates.js').topCandidates(query, 2);
    if (r.source !== 'utterances' || !r.candidates.length) return null;
    const [a, b] = r.candidates;
    if (a.class !== 'read') return null;
    if (b && a.score < b.score * UTTERANCE_LEAD_MARGIN) return null;
    const parts = a.leaf.split(' ');
    const group = parts[0];
    // chatgen16-kuma-sla-reports (run_mwghmpcs_4a5ebe00762c): people say "uptime SLA reports", not "kuma". The ask
    // must name the group or one of the leaf's own subcommand words (sla), never only a generic verb (list, get).
    const qt = toks(query);
    const named = parts.some((p, i) => (i === 0 || !GENERIC_LEAF_WORDS.has(p)) && qt.includes(norm(p)));
    if (!named) return null;
    // A same-group entry from the word matcher normally wins. But when the ranker leads by 2x or more and that exact
    // leaf is not already listed, the word matcher's guess loses (proof ev_mwgrltqa_1a83b1: "did that whole batch go in
    // cleanly" matched `quox notes batch came`, a non-leaf, over import-status at 44.3 vs 19.4).
    const listed = cli.some((c) => String(c.command).replace(/^quox\s+/, '').startsWith(a.leaf));
    const strong = !b || a.score >= b.score * 2;
    if (listed) return null;
    // QORTEX-VNEXT (ev_mwowkne4_4f5900): a same-group word match that needs an id the ask never gives (`brain note`
    // on "how many notes ...") is a guess from one word, so it does not hold back the ranker's read lead.
    const hasId = asksWithId(query);
    const needsId = (c) => {
      // The word matcher may list the usage form (`quox brain note <id>`): the placeholder itself says an id is needed.
      if (/<[^>]*\bid>/i.test(String(c.command))) return true;
      const d = leafDetails(String(c.command).replace(/\s+[<[].*$/, ''));
      return !!(d && Array.isArray(d.arguments) && d.arguments.some((x) => x.required && /(^|_)id$/i.test(String(x.name))));
    };
    if (cli.some((c) => String(c.command).split(/\s+/)[1] === group && (hasId || !needsId(c))) && !strong) return null;
    return leafDetails(a.leaf) ? a.leaf : null;
  } catch { return null; }
}

const SUGGEST_ONLY_NOTE = 'suggest_only commands exist but are never run from chat (quox_cli and quox_cli_write refuse them): when one is what the user asked for, give them the exact command to run in their own terminal, preferring its link (a one-time browser link, so a secret never touches chat). Never tell them the command does not exist.';
function suggestOnlyFor(q) {
  try { return require('./quoxCli/candidates.js').suggestOnlyCandidates(q); } catch { return []; }
}
function rankedLeafFor(q) {
  try {
    const c = require('./quoxCli/candidates.js');
    const strong = c.strongCliMatch(q);
    if (strong) return strong.leaf;
    const named = c.leafNamedMatch(q);
    return named ? named.leaf : null;
  } catch { return null; }
}
function withSuggestOnly(q, r) {
  if (!q || !r || r.success === false || r.handoff === 'terminal' || r.try) return r;
  const s = suggestOnlyFor(q);
  if (!s.length) return r;
  const out = { ...r, matched: true, suggest_only: s.map((x) => ({ command: x.usage, why_not_from_chat: x.reason, description: x.description, ...(x.link ? { link: x.link.usage } : {}) })) };
  out.note = r.matched ? `${r.note || ''} ${SUGGEST_ONLY_NOTE}`.trim() : SUGGEST_ONLY_NOTE;
  // The browser-link twin mints a link for the signed-in person and the server refuses it to an agent: it is the
  // person's own command too, so it carries no write_with for chat to try.
  const links = new Set(s.filter((x) => x.link).map((x) => `quox ${x.link.leaf}`));
  if (Array.isArray(out.leaf_details)) out.leaf_details = out.leaf_details.map((d) => (d && links.has(d.leaf) && d.write_with ? (({ write_with, ...rest }) => ({ ...rest, person_runs: true }))(d) : d));
  return out;
}

async function lookupResult(input) {
    const q = input && typeof input.query === 'string' ? input.query.slice(0, 300) : '';
    const leafIn = input && typeof input.leaf === 'string' ? input.leaf.slice(0, 120) : '';
    const domIn = input && typeof input.domain === 'string' ? input.domain.trim().toLowerCase().replace(/^quoxpert-/, '').slice(0, 60) : '';
    const xp = require('./quoxpertSkills.js');
    if (domIn) {
      const b = xp.domainBody(domIn, q);
      if (!b) return { success: false, error: `unknown quoxpert domain '${domIn}'. Valid domains: ${xp.listDomains().map((d) => d.domain).join(', ')}` };
      return { success: true, matched: true, tui: [], cli: [], quoxpert: [b], note: 'This is the quoxpert skill for the domain. Give the user the exact verbs from it; never name a command it does not show.' };
    }
    if (!q && !leafIn) return { success: false, error: 'query or domain is required' };
    const cred = q && !leafIn ? credentialHandoff(q) : null;
    if (cred) return cred;
    const details = [];
    const d0 = leafIn ? leafDetails(leafIn) : null;
    if (d0) details.push(d0);
    const r = q ? lookupCommands(q) : { tui: [], cli: [], matched: false };
    const lead = q && !leafIn && !r.try ? utteranceReadLead(q, r.cli) : null;
    if (lead) { r.cli = [{ command: `quox ${lead}`, source: 'utterances' }, ...r.cli].slice(0, 3); r.matched = true; }
    // QUOXON-CLI (owner, live: "connect my gmail" -> "Say there is no command for it"): before the word matcher's
    // "no command" stands, the full leaf index is asked too: the utterance ranker's leaf when it matches strongly or
    // by the leaf's own words, and a never leaf as suggest-only (with its browser-link twin, vault connect).
    const suggest = q && !leafIn && !r.try ? suggestOnlyFor(q) : [];
    if (q && !leafIn && !r.try && !r.cli.length) {
      const add = [];
      for (const s of suggest) if (s.link) add.push(`quox ${s.link.leaf}`);
      const ranked = rankedLeafFor(q);
      if (ranked) add.push(`quox ${ranked}`);
      const uniq = [...new Set(add)].slice(0, 3);
      if (uniq.length) { r.cli = uniq.map((command) => ({ command, source: 'utterances' })); r.matched = true; }
    }
    for (const c of r.cli) { const d = leafDetails(c.command); if (d && !details.some((x) => x.leaf === d.leaf)) details.push(d); }
    if (details.length) r.leaf_details = details;
    if (details.length && !r.matched) return { success: true, matched: true, tui: [], cli: [], leaf_details: details, note: 'Use only the options listed here. terminal_only_options are REAL flags chat cannot pass: tell the user to add them when they run the command in their own terminal, never say they do not exist.' };
    const xpHits = q ? xp.searchSections(q) : [];
    if (xpHits.length && !r.try) {
      const hasCmd = r.matched && (r.tui.length || r.cli.length);
      return { success: true, matched: true, tui: r.tui || [], cli: r.cli || [], ...(details.length ? { leaf_details: details } : {}), quoxpert: xpHits, note: hasCmd ? 'Give the user these exact commands; the quoxpert sections add context. Never name a command that is not listed here or in another tool result.' : 'No registry command matched, but these quoxpert skill sections do. Give the user the exact verbs they show; never name a command they do not show.' };
    }
    if (!r.matched) return { success: true, matched: false, tui: [], cli: [], note: 'No TUI or CLI command matches that. Say there is no command for it; do not invent one.' };
    if (r.try) return { success: true, matched: true, tui: [], cli: [], try: r.try, note: 'These are hand-picked, verified things to try. Answer with the list: each command exactly as written with its hook in your own warm words. Say what makes it fun; no category preamble, do not mention a missing "fun" category, and do not add commands that are not listed here.' };
    return { success: true, matched: true, ...r, note: 'Give the user these exact commands. Never name a command that is not listed here or in another tool result.' };
}

module.exports = { utteranceReadLead, asksWithId, credentialHandoff, PASSWORD_POLICY, lookupCommands, settingLeaf, loadTuiRegistry, nameArg, realCli, quox_command_lookup, tokens: toks, normWord: norm };
