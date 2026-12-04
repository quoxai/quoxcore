#!/usr/bin/env node
// VULCAN (engagement ENG_01M72R5765F2YC6W13D9CS6PW4): static scan of every invocable quox CLI
// leaf for LOCAL FILESYSTEM access, by behaviour, not by argument name. Chat's quox_cli and
// quox_cli_write tools run leaves inside the collector container, so a leaf that reads or
// writes a path on the machine it runs on is a path into the server's disk (2026-11-11:
// `quox notes batch /tmp` uploaded the collector's /tmp into an org's notes).
//
// For each leaf: the argument expression of the `.action(` call that registered it (read from
// the call site, so a wrapper such as guard(fn) or run(fn) does not hide the real handler),
// plus every function it references, transitively, in the same file AND in the relative
// modules it imports (static and dynamic imports). Any filesystem call in that closure marks
// the leaf. Conservative by design: an unresolved reference is never assumed safe, a name in
// the closure that resolves to several definitions takes them all.
//
// Fixed-path internals are not followed (FIXED_PATH_MODULES below, each with its reason): they
// read or write the CLI's own state at a path the caller never supplies, which every leaf
// touches through ctx and which no conversation can steer.
//
// Writes services/collector/config/cliFsLeaves.json, which the collector's quox_cli validator
// loads: every leaf listed there is refused from chat unless reviewed (see
// services/collector/lib/quoxCli/validate.js FS_LEAF_REVIEWED).
// Usage: node cli/scripts/export-fs-leaves.mjs [--check]   (--trace prints every region each leaf reaches, on stderr)
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = resolve(here, '..');
const LIB_ROOT = join(CLI_ROOT, 'lib');
const OUT = join(here, '..', '..', 'services', 'collector', 'config', 'cliFsLeaves.json');
const check = process.argv.includes('--check');
const trace = process.argv.includes('--trace');

const sandboxHome = mkdtempSync(join(tmpdir(), 'qx-leaffs-'));
for (const k of Object.keys(process.env)) if (/^QUOX_|TOKEN|SECRET|KEY/i.test(k)) delete process.env[k];
process.env.HOME = sandboxHome;
process.env.XDG_CONFIG_HOME = join(sandboxHome, 'cfg');
process.env.XDG_CACHE_HOME = join(sandboxHome, 'cache');
process.env.NO_COLOR = '1';

// Modules whose functions are not followed: each reads or writes only fixed paths of the CLI's
// own state (profile, token cache), never a path taken from a command's arguments or options.
export const FIXED_PATH_MODULES = {
  'core/config.js': 'the CLI profile file at a fixed path under the CLI config dir',
  'core/auth.js': 'the token cache of the active profile, a fixed path',
};

// Functions not followed, for the same reason: each was read and reads or writes only a fixed
// path (or the process's own /proc entries), never one taken from a command's input.
export const FIXED_PATH_FUNCTIONS = {
  // AS-22 session type overrides: every real caller uses the default file, TYPES_PATH() = $HOME/.quox/session-types.json
  // (claude.js passes over.sessionsTypes, which only tests set; app.js and claude.js call readTypeOverrides() bare);
  // chat runs the CLI with HOME set to an empty temp dir. Names and types are validated before any write.
  'core/sessionsTypes.js#readTypeOverrides': 'reads the fixed $HOME/.quox/session-types.json; takes no caller path',
  // AS-22 the last shown /sessions list (names only): its one real caller (claude.js) calls fileLastList() bare, so the
  // file is the fixed $HOME/.quox/sessions-last-list.json.
  'core/sessionsPickCli.js#read': 'reads the fixed $HOME/.quox/sessions-last-list.json (session names only); takes no caller path',
  'core/sessionsPickCli.js#write': 'writes the fixed $HOME/.quox/sessions-last-list.json (0600, names only); takes no caller path',
  'core/sessionsTypes.js#writeTypeOverrides': 'writes the fixed $HOME/.quox/session-types.json (0600, via a temp file and rename); takes no caller path',
  'commands/agentAttach.js#resolveMyAttach': 'this session\'s own attach token under the fixed attach root',
  'commands/agentAttach.js#attachNamesIn': 'lists attach dirs under the fixed attach root (identity resolution)',
  'commands/agentAttach.js#readProcName': '/proc/<pid>/comm of this process tree',
  'commands/agentAttach.js#readProcStat': '/proc/<pid>/stat of this process tree',
  'commands/agentAttach.js#readProcCmdline': '/proc/<pid>/cmdline of this process tree',
  'commands/agentAttach.js#readClaudeSessionFileName': 'the name field of this session\'s own Claude session file',
  'commands/slot.js#readHeldSlots': 'the fixed ~/.quox/held-slots.json (every caller passes heldSlotsPath() or nothing)',
  'commands/slot.js#writeHeldSlots': 'the fixed ~/.quox/held-slots.json (every caller passes heldSlotsPath() or nothing)',
  'commands/tool.js#readTurnToken': 'the turn credential file named by QUOX_AUTH_TOKEN_FILE, which the collector itself sets',
  'core/agentAlias.js#loadBundledAssistantsRoster': 'the assistants roster bundled with the CLI',
  'quoxon/objects/fetch.js#bundledIdentities': 'the assistant identities bundled with the CLI (every caller passes no dir)',
  'core/governedSession.js#whichSync': 'stats PATH entries to find an executable; reads no file content',
  'quoxon/onboarding/journey.js#loadJourney': 'the fixed onboarding journey state file',
  'commands/qlarity.js#readLoggedInSessions': 'the fixed qlarity session map under ~/.local/share/quox',
  'commands/qlarity.js#writeLoggedInSessions': 'the fixed qlarity session map under ~/.local/share/quox',
  'core/liveSessionsReport.js#readHeldSlotsSafe': 'the fixed ~/.quox/held-slots.json (every caller passes nothing; same file as slot.js#readHeldSlots)',
  'core/sessionResolve.js#attachAgentsFor': 'lists attach dirs under the fixed attach root for one process id (dir names only; same root as agentAttach.js#attachNamesIn)',
  'core/savedConversations.js#findSavedConversation': 'Claude\'s own transcripts under the fixed $HOME/.claude/projects (64KB head and tail only) and the fixed $HOME/.quox/saved-conversations.json cache; the name is matched, never a path (chat runs the CLI with HOME set to an empty temp dir)',
  'core/savedConversations.js#listSavedConversations': 'the same fixed $HOME/.claude/projects transcripts and $HOME/.quox/saved-conversations.json cache as findSavedConversation; takes no path',
  'core/sessionFooter.js#findSessionExit': 'is our /session exit command installed: session.md in the fixed $HOME/.claude/commands or the working folder .claude/commands, else a bounded readdir of the fixed $HOME/.claude/plugins (depth 6, 3000 dirs, no node_modules or .git); takes no path from the caller and returns only the command form, never file content',
  'core/sessionFooter.js#ours': 'reads one session.md found by findSessionExit and only tests whether it names a quox- session; returns a boolean',
  'core/sessionFooter.js#realReadHead': 'bounded read (64KB) of a plugin.json under the fixed $HOME/.claude/plugins found by findSessionExit; only its name field is used, checked against a safe-name pattern',
};

// Filesystem calls. Distinctive names match bare (destructured imports); generic names match
// only as a member of an fs-like object.
const FS_BARE = /\b(readFileSync|readFile|readdirSync|readdir|opendirSync|opendir|createReadStream|createWriteStream|statSync|lstatSync|existsSync|accessSync|writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdtempSync|mkdtemp|rmSync|rmdirSync|unlinkSync|copyFileSync|copyFile|cpSync|renameSync|realpathSync|openSync|truncateSync|chmodSync|symlinkSync|linkSync|globSync|watchFile)\s*\(/g;
const FS_MEMBER = /\b(fs|fsp|fsPromises|promises|nodeFs|fsx)\s*\.\s*(\w+)\s*\(/g;

// ---- a small JS scanner: blanks strings, comments and regex literals (positions preserved) ----
const KW_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
function codeOnly(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  const tplStack = []; // brace depth at each open ${
  let depth = 0;
  let lastSig = ''; // last significant char or word
  const regexAllowed = () => {
    if (!lastSig) return true;
    if (/^[A-Za-z_$][\w$]*$/.test(lastSig)) return KW_BEFORE_REGEX.has(lastSig);
    return !/[)\]}\w$]/.test(lastSig.slice(-1));
  };
  const readString = (q) => { const s = i; i++; while (i < n && src[i] !== q) { if (src[i] === '\\') i++; else if (src[i] === '\n') break; i++; } i++; blank(s + 1, Math.min(i - 1, n)); };
  const readTemplateChunk = () => { // i at the char after ` or after the } that closes ${
    const s = i;
    while (i < n) {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '`') { blank(s, i); i++; return 'end'; }
      if (src[i] === '$' && src[i + 1] === '{') { blank(s, i); i += 2; return 'expr'; }
      i++;
    }
    blank(s, n); return 'end';
  };
  while (i < n) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const s = i; while (i < n && src[i] !== '\n') i++; blank(s, i); continue; }
    if (c === '/' && src[i + 1] === '*') { const s = i; const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; blank(s, i); continue; }
    if (c === '"' || c === "'") { readString(c); lastSig = 'str'; continue; }
    if (c === '`') { i++; if (readTemplateChunk() === 'expr') { tplStack.push(depth); depth++; lastSig = '{'; } else lastSig = 'str'; continue; }
    if (c === '/' && regexAllowed()) {
      const s = i; i++; let cls = false;
      while (i < n && src[i] !== '\n') { if (src[i] === '\\') { i += 2; continue; } if (src[i] === '[') cls = true; else if (src[i] === ']') cls = false; else if (src[i] === '/' && !cls) break; i++; }
      i++; while (i < n && /[a-z]/i.test(src[i])) i++;
      blank(s + 1, i); lastSig = 'str'; continue;
    }
    if (c === '{') { depth++; lastSig = '{'; i++; continue; }
    if (c === '}') {
      depth--;
      if (tplStack.length && tplStack[tplStack.length - 1] === depth) { tplStack.pop(); i++; if (readTemplateChunk() === 'expr') { tplStack.push(depth); depth++; lastSig = '{'; } else lastSig = 'str'; continue; }
      lastSig = '}'; i++; continue;
    }
    if (/[A-Za-z_$]/.test(c)) { const s = i; while (i < n && /[\w$]/.test(src[i])) i++; lastSig = src.slice(s, i); continue; }
    if (/\s/.test(c)) { i++; continue; }
    lastSig = c; i++;
  }
  return out.join('');
}

// index of the bracket that closes the one at `open` (code-only text)
function matchClose(code, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  for (let j = open; j < code.length; j++) {
    const ch = code[j];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ')' || ch === ']' || ch === '}') { if (stack.pop() !== ch) return j; if (!stack.length) return j; }
  }
  return code.length - 1;
}

// end of an expression starting at `from`: a depth-0 `;`, a closing bracket below depth 0, or a
// newline at depth 0 followed by a statement keyword
function exprEnd(code, from) {
  let d = 0;
  for (let j = from; j < code.length; j++) {
    const ch = code[j];
    if (ch === '(' || ch === '[' || ch === '{') d++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (d === 0) return j; d--; }
    else if (d === 0 && (ch === ';' || ch === ',')) return j;
    else if (d === 0 && ch === '\n' && /^\s*(?:const|let|var|function|async\s+function|export|import|return|if|for|while|class)\b/.test(code.slice(j, j + 40))) return j;
  }
  return code.length;
}

// ---- per-module index: definitions (any depth) and imports ----
const modules = new Map();
function loadModule(file) {
  if (modules.has(file)) return modules.get(file);
  let src = '';
  try { src = readFileSync(file, 'utf8'); } catch { src = ''; }
  const code = codeOnly(src);
  const defs = new Map(); // name -> [[start, end]]
  const add = (name, a, b) => { if (!defs.has(name)) defs.set(name, []); defs.get(name).push([a, b]); };
  let m;
  const fnRe = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/g;
  while ((m = fnRe.exec(code))) {
    const p = code.indexOf('(', m.index + m[0].length - 1);
    const pc = matchClose(code, p);
    const b = code.indexOf('{', pc);
    if (b < 0) continue;
    add(m[1], m.index, matchClose(code, b) + 1);
  }
  // a binding is indexed only when its value is a function: `const f = (async) (..) => ..`,
  // `const f = function ..`, or a wrapper around one (`const f = guard(async (..) => ..)`).
  // Plain data bindings (`const file = join(dir, x)`) are locals whose names recur in every
  // handler; their initializers run where they are written, which the scan already covers.
  const FN_START = /^\s*(?:async\s*)?(?:function\b|\([^()]*(?:\([^()]*\)[^()]*)*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|[A-Za-z_$][\w$.]*\s*\(\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>))/;
  const varRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?!=)/g;
  while ((m = varRe.exec(code))) {
    const from = m.index + m[0].length;
    if (!FN_START.test(code.slice(from, from + 400))) continue;
    add(m[1], m.index, exprEnd(code, from));
  }
  // object methods: shorthand `name(..) {` and properties `name: (async) (..) => ..` / `name: function`.
  // Inside a followed function they are cut out and followed only when the closure names them
  // as a member (`api().connections()`), so a factory such as createApi does not drag every
  // method it defines into every leaf that calls one of them.
  const methods = [];
  const methRe = /(?:^|[{,;}\n])\s*(?:async\s+)?(?:static\s+)?([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*\{/g;
  while ((m = methRe.exec(code))) {
    if (/^(if|for|while|switch|catch|function|return|with)$/.test(m[1])) continue;
    const b = code.indexOf('{', m.index + m[0].length - 1);
    const start = m.index + m[0].indexOf(m[1]);
    add(m[1], start, matchClose(code, b) + 1);
    methods.push({ name: m[1], a: start, b: matchClose(code, b) + 1 });
  }
  const propRe = /(?:^|[{,\n])\s*([A-Za-z_$][\w$]*)\s*:\s*(?=(?:async\s*)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>))/g;
  while ((m = propRe.exec(code))) {
    const start = m.index + m[0].indexOf(m[1]);
    methods.push({ name: m[1], a: start, b: exprEnd(code, m.index + m[0].length) });
  }
  // imports: local name -> { file, name } (name '*' for a namespace)
  const imports = new Map();
  const dir = dirname(file);
  const rel = (spec) => (spec.startsWith('.') ? resolve(dir, spec) : null);
  const stat = /\bimport\s+([^'"`;]*?)\s+from\s+['"]([^'"]+)['"]/g;
  while ((m = stat.exec(src))) {
    const target = rel(m[2]);
    if (!target) continue;
    const clause = m[1];
    const ns = clause.match(/\*\s+as\s+([\w$]+)/);
    if (ns) imports.set(ns[1], { file: target, name: '*' });
    const named = clause.match(/\{([^}]*)\}/);
    if (named) for (const part of named[1].split(',')) { const [a, b] = part.trim().split(/\s+as\s+/); if (a) imports.set((b || a).trim(), { file: target, name: a.trim() }); }
    const def = clause.replace(/\{[^}]*\}/, '').replace(/\*\s+as\s+[\w$]+/, '').split(',')[0].trim();
    if (/^[A-Za-z_$][\w$]*$/.test(def)) imports.set(def, { file: target, name: 'default' });
  }
  // dynamic imports: their positions, so a closure that contains one pulls the destructured names
  // `const { a, b } = await import('./x.js')` and `(await import('./x.js')).a` pull those names;
  // `const mod = await import('./x.js')` binds a namespace; any other shape pulls the module.
  const dyn = [];
  const dynRe = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  while ((m = dynRe.exec(src))) {
    const target = rel(m[1]);
    const before = src.slice(Math.max(0, m.index - 300), m.index);
    const after = src.slice(m.index + m[0].length, m.index + m[0].length + 80);
    const destr = before.match(/\{([^{}]*)\}\s*=\s*(?:await\s+)?$/);
    const member = /\(\s*await\s+$/.test(before) && after.match(/^\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/);
    const nsBind = before.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/);
    if (destr) dyn.push({ at: m.index, file: target, names: destr[1].split(',').map((x) => x.split(':')[0].trim()).filter(Boolean) });
    else if (member) dyn.push({ at: m.index, file: target, names: [member[1]] });
    else if (nsBind) { imports.set(nsBind[1], { file: target, name: '*' }); dyn.push({ at: m.index, file: target, names: [] }); }
    else dyn.push({ at: m.index, file: target, names: null });
  }
  // re-exports
  const reexp = [];
  const reRe = /\bexport\s+(\*|\{[^}]*\})\s+from\s+['"](\.[^'"]+)['"]/g;
  while ((m = reRe.exec(src))) reexp.push({ clause: m[1], file: rel(m[2]) });
  const mod = { file, src, code, defs, imports, dyn, reexp, methods };
  modules.set(file, mod);
  return mod;
}

const libRel = (f) => relative(LIB_ROOT, f).split('\\').join('/');
const followable = (f) => f && f.startsWith(LIB_ROOT + '/') && !FIXED_PATH_MODULES[libRel(f)] && existsSync(f);

// Every function body reachable from text [a,b) of module `mod`. Returns a Set of 'file#a-b'
// region keys plus the fs calls found, with where.
function closure(startMod, a, b) {
  const seen = new Set();
  const hits = new Map(); // call -> Set(where)
  const work = [{ mod: startMod, a, b, label: `${libRel(startMod.file)}#action`, holes: [] }];
  const members = new Set(); // every member name the closure touches (`.x`)
  const pending = []; // methods cut out of followed functions, waiting for their member name
  // Function definitions nested in a followed function run only when called, so they are cut
  // out too: a named one rejoins when its name is referenced, a method when its member name is.
  const holesOf = (mod, x, y) => {
    const named = [];
    for (const [name, regs] of mod.defs) for (const [p, q] of regs) if (p > x && q <= y && !(p === x && q === y)) named.push({ name, a: p, b: q, method: false });
    const inner = [...mod.methods.filter((h) => h.a > x && h.b <= y).map((h) => ({ ...h, method: true })), ...named]
      .sort((p, q) => p.a - q.a || q.b - p.b);
    const top = [];
    for (const h of inner) if (!top.some((t) => h.a >= t.a && h.b <= t.b)) top.push(h);
    return top;
  };
  const pushRegion = (mod, x, y, label) => {
    const holes = holesOf(mod, x, y);
    for (const h of holes) if (h.method) pending.push({ mod, h });
    work.push({ mod, a: x, b: y, label, holes });
  };
  const pushName = (mod, name) => {
    if (FIXED_PATH_FUNCTIONS[`${libRel(mod.file)}#${name}`]) return;
    for (const [x, y] of mod.defs.get(name) || []) pushRegion(mod, x, y, `${libRel(mod.file)}#${name}`);
  };
  const pushExport = (file, name, depth = 0) => {
    if (!followable(file) || depth > 5) return;
    const mod = loadModule(file);
    if (name === '*' || name === 'default') { work.push({ mod, a: 0, b: mod.code.length, label: `${libRel(mod.file)}#*`, holes: [] }); return; }
    if (mod.defs.has(name)) pushName(mod, name);
    const imp = mod.imports.get(name);
    if (imp) pushExport(imp.file, imp.name, depth + 1);
    for (const r of mod.reexp) {
      if (r.clause === '*') pushExport(r.file, name, depth + 1);
      else for (const part of r.clause.slice(1, -1).split(',')) { const [x, y] = part.trim().split(/\s+as\s+/); if ((y || x).trim() === name) pushExport(r.file, x.trim(), depth + 1); }
    }
  };
  for (;;) {
    if (!work.length) {
      // a cut-out method joins the closure once its name is touched as a member anywhere in it
      for (let i = pending.length - 1; i >= 0; i--) {
        const { mod, h } = pending[i];
        if (members.has(h.name)) { pending.splice(i, 1); pushRegion(mod, h.a, h.b, `${libRel(mod.file)}#${h.name}`); }
      }
      if (!work.length) break;
    }
    const { mod, a: s, b: e, label, holes } = work.pop();
    const key = `${mod.file}#${s}-${e}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (trace) process.stderr.write(`  region ${label}\n`);
    let text = mod.code.slice(s, e);
    for (const h of holes) text = text.slice(0, h.a - s) + text.slice(h.a - s, h.b - s).replace(/[^\n]/g, ' ') + text.slice(h.b - s);
    const inHole = (at) => holes.some((h) => at >= h.a && at < h.b);
    for (const mm of text.matchAll(/\.\s*([A-Za-z_$][\w$]*)/g)) members.add(mm[1]);
    const where = label;
    for (const re of [FS_BARE, FS_MEMBER]) {
      re.lastIndex = 0; let m;
      while ((m = re.exec(text))) {
        const call = re === FS_BARE ? m[1] : `${m[1]}.${m[2]}`;
        if (!hits.has(call)) hits.set(call, new Set());
        hits.get(call).add(where);
      }
    }
    const idRe = /(\.\s*)?\b([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g;
    let m;
    while ((m = idRe.exec(text))) {
      if (m[1]) continue; // a member name, not a binding
      const name = m[2];
      if (mod.defs.has(name)) pushName(mod, name);
      const imp = mod.imports.get(name);
      if (imp) {
        if (imp.name === '*') { if (m[3]) pushExport(imp.file, m[3]); else pushExport(imp.file, '*'); } else pushExport(imp.file, imp.name);
      }
    }
    for (const d of mod.dyn) {
      if (d.at < s || d.at >= e || inHole(d.at) || !followable(d.file)) continue;
      if (d.names) { for (const nm of d.names) pushExport(d.file, nm); continue; }
      // any other shape (`const [{ a }] = await Promise.all([import(..)])`): the target's functions
      // this region names; the whole module when it names none of them
      const t = loadModule(d.file);
      const named = [...t.defs.keys()].filter((nm) => new RegExp(`\\b${nm.replace(/\$/g, '\\$')}\\b`).test(text));
      if (named.length) for (const nm of named) pushExport(d.file, nm);
      else work.push({ mod: t, a: 0, b: t.code.length, label: `${libRel(t.file)}#*`, holes: [] });
    }
  }
  return hits;
}

try {
  const { Command } = await import('commander');
  const { loadConfig } = await import('../lib/core/config.js');
  const { createAuth } = await import('../lib/core/auth.js');
  const { createClient } = await import('../lib/core/client.js');
  const { COMMAND_REGISTRARS, COMMAND_REGISTRARS_BASE } = await import('../lib/core/commandRegistrars.js');
  // record the call site of every .action( so the scan starts at the source text that registered it
  const origAction = Command.prototype.action;
  Command.prototype.action = function (fn) {
    const stack = String(new Error().stack).split('\n').slice(2);
    for (const line of stack) {
      const mm = line.match(/(file:\/\/[^\s)]+|\/[^\s():]+\.m?js):(\d+):(\d+)/);
      if (!mm) continue;
      const f = mm[1].startsWith('file:') ? fileURLToPath(mm[1]) : mm[1];
      if (!f.startsWith(LIB_ROOT + '/')) continue;
      this.__site = { file: f, line: Number(mm[2]), col: Number(mm[3]) };
      break;
    }
    return origAction.call(this, fn);
  };
  const program = new Command().name('quox');
  const config = loadConfig();
  const auth = createAuth(config);
  const client = createClient(config, auth);
  const ctx = { config, auth, client, program };
  for (const [path, name] of COMMAND_REGISTRARS) {
    const mod = await import(new URL(path, COMMAND_REGISTRARS_BASE).href);
    mod[name](program, ctx);
  }

  const leaves = {};
  const unresolved = [];
  const walk = (cmd, path) => {
    for (const sub of cmd.commands) {
      if (sub.name() === 'help') continue;
      const p = [...path, sub.name()];
      if (sub._actionHandler) {
        const k = p.join(' ');
        if (trace) process.stderr.write(`leaf ${k}\n`);
        const site = sub.__site;
        if (!site) unresolved.push(k);
        else {
          const mod = loadModule(site.file);
          const lines = mod.code.split('\n');
          let off = 0; for (let i = 0; i < site.line - 1; i++) off += lines[i].length + 1;
          off += site.col - 1;
          const at = mod.code.indexOf('action', off);
          const open = at < 0 ? -1 : mod.code.indexOf('(', at);
          if (open < 0) unresolved.push(k);
          else {
            const hits = closure(mod, open, matchClose(mod.code, open) + 1);
            if (hits.size) {
              leaves[k] = {
                fs: [...hits.keys()].sort(),
                via: [...new Set([...hits.values()].flatMap((s) => [...s]))].sort(),
              };
            }
          }
        }
      }
      walk(sub, p);
    }
  };
  walk(program, []);
  if (unresolved.length) throw new Error(`could not locate the handler source of: ${unresolved.join(', ')}`);

  const keys = Object.keys(leaves).sort();
  const lines = keys.map((k) => `  ${JSON.stringify(k)}: ${JSON.stringify(leaves[k])}`);
  const body = `{"generated_by": "cli/scripts/export-fs-leaves.mjs", "note": "leaves whose handler, or a function it reaches in cli/lib, calls the local filesystem; quox_cli refuses each unless reviewed", "fixed_path_modules": ${JSON.stringify(FIXED_PATH_MODULES)}, "fixed_path_functions": ${JSON.stringify(FIXED_PATH_FUNCTIONS)}, "leaf_count": ${keys.length}, "leaves": {\n${lines.join(',\n')}\n}}\n`;
  if (check) {
    const cur = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
    if (cur !== body) { console.error('cliFsLeaves.json is stale; run: node cli/scripts/export-fs-leaves.mjs'); process.exitCode = 1; }
    else console.log(`cliFsLeaves.json is current (${keys.length} filesystem leaves)`);
  } else {
    writeFileSync(OUT, body);
    console.log(`wrote ${keys.length} filesystem leaves to ${OUT}`);
  }
} finally {
  rmSync(sandboxHome, { recursive: true, force: true });
}
process.exit(process.exitCode || 0);
