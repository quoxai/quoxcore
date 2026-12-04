'use strict';

/**
 * loopPlan.js — QLOOP chat-created loops (owner mission 2026-10-25).
 *
 * Live failure A: chat created a loop objective with NO capability_scope, filed a before_start approval, the owner
 * approved, and only then did the engine refuse ("capability_scope is missing or not a list"). Live failure B: a loop
 * create was rejected and chat silently retried as a planned (DAG) objective. This module is the pure brain that fixes
 * both at the chat boundary:
 *
 *   deriveLoopScope()   goal text (+ exit predicate) -> a non-empty capability_scope in the loop backend's tool
 *                       vocabulary, using the same recipe catalog loop_suggest uses (loopSuggest.js)
 *   validateLoopSpec()  the engine's own acceptance rules, checked BEFORE anything is created or any approval filed
 *   detectLoopIntent()  "keep going until X / run it as a loop / every N minutes" -> loop vs schedule, reusing the
 *                       loop_suggest schedule-vs-loop gate (explicit loop wording beats a cadence word)
 *
 * No I/O. Scope entries are least-privilege: read-only unless the matched recipe genuinely needs to change things, and
 * the human reviews the scope on the approval card either way.
 */

const { RECIPE_CATALOG, looksLikeSchedule } = require('./loopSuggest.js');

const READ_ONLY = ['Read', 'Grep', 'Glob'];
const CODE_EDIT = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'];
// Recipes whose work is changing code; every other recipe stays read-only plus whatever the text asks for.
const MUTATING_RECIPES = new Set(['migration', 'fix-loop', 'security-audit-fix', 'seo-sweep', 'backlog-drain']);

const URL_RE = /\bhttps?:\/\/\S+/i;
const WEB_CUE_RE = /\b(health|healthz|endpoint|status page|uptime|website|web ?site|url|page responds?|http)\b/i;
// A goal that names file tools ("use Glob ... count the files") keeps them even when a web cue ("health") is present.
const FILE_TOOL_NAME_RE = /\b(Read|Grep|Glob)\b/g;
const FILE_CUE_RE = /\b(?:files?|director(?:y|ies)|folders?)\b/i;
// QLOOP (2026-10-25): goals that change files or run commands need Write / Bash; the read-only default killed them.
const WRITE_CUE_RE = /\b(?:write|save|create|generate|produce|append|store)\b[^.\n]{0,80}?(?:\bfile\b|\bto\s+\S*\/\S+|\S+\.(?:md|txt|json|csv|log|yaml|yml|html|js|py)\b)/i;
const SHELL_CUE_RE = /\b(?:run|execute|invoke)\b[^.\n]{0,60}?(?:\bcommands?\b|\bscripts?\b|\bshell\b|\bbash\b|\bnpm\b|\bgit\b|\bdocker\b|\btests?\b|\bmake\b|`)|\b(?:in a shell|via the shell|using bash|with bash)\b|\b(?:with|using|via|by running|running)\s+(?:the\s+)?`?(?:df|du|ps|ls|cat|curl|uptime|free|top|vmstat|iostat|systemctl|journalctl|docker|git|npm|node|python3?|pip|grep|awk|sed|sha256sum|md5sum|wc|stat|uname|hostname|ping|dig|nslookup|ss|netstat|kubectl|make)\b/i;
const NO_SHELL_RE = /\b(?:no shell|without (?:a |the )?(?:shell|bash)|not (?:use )?(?:a |the )?(?:shell|bash)|don'?t use (?:a |the )?(?:shell|bash)|do not use (?:a |the )?(?:shell|bash))\b/i;
const WAIT_CUE_RE = /\b(\d+\s*(?:second|sec|minute|min|hour)s?\s*apart|apart|between (?:each|checks?)|wait|sleep|pause|every\s+\d+\s*(?:second|sec|minute|min|hour)s?)\b/i;

// LOOP-DURABLE (2026-10-26, ladder round 2 L4): a core-local loop has no MCP tools, so a goal that ends in an outward
// effect ("post it to my inbox") is carried out by the RUNNER as an ACTION the model asks for on its last line (tasks
// service loopActions.js). The allow-list and policy live there; this table is the planner's cue -> scope entry map and
// the run-rules wording. Keep the tool names in step with services/tasks/lib/loopActions.js ACTION_POLICY.
const ACTION_DOCS = {
  // QLOOP mail watch (2026-10-26): read-only mail access for a loop, performed by the runner (tasks loopMail.js).
  mail_search: { example: '{"from":"Jacob UpCloud","since":"2026-10-26T14:00:00Z","limit":5}', describe: 'search the synced mailbox (read-only: sender, subject, time, short snippet)', approval: false },
  create_inbox_item: { example: '{"title":"...","kind":"info","description":"..."}', describe: 'post an item to the inbox', approval: true },
  send_notification: { example: '{"channel":"inbox","recipient":"me","title":"...","message":"..."}', describe: 'send a notification', approval: true, approvalNote: 'external channels need approval; a notice to your own inbox does not' },
  notesq_create: { example: '{"title":"...","markdown":"..."}', describe: 'save a note', approval: false },
};
const ACTION_CUES = [
  ['create_inbox_item', /\b(?:post(?:ed|s|ing)?|send(?:ing)?|sent|put|drop(?:ped)?|file[ds]?|add(?:ed)?|deliver(?:ed)?|leave|left|push(?:ed)?)\b[^.\n]{0,80}?\b(?:to|in|into|on)\s+(?:my|your|the|our)\s+inbox\b/i],
  ['send_notification', /\b(?:send|give|push)\s+me\s+(?:a\s+)?(?:notification|alert)\b|\bsend\s+(?:a\s+)?notification\b/i],
  ['notesq_create', /\b(?:save|add|write|put|record|store|file)\b[^.\n]{0,60}?\b(?:to|in|into|as)\s+(?:a\s+|my\s+|the\s+)?notes?\b/i],
];

/** The ACTION scope entries a goal implies ("post it to my inbox" -> create_inbox_item). */
function actionScopeFor(text) {
  const t = String(text || '');
  return ACTION_CUES.filter(([, re]) => re.test(t)).map(([tool]) => tool);
}

/** The allow-listed ACTIONs a scope grants (plain or mcp__quox__ spelling). */
function actionsInScope(scope) {
  const names = new Set((Array.isArray(scope) ? scope : []).filter((x) => typeof x === 'string').map((x) => x.trim().replace(/\(.*$/, '').replace(/^mcp__quox__/, '')));
  return Object.keys(ACTION_DOCS).filter((a) => names.has(a));
}

function uniq(list) {
  return Array.from(new Set(list));
}

// QLOOP mail watch (owner demo 2026-10-26): "sit and watch and wait for an email from Jacob at UpCloud". A wait/watch cue
// that points at the FUTURE ("wait for", "tell me when") plus a mail noun "from X" is a mail watch. Reading or sending
// mail ("read the email from Jacob", "send an email to Jacob") has no wait cue and is not one.
const MAIL_WAIT_CUE_RE = /\b(?:wait(?:ing)?\s+for|watch(?:ing)?\b(?:[^.;!?]|\.(?=\w)){0,80}?\bfor|keep\s+(?:an\s+eye\s+out|watching|checking)\s+for|look\s+out\s+for|check(?:ing)?\b(?:[^.;!?]|\.(?=\w)){0,80}?\b(?:inbox|mail(?:box)?|e-?mails?)|monitor(?:ing)?\b(?:[^.;!?]|\.(?=\w)){0,80}?\b(?:inbox|mail(?:box)?|e-?mails?)|(?:let\s+me\s+know|tell\s+me|notify\s+me|ping\s+me|alert\s+me|message\s+me)\s+(?:when|once)|(?:send|raise|file)\s+(?:me\s+)?an?\s+(?:alert|notice|notification)|sit\s+and\s+(?:watch|wait))\b/i;
const MAIL_FROM_RE = /\b(?:an?\s+|the\s+|any\s+|my\s+)?(?:e-?mails?|mails?|messages?|repl(?:y|ies)|responses?)\s+(?:from|by)\s+(.+)$/i;
const MAIL_FROM_END_RE = /^(.+?)(?=\s+(?:that|which|who|should|will|to|in|into|on|and|or|then|arrives?|arrived|arriving|comes?|coming|lands?|has|have|gets?|is|so|because|for|when|once|if|please|before|after)\b|\s+at\s+(?:my|your|our|the|this)\b|[,;!?]|\.(?:\s|$)|$)/i;
const EMAIL_ADDR_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;

/** Further senders named after the first ("Also, watch out for any from examplesender@me.com", "or from Sam at Acme"). */
function extraSenders(text, primary) {
  const out = [];
  const seen = new Set([primary.toLowerCase()]);
  const add = (v) => { const f = String(v || '').replace(/^(?:the|a|an|my)\s+/i, '').replace(/[\s.,;!?]+$/, '').trim().slice(0, 120); if (f.length >= 2 && !seen.has(f.toLowerCase())) { seen.add(f.toLowerCase()); out.push(f); } };
  // an address that follows the word "from" is a sender, not the mailbox
  for (const m of text.matchAll(new RegExp(`\\bfrom\\s+(${EMAIL_ADDR_RE.source})`, 'gi'))) add(m[1]);
  // "also / or / as well as ... from <name>"
  for (const m of text.matchAll(/\b(?:also|or|as well as|plus)\b[^;!?]*?\bfrom\s+(\S.*)$/gi)) {
    const end = MAIL_FROM_END_RE.exec(m[1]);
    add(end ? end[1] : m[1]);
  }
  return out.slice(0, 4);
}

/** -> null | { from, account, also? }  (from: the first sender as the user said it; also: further senders; account: a mailbox address they named, else null) */
function detectMailWatch(message) {
  const text = String(message || '').replace(/\s+/g, ' ').trim();
  if (!text || !MAIL_WAIT_CUE_RE.test(text)) return null;
  const m = MAIL_FROM_RE.exec(text);
  if (!m) return null;
  const end = MAIL_FROM_END_RE.exec(m[1]);
  const from = (end ? end[1] : m[1]).replace(/^(?:the|a|an|my)\s+/i, '').replace(/[\s.]+$/, '').trim().slice(0, 120);
  if (from.length < 2) return null;
  const also = extraSenders(text, from);
  const senders = new Set([from.toLowerCase(), ...also.map((a) => a.toLowerCase())]);
  const addrs = (text.match(new RegExp(EMAIL_ADDR_RE.source, 'g')) || []).filter((a) => !senders.has(a.toLowerCase()));
  return { from, account: addrs.length ? addrs[0] : null, ...(also.length ? { also } : {}) };
}

/**
 * @param {{text?:string, exit_predicate?:object|null}} args
 * @returns {{scope:string[], source:string, recipe:string|null, reason:string}}
 */
// Whole-word keyword match (loopSuggest's own matcher is a substring test: "report the" hit the "port " migration keyword
// and gave a health check Edit/Write/Bash, live 2026-10-25).
function matchRecipe(text) {
  const t = String(text || '').toLowerCase();
  let best = null;
  for (const recipe of RECIPE_CATALOG) {
    let hits = 0;
    for (const kw of recipe.keywords) {
      const k = kw.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${k}`, 'i').test(t)) hits += 1;
    }
    if (hits >= 1 && (!best || hits > best.hits)) best = { recipe, hits };
  }
  return best;
}

function deriveLoopScope({ text = '', exit_predicate = null, allowedTools = null } = {}) {
  // Deterministic by construction (LOOPQ-HALT): a pure function of the goal words. Whitespace is collapsed so the same
  // goal typed with different spacing/line breaks cannot land on a different list, and the list is built in a fixed order.
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  // A mail watch needs two runner actions and nothing else: the runner reads the mailbox and does the waiting itself.
  const mail = detectMailWatch(t);
  if (mail) {
    const why = [
      { tool: 'mail_search', in: true, why: `the goal waits for an email from ${[mail.from, ...(mail.also || [])].join(' or ')}; the runner reads the synced mailbox for it (read-only: sender, subject, time, short snippet)` },
      { tool: 'send_notification', in: true, why: 'the goal asks to be told when it arrives; the notice goes to your own Quox inbox, not out as an email' },
      { tool: 'Bash', in: false, why: 'the runner does the waiting between checks; no shell is needed' },
      { tool: 'Write', in: false, why: 'the goal does not ask to write files' },
      { tool: 'Edit', in: false, why: 'the goal does not change code' },
    ];
    return { scope: ['mail_search', 'send_notification'], source: 'derived', recipe: null, reason: `Derived from the goal: mail watch (mail_search to read the mailbox, send_notification to tell you).`, why };
  }
  const match = matchRecipe(t);
  const recipe = match ? match.recipe.id : null;
  const mutating = !!(recipe && MUTATING_RECIPES.has(recipe));
  let scope = mutating ? [...CODE_EDIT] : [...READ_ONLY];
  const parts = [recipe ? `recipe ${recipe}` : 'read-only default'];
  // Why each tool is in or out, in plain words, shown on the approval card.
  const inWhy = new Map();
  for (const tool of scope) inWhy.set(tool, mutating ? `the goal changes code (recipe ${recipe})` : 'read-only default: it can look but not change anything');
  const outWhy = new Map();

  const predKind = exit_predicate && typeof exit_predicate === 'object' ? exit_predicate.kind : null;
  if (URL_RE.test(t) || WEB_CUE_RE.test(t) || predKind === 'http') {
    scope.push('WebFetch');
    inWhy.set('WebFetch', 'the goal names a URL or endpoint to check');
    parts.push('web access (URL or endpoint in the goal)');
    if (!recipe || !MUTATING_RECIPES.has(recipe)) { // a pure endpoint check needs no file reads, unless the goal names file work
      const named = new Set((t.match(FILE_TOOL_NAME_RE) || []));
      const keep = named.size ? named : (FILE_CUE_RE.test(t) ? new Set(READ_ONLY) : new Set());
      for (const x of READ_ONLY) if (scope.includes(x) && !keep.has(x)) { inWhy.delete(x); outWhy.set(x, 'a pure endpoint check needs no file reads'); }
      scope = scope.filter((x) => !READ_ONLY.includes(x) || keep.has(x));
      for (const x of keep) if (inWhy.has(x)) inWhy.set(x, 'the goal names file work as well as an endpoint check');
    }
  }
  const noShell = NO_SHELL_RE.test(t);
  if (WAIT_CUE_RE.test(t) && !scope.includes('Bash')) {
    if (!noShell) { scope.push('Bash(sleep *)'); inWhy.set('Bash(sleep *)', 'the goal waits between checks, and only sleep may run'); }
    scope.push('Monitor'); // the CLI refuses a long foreground sleep and steers the model to Monitor (live 2026-10-25: loop stopped on Monitor outside scope)
    inWhy.set('Monitor', 'the goal waits between checks');
    parts.push('timed waits between turns');
  }
  // Needs-driven additions, bounded by the requesting agent's own tool grant when it is known.
  const granted = (tool) => !Array.isArray(allowedTools) || allowedTools.includes(tool);
  const wantsWrite = WRITE_CUE_RE.test(t);
  const wantsShell = SHELL_CUE_RE.test(t) && !noShell;
  if (wantsWrite && !scope.includes('Write')) {
    if (granted('Write')) { scope.push('Write'); inWhy.set('Write', 'the goal writes a file'); parts.push('Write (the goal writes a file)'); }
    else { outWhy.set('Write', "the goal writes a file but the requesting agent's tool grant does not include it"); parts.push('Write needed but not in the requesting agent\'s tool grant'); }
  }
  if (wantsShell && !scope.includes('Bash')) {
    if (granted('Bash')) { scope.push('Bash'); inWhy.set('Bash', 'the goal runs commands'); parts.push('Bash (the goal runs a command)'); }
    else { outWhy.set('Bash', "the goal runs commands but the requesting agent's tool grant does not include Bash"); parts.push('Bash needed but not in the requesting agent\'s tool grant'); }
  }
  if (mutating && scope.includes('Bash') && !inWhy.get('Bash')?.startsWith('the goal runs commands')) inWhy.set('Bash', `the goal changes code and runs its checks (recipe ${recipe})`);
  if (noShell) { // "no shell" is an explicit denial: it beats a mutating recipe's Bash too
    const before = scope.length;
    for (const x of scope) if (/^Bash(?:\(.*\))?$/.test(x)) inWhy.delete(x);
    scope = scope.filter((x) => !/^Bash(?:\(.*\))?$/.test(x));
    outWhy.set('Bash', 'the goal says no shell');
    if (scope.length !== before) parts.push('no Bash (the goal says no shell)');
  }
  if (scope.length === 0) { scope = [...READ_ONLY]; for (const x of scope) inWhy.set(x, 'read-only default: it can look but not change anything'); }
  for (const a of actionScopeFor(t)) {
    scope.push(a);
    inWhy.set(a, `the goal asks for ${ACTION_DOCS[a].describe}; the runner performs it, with approval where it is outward`);
    parts.push(`${a} (the goal asks for ${ACTION_DOCS[a].describe}; the runner performs it, with approval where it is outward)`);
  }
  scope = uniq(scope);
  // The notable tools that are NOT in the list always get an "out" line, so the card answers "why not Bash?" too.
  if (!scope.some((x) => /^Bash(?:\(.*\))?$/.test(x)) && !outWhy.has('Bash')) outWhy.set('Bash', 'the goal does not ask to run commands');
  if (!scope.includes('Write') && !outWhy.has('Write')) outWhy.set('Write', 'the goal does not ask to write files');
  if (!scope.includes('Edit') && !outWhy.has('Edit')) outWhy.set('Edit', 'the goal does not change code');
  const why = [
    ...scope.map((tool) => ({ tool, in: true, why: inWhy.get(tool) || 'the goal needs it' })),
    ...['Bash', 'Write', 'Edit'].filter((tool) => !scope.includes(tool) && outWhy.has(tool)).map((tool) => ({ tool, in: false, why: outWhy.get(tool) })),
  ];
  return { scope, source: 'derived', recipe, reason: `Derived from the goal: ${parts.join(', ')}.`, why };
}

const MUTATING_TOOL_RE = /^(?:Edit|Write|NotebookEdit|Bash(?:\(.*\))?)$/;
/**
 * Least privilege for a scope chat wrote itself. Live 2026-10-25: asked for a 3x health check, chat granted
 * Read/Grep/Glob/Edit/Write/Bash/WebFetch. Entries that can change things (Edit, Write, Bash) are kept only when the
 * scope derived from the goal wants them too; everything else the model listed stays. -> { scope, narrowed }
 */
function narrowGivenScope(given, derived) {
  const want = new Set(derived);
  // A scoped Bash(...) the model wrote is narrower than the bare Bash the goal wants, so it stays when the goal wants Bash.
  const kept = given.filter((t) => typeof t !== 'string' || !MUTATING_TOOL_RE.test(t.trim()) || want.has(t.trim()) || (/^Bash\(/.test(t.trim()) && want.has('Bash')));
  const narrowed = kept.length !== given.length;
  return { scope: kept.length ? kept : derived, narrowed };
}

/**
 * ONE scope decision for every create path (chat tool, objective offer, anything else that makes a loop).
 * given: scope the caller already wrote (chat/model), or null/[] to derive from the goal alone.
 * @returns {{scope:string[], source:'derived'|'narrowed'|'given', reason:string, recipe:string|null}}
 */
function resolveLoopScope({ text = '', exit_predicate = null, allowedTools = null, given = null } = {}) {
  const d = deriveLoopScope({ text, exit_predicate, allowedTools });
  // a mail watch is exactly its derived two actions: a model-written list must not smuggle in wait or shell tools
  if (detectMailWatch(text)) return { scope: d.scope, source: 'derived', reason: d.reason, recipe: d.recipe, why: d.why };
  if (!Array.isArray(given) || given.length === 0) return { scope: d.scope, source: 'derived', reason: d.reason, recipe: d.recipe, why: d.why };
  const n = narrowGivenScope(given, d.scope);
  // the action the goal implies is never lost because the model wrote its own scope without it
  const implied = actionScopeFor(text).filter((a) => !n.scope.includes(a));
  // Re-explain against the FINAL list: derived reasons where the goal wants the tool, "you listed it" where only the
  // model did, and an "out" line for anything the model listed that the goal does not need.
  const finalScope = [...n.scope, ...implied];
  const byTool = new Map(d.why.map((w) => [w.tool, w]));
  const why = finalScope.map((tool) => {
    const w = byTool.get(tool);
    return w && w.in ? w : { tool, in: true, why: 'listed when the loop was created, and the goal allows it' };
  });
  for (const tool of given) {
    if (typeof tool !== 'string' || finalScope.includes(tool)) continue;
    const base = tool.trim().replace(/\(.*$/, '');
    const w = byTool.get(base);
    why.push({ tool: base, in: false, why: w && !w.in ? w.why : `trimmed: the goal does not need ${tool}` });
  }
  for (const w of d.why) if (!w.in && !why.some((x) => x.tool === w.tool)) why.push(w);
  return { scope: finalScope, source: n.narrowed || implied.length ? 'narrowed' : 'given', reason: d.reason, recipe: d.recipe, why };
}

/**
 * The engine's acceptance rules for a loop (tasks POST /api/objectives + loopDispatch DEC-6), applied up front.
 * @returns {{ok:true}|{ok:false,error:string}}
 */
function validateLoopSpec({ capability_scope, goal_condition, exit_predicate } = {}) {
  if (!Array.isArray(capability_scope) || capability_scope.length === 0) {
    return { ok: false, error: 'a loop needs a non-empty capability_scope (the tools it may use); none could be worked out' };
  }
  if (capability_scope.length > 200 || capability_scope.some((t) => typeof t !== 'string' || !t.trim() || t.length > 100)) {
    return { ok: false, error: 'capability_scope must be a list of up to 200 non-empty tool-name strings' };
  }
  if (typeof goal_condition !== 'string' || !goal_condition.trim()) {
    return { ok: false, error: 'a loop needs a goal_condition (what "done" means)' };
  }
  if (exit_predicate !== undefined && exit_predicate !== null) {
    const kinds = ['http', 'tool', 'assert', 'llm'];
    const p = exit_predicate;
    if (typeof p !== 'object' || Array.isArray(p) || !kinds.includes(p.kind)) return { ok: false, error: `exit_predicate.kind must be one of ${kinds.join(', ')}` };
    if (p.kind === 'http' && !(typeof p.url === 'string' && /^https?:\/\//i.test(p.url))) return { ok: false, error: 'exit_predicate.url must be an http(s) URL' };
    if ((p.kind === 'tool' || p.kind === 'assert') && !(typeof p.tool === 'string' && p.tool)) return { ok: false, error: `exit_predicate.tool is required for kind ${p.kind}` };
  }
  return { ok: true };
}

// Explicit loop wording. These beat a cadence word: "keep checking every 5 minutes until it is green, as a loop" is a loop.
const LOOP_PHRASES = [
  /\bas a loop\b/i, /\bin a loop\b/i, /\brun (?:it|this|that) (?:as )?(?:a )?loop\b/i, /\bloop (?:it|this|that)\b/i,
  /\bkeep (?:going|trying|working|checking|retrying|at it|fixing)\b[^.]*\buntil\b/i, /\bkeep (?:going|trying|working|retrying|at it)\b/i,
  /\buntil (?:it'?s |it is |they'?re |they are )?(?:done|green|fixed|passing|passes|clean|resolved|complete|working)\b/i,
  /\brun(?:s|ning)? until (?:done|finished|complete)\b/i, /\bkeep (?:going )?until\b/i,
];
// Explicit schedule wording with a cadence and NO loop wording.
const CADENCE_RE = /\bevery\s+(?:\d+\s*)?(?:second|sec|minute|min|hour|day|week|morning|night)s?\b|\b(?:daily|hourly|nightly|weekly)\b|\bon a schedule\b|\bcron\b/i;

// QLOOP natural intent (owner 2026-10-26: "do i have to spell out loop? users wont."). A watch verb with a bound
// ("for the next 10 minutes", "until it is green", "and tell me if it goes down"), or a never-stop-until ask, is a loop
// without the word "loop". A watch verb with a bare cadence and no bound stays a schedule.
const WATCH_VERB_RE = /\b(?:keep an eye on|keep watching|keep checking|keep monitoring|keep tabs on|watch(?! out)|monitor|babysit)\b/i;
const DURATION_RE = /\b(?:for|over|within)\s+(?:the\s+)?(?:next|another|about|around|roughly)?\s*(\d+)\s*(second|sec|minute|min|hour|hr|day)s?\b/i;
const A_WHILE_RE = /\bfor\s+(?:a\s+(?:bit|while|few\s+minutes)|some\s+time)\b/i;
const WATCH_BOUND_RE = /\b(?:until|till)\b|\band\s+(?:tell|let|ping|alert|notify|message|warn)\s+me\s+(?:if|when|once)\b/i;
const NEVER_STOP_RE = /\b(?:don'?t|do not|never)\s+stop\s+(?:until|till)\b/i;
// "every 60s", "every 60 sec", "every 5 minutes", "every minute" (a bare unit means one of it)
const EVERY_RE = /\bevery\s+(?:(\d+)\s*)?(sec[a-z]*|s|min[a-z]*|m|hou[a-z]*|hrs?|h)\b/i; // tolerant of a typo'd unit ("5 minuted")
const UNIT_S = { second: 1, sec: 1, s: 1, minute: 60, min: 60, m: 60, hour: 3600, hr: 3600, h: 3600, day: 86400 };
const everySecondsOf = (em) => {
  if (!em) return null;
  const u = em[2].toLowerCase();
  const per = u.startsWith('sec') || u === 's' ? 1 : (u.startsWith('min') || u === 'm' ? 60 : 3600);
  return (em[1] ? Number(em[1]) : 1) * per;
};
const DEFAULT_WATCH_SECONDS = 600; // "for a bit"
const DEFAULT_UNTIL_SECONDS = 1800; // an until-goal with no stated bound
const MAX_LOOP_SECONDS = 7200; // the tasks service caps max_duration_ms at 7200000 for every loop but a mail-only watch
// A mail-only watch polls in the RUNNER with no model turns, so a long box is nearly free: its own cap (tasks maxDurationCapMs agrees).
const MAIL_WATCH_MAX_SECONDS = 72 * 3600;

function statedSeconds(text) {
  const m = DURATION_RE.exec(text);
  if (m) return Number(m[1]) * UNIT_S[m[2].toLowerCase()];
  return A_WHILE_RE.test(text) ? DEFAULT_WATCH_SECONDS : null;
}

function isNaturalLoop(text) {
  if (NEVER_STOP_RE.test(text)) return true;
  if (!WATCH_VERB_RE.test(text)) return false;
  return DURATION_RE.test(text) || A_WHILE_RE.test(text) || WATCH_BOUND_RE.test(text);
}

/**
 * @returns {null | {mode:'loop'|'schedule', why:string, plain?:boolean}}
 * plain: the user did not say "loop", so the card and the notes use plain words (keep going / watch for).
 */
function detectLoopIntent(message) {
  const text = String(message || '').trim();
  if (!text) return null;
  if (detectMailWatch(text)) return { mode: 'loop', plain: !/\bloop\b/i.test(text), why: 'This needs repeated checks of your mailbox until the email arrives.' };
  const loopWord = LOOP_PHRASES.some((re) => re.test(text)) || isNaturalLoop(text);
  if (loopWord) {
    return { mode: 'loop', plain: !/\bloop\b/i.test(text), why: 'This needs repeated checks: you asked for it to keep going until a result.' };
  }
  if (CADENCE_RE.test(text) && looksLikeSchedule(text)) {
    return { mode: 'schedule', why: 'That reads like a fixed-cadence job, which a schedule does for free; a loop would pay a model to reason on every tick.' };
  }
  return null;
}

function fmtEvery(sec) { return sec < 120 ? `${sec}s` : `${Math.round(sec / 60)} min`; }
function fmtSpan(sec) { if (sec >= 2 * 86400 && sec % 86400 === 0) return `${sec / 86400} days`; return sec < 7200 ? `${Math.round(sec / 60)} minutes` : `${Math.round(sec / 3600)} hours`; }

/** The card line: the ask restated short and whole (target + condition), never echoed or clipped. */
function summariseLoopAsk(message, { every, maxSeconds } = {}) {
  let t = String(message || '').trim().replace(/[.!?\s]+$/, '').replace(/\bhttps?:\/\//gi, '');
  t = t.replace(/\s+and\s+don'?t stop (?:until|till) you'?ve done (?:them )?all\b/i, ' until they are all done')
    .replace(/\bdon'?t stop (?:until|till) you'?ve done (?:them )?all\b/i, 'until they are all done')
    .replace(/\bmy\b/gi, 'your').replace(/\bme\b/gi, 'you');
  const dm = DURATION_RE.exec(t);
  const said = EVERY_RE.test(t); // the ask already states the cadence: say it once, in the short form
  if (said && every) t = t.replace(EVERY_RE, `every ${fmtEvery(every)}`);
  if (dm) {
    const span = fmtSpan(Number(dm[1]) * UNIT_S[dm[2].toLowerCase()]);
    t = t.replace(dm[0], `${every && !said ? `every ${fmtEvery(every)} ` : ''}for ${span}`);
  } else if (A_WHILE_RE.test(t)) {
    t = t.replace(A_WHILE_RE, `${every && !said ? `every ${fmtEvery(every)} ` : ''}for about ${fmtSpan(maxSeconds)}`);
  }
  t = t.replace(/^(?:keep an eye on|keep watching|keep monitoring|keep tabs on|watch(?! out)|monitor|babysit)\s+/i, 'keep checking ');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Everything a client needs to create the loop the user asked for, derived once on the server. */
const MAIL_DEFAULT_WAIT_SECONDS = MAIL_WATCH_MAX_SECONDS; // "wait for an email" / "until it arrives": the longest box
const MAIL_DEFAULT_EVERY = 60;
const MAIL_WATCH_TURNS = 6;
/** The time box for a mail watch asked in words: the stated time (capped at 72 hours), else the long default. */
function mailWatchSeconds(text) {
  const stated = statedSeconds(String(text || ''));
  return Math.min(MAIL_WATCH_MAX_SECONDS, Math.max(60, stated || MAIL_DEFAULT_WAIT_SECONDS));
}
/** Model turns a mail watch needs: the start, a notice per sender and a closing turn (polling is the runner's, bounded by the time box). */
function mailWatchTurns(mail) { return MAIL_WATCH_TURNS + (mail && mail.also && mail.also.length ? mail.also.length + 1 : 0); }

function buildMailWatchSpec(goal, mail) {
  const d = resolveLoopScope({ text: goal });
  const stated = statedSeconds(goal);
  const wanted = stated || MAIL_DEFAULT_WAIT_SECONDS;
  const maxSeconds = Math.min(MAIL_WATCH_MAX_SECONDS, Math.max(60, wanted));
  const em = EVERY_RE.exec(goal);
  const every = Math.min(3600, Math.max(30, em ? everySecondsOf(em) : MAIL_DEFAULT_EVERY));
  const durationNote = wanted > maxSeconds
    ? `${stated ? `You asked for ${fmtSpan(wanted)}` : `The default wait for a mail watch is ${fmtSpan(wanted)}`}; a mail watch is capped at ${fmtSpan(MAIL_WATCH_MAX_SECONDS)}, so this one watches for ${fmtSpan(maxSeconds)}.`
    : null;
  const senders = [mail.from, ...(mail.also || [])];
  const sendersText = senders.length > 1 ? `${senders.slice(0, -1).join(', ')} or ${senders[senders.length - 1]}` : mail.from;
  const doneCheck = [{ kind: 'mail_arrived', from: senders.length > 1 ? senders : mail.from, ...(mail.account ? { account: mail.account } : {}) }];
  const where = mail.account ? `${mail.account}` : 'your mailbox';
  return {
    goal_condition: goal,
    capability_scope: d.scope,
    scope_reason: d.reason,
    scope_why: d.why,
    until: `an email from ${sendersText} has arrived (stop at ${fmtSpan(maxSeconds)} if it has not)`.slice(0, 2000),
    every_seconds: every,
    max_duration_seconds: maxSeconds,
    // The box is max_duration_seconds: the runner polls the mailbox between turns (loopTurns.js) until it, with no model turn per
    // tick. Model turns are only the start, an occasional ACTION mail_search, the notice and the closing turn.
    max_iterations: mailWatchTurns(mail),
    done_check: doneCheck,
    duration_note: durationNote,
    summary: `Watch ${where} every ${fmtEvery(every)} for up to ${fmtSpan(maxSeconds)} for an email from ${sendersText}${senders.length > 1 ? ' (you get a notice for each, and it finishes when all have arrived)' : ''}, then notify you in your Quox inbox`,
  };
}

function buildLoopSpec(message) {
  const goal = String(message || '').trim().slice(0, 2000);
  const mail = detectMailWatch(goal);
  if (mail) return buildMailWatchSpec(goal, mail);
  const d = resolveLoopScope({ text: goal });
  const stated = statedSeconds(goal);
  const watch = WATCH_VERB_RE.test(goal);
  const maxSeconds = Math.min(MAX_LOOP_SECONDS, Math.max(60, stated || (watch ? DEFAULT_WATCH_SECONDS : DEFAULT_UNTIL_SECONDS)));
  let every = null;
  const em = EVERY_RE.exec(goal);
  if (em) every = everySecondsOf(em);
  else if (watch) every = Math.round(maxSeconds / 6);
  if (every !== null) every = Math.min(3600, Math.max(30, every));
  const crit = deriveUntil(goal);
  const mins = Math.round(maxSeconds / 60);
  // The engine's turn budget defaults to 5, which cut a 3 minute watch short ("stopped at turn limit"): size it to the checks.
  const checks = every ? Math.max(1, Math.floor(maxSeconds / every)) : null;
  const maxIterations = every ? Math.min(20, checks + 1) : 10;
  const goalText = goal.replace(/[.\s]+$/, '');
  const until = crit
    ? `${crit} (stop at ${mins} minutes if it has not happened)`
    : (checks
      ? `${goalText}. Done when you have made ${checks} checks about ${every} seconds apart (about ${mins} minutes) with nothing wrong, or as soon as the thing you were asked to report happens (report it).`
      : `${goalText}. Done when the goal is met, or after about ${mins} minutes (report what you have).`);
  return { goal_condition: goal, capability_scope: d.scope, scope_reason: d.reason, scope_why: d.why, until: until.slice(0, 2000), every_seconds: every, max_duration_seconds: maxSeconds, max_iterations: maxIterations, summary: summariseLoopAsk(goal, { every, maxSeconds }) };
}

const LOOP_NOTE = 'The user asked for a loop. To make one, call orchestrate_objective with execution_mode "loop" (capability_scope is worked out from the goal if you leave it out). Say WHEN it is done in `until` (plain words). For \"every N minutes for M minutes\" pass every_seconds (N*60, 30 to 3600) and constraints.max_duration_seconds (M*60): the runner does the waiting between turns, the model never sleeps; \"as a loop\" with a cadence is a loop with cadence, not a schedule. If that call fails, say so plainly and offer the alternative (a planned objective, or a schedule); NEVER quietly create a different kind of objective instead.';
const SCHEDULE_NOTE = 'The user described fixed-cadence work: that is a schedule, not a loop. Say so plainly and offer a schedule; only create a loop if they insist.';
// A plain (no "loop" word) ask is OFFERED after the answer; the model must not create the loop itself.
const PLAIN_LOOP_NOTE = 'The user asked for repeated checks without naming a mechanism. They are being offered a one-key "keep going" option after your answer. Do one pass now (the first check) and say plainly what you saw; do not create a loop, objective or schedule yourself, and do not use the word loop.';
function intentPromptNote(intent) {
  if (!intent) return '';
  if (intent.mode === 'loop' && intent.plain) return `\n\n## Repeated checks\n${PLAIN_LOOP_NOTE}`;
  return `\n\n## Loop or schedule\n${intent.mode === 'loop' ? LOOP_NOTE : SCHEDULE_NOTE}`;
}

const TURNED_RULES = 'You are running as a loop of turns, one step per turn. When the done criterion is met, end your reply with a final line `DONE: <the evidence>`; otherwise end it with a final line `NEXT: <what you will do next turn>` and the runner starts your next turn in this same conversation. Finish each step inside its turn: never end a turn to wait for something running in the background, it is lost. And never sleep or poll to wait for the next check: the runner does the waiting between turns. Use only the tools you are allowed.';

/** Run rules for a runner-turned loop (one with an `until`): the DONE:/NEXT: protocol, plus the exact tool list. */
function turnedLoopRules(scope, everySeconds) {
  const list = Array.isArray(scope) ? scope.filter((t) => typeof t === 'string' && t.trim()) : [];
  const cadence = everySeconds ? ` The runner waits ${everySeconds} seconds between turns.` : '';
  const tools = list.length ? ` You may use only: ${list.join(', ')}. Any other tool is unavailable and a try at one will be refused; pick another way with these.` : '';
  const acts = actionsInScope(list);
  const actions = acts.length
    ? ` You have no direct Quox tools. To do one of these, end your reply with a final line \`ACTION: <tool> <json args>\` and the runner performs it for you (a person may be asked to approve it first), then tells you the result at the start of your next turn: ${acts.map((a) => `ACTION: ${a} ${ACTION_DOCS[a].example} (${ACTION_DOCS[a].describe}${ACTION_DOCS[a].approvalNote ? `, ${ACTION_DOCS[a].approvalNote}` : (ACTION_DOCS[a].approval ? ', needs approval' : '')})`).join('; ')}. One ACTION per turn, as the last line; never claim it is done before the runner reports its result, and do not put DONE in the same reply as an ACTION.`
    : '';
  return `${TURNED_RULES}${cadence}${tools}${actions}`;
}

/** "...and stop when all 6 exist" / "until it is green" -> the criterion clause, else null (the model's own `until` wins). */
function deriveUntil(text) {
  const m = /\b(?:until|stop when|stop once|stop after|till)\b\s+([^.;\n]{3,300})/i.exec(String(text || ''));
  return m ? m[1].trim() : null;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The create-time rules for the runner fields, the same ones the tasks service enforces. -> error string | null */
function validateRunnerFields({ every_seconds, workspace, done_check } = {}) {
  if (every_seconds !== undefined && every_seconds !== null) {
    if (!Number.isInteger(every_seconds) || every_seconds < 30 || every_seconds > 3600) return `every_seconds must be a whole number of seconds between 30 and 3600 (got ${JSON.stringify(every_seconds)})`;
  }
  if (workspace !== undefined && workspace !== null && (typeof workspace !== 'string' || !KEY_RE.test(workspace))) {
    return 'workspace is a NAME, not a path: 1-64 characters, letters, digits, dot, dash or underscore, starting with a letter or digit (e.g. "L5b"). Leave it out unless the user wants a later loop to reuse these files';
  }
  if (done_check !== undefined && done_check !== null) {
    const list = Array.isArray(done_check) ? done_check : (done_check && typeof done_check === 'object' ? [done_check] : null);
    if (!list || list.length === 0 || list.length > 5) return 'done_check must be a list of 1-5 checks, each an object like [{"kind":"file_exists","path":"f6"}], [{"kind":"command_ok","command":"test -f f6"}] or [{"kind":"mail_arrived","from":"Jacob UpCloud"}], not a string';
    for (const c of list) {
      if (!c || typeof c !== 'object') return 'each done_check must be an object';
      if (c.kind === 'file_exists') {
        if (typeof c.path !== 'string' || !c.path.trim() || c.path.startsWith('/') || c.path.split(/[\\/]/).includes('..')) return 'done_check file_exists needs a path relative to the loop workspace (no .. and not absolute)';
      } else if (c.kind === 'command_ok') {
        if (typeof c.command !== 'string' || !c.command.trim() || c.command.length > 500) return 'done_check command_ok needs a command (max 500 characters)';
      } else if (c.kind === 'mail_arrived') {
        const text = (k) => typeof c[k] === 'string' && c[k].trim() && c[k].length <= 200;
        const fromList = Array.isArray(c.from) && c.from.length >= 1 && c.from.length <= 5 && c.from.every((f) => typeof f === 'string' && f.trim() && f.length <= 200);
        if (!text('from') && !fromList && !text('subject')) return 'done_check mail_arrived needs a from or a subject to look for, e.g. [{"kind":"mail_arrived","from":"Jacob UpCloud"}]';
        if (c.account !== undefined && c.account !== null && !text('account')) return 'done_check mail_arrived account must be a mailbox address or id';
      } else return 'done_check kind must be file_exists, command_ok or mail_arrived';
    }
  }
  return null;
}

// How a loop finishes. Ending a turn with text ends the session, so waiting must happen INSIDE a turn.
const LOOP_RUN_RULES = 'You are running as a loop. Keep going until the goal condition is met, then end with one final message that reports the results. Ending your turn ends the loop, so never end a turn to wait. If you must wait, use the Monitor tool with a sleep command (the CLI refuses a long foreground sleep), or a short foreground `sleep`; never run the wait in the background and move on. Use only the tools you are allowed.';

/** Run rules plus the exact tool list, so the model plans inside the scope instead of reaching for a tool that ends the loop. */
function loopRunRules(scope) {
  const list = Array.isArray(scope) ? scope.filter((t) => typeof t === 'string' && t.trim()) : [];
  if (!list.length) return LOOP_RUN_RULES;
  return `${LOOP_RUN_RULES} You may use only: ${list.join(', ')}. Any other tool is unavailable and a try at one will be refused; pick another way with these.`;
}

module.exports = { MAIL_WATCH_MAX_SECONDS, detectMailWatch, mailWatchSeconds, mailWatchTurns, actionScopeFor, actionsInScope, LOOP_RUN_RULES, loopRunRules, turnedLoopRules, deriveUntil, validateRunnerFields, resolveLoopScope, narrowGivenScope, deriveLoopScope, validateLoopSpec, detectLoopIntent, buildLoopSpec, intentPromptNote, LOOP_NOTE, SCHEDULE_NOTE };
