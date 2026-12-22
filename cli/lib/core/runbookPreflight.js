/**
 * RUNNER-PREFLIGHT (runner failure analysis 2026-12-15, sections 0, 4, 5): what `quox runbook check` and
 * `quox runbook run` can learn about a runbook's steps BEFORE an owner card is spent.
 *
 *   analyseStep   reads a step's run (and the script file it runs with `bash <file>`, when it does): the -p profiles its
 *                 quox calls name, whether any quox call relies on the shell's default profile (a bare `quox` or
 *                 quox-land, which calls `quox offload` itself), every offload / quox-land call with its directory and
 *                 worker, and whether it looks like an org-scoped settings write.
 *   scriptSafety  the check-time gate: a script (multi-line run, `bash -c '...'`, or `bash <file>`) must set errexit
 *                 (`set -e`, `set -euo pipefail`, `set -o errexit`); `| head` under pipefail is a warning; an org-scoped
 *                 write must declare `org: <ID>`.
 *   preflightProblems  the run-time refusal list from the gathered facts (caller, profiles, git dirs, leases).
 *   refusalMarkers     lines of step output that say something was refused (a green exit code hid one on 12-15).
 * Pure functions here; the facts come from io seams in commands/runbook.js (read-only calls, never a sign-in).
 */
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, isAbsolute } from 'node:path';

/** An org id as the platform issues it: a ULID (26 Crockford base32) or a UUID. Never a slug. */
export const ORG_ID_RE = /^(?:[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** Exit code of a preflight refusal: distinct from 2 (a check failed), and like 2 it means nothing ran. */
export const PREFLIGHT_EXIT = 4;

const expandHome = (p) => (p === '~' ? homedir() : p.startsWith('~/') ? `${homedir()}${p.slice(1)}` : p);
const unquote = (t) => String(t || '').replace(/^(['"])(.*)\1$/, '$2');

/** Command segments of a shell text: split on newlines, ;, &&, || and | (a heuristic, quoted text included). */
function segments(text) {
  return String(text || '').split(/\n|;|&&|\|\||\|/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}
const tokens = (seg) => seg.split(/\s+/).filter(Boolean);
const WRAPPERS = new Set(['sudo', 'exec', 'env', 'nohup', 'time', 'command', 'if', 'elif', 'while', 'until', 'then', 'do', 'else', '!', '(', '{']);
/** The index of a segment's command word: past VAR=value prefixes and wrappers (timeout <n>, sudo, env, exec ...). */
function commandIndex(t) {
  let i = 0;
  for (;;) {
    while (i < t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[i])) i += 1;
    if (t[i] === 'timeout') { i += 1; while (i < t.length && t[i].startsWith('-')) i += 1; i += 1; continue; }
    if (WRAPPERS.has(t[i])) { i += 1; continue; }
    return i;
  }
}
const VALUE_FLAGS = new Set(['-p', '--profile', '--as', '-o', '--output', '--org']);
const isQuoxWord = (t) => t === 'quox' || /\/quox$/.test(t);
const isLandWord = (t) => t === 'quox-land' || /\/quox-land$/.test(t);

/** The script file a run executes (`bash <file>`, `sh <file>`, `./x.sh`, `/p/x.sh`), or null. */
export function scriptFileOf(run) {
  const first = segments(run)[0] || '';
  const t = tokens(first).filter((x) => !/^[A-Z_][A-Z0-9_]*=/.test(x)); // skip VAR=value prefixes
  if (!t.length) return null;
  if (/^(?:bash|sh|\/bin\/bash|\/bin\/sh|\/usr\/bin\/env)$/.test(t[0])) {
    let i = 1;
    if (t[0] === '/usr/bin/env') { if (!/^(?:bash|sh)$/.test(t[1] || '')) return null; i = 2; }
    while (i < t.length && t[i].startsWith('-')) {
      if (/c/.test(t[i].replace(/^-+/, '')) && !t[i].startsWith('--')) return null;
      i += /^-[a-zA-Z]*o$/.test(t[i]) ? 2 : 1; // -o <option> (and -euo pipefail) take the next word
    }
    return t[i] ? unquote(t[i]) : null;
  }
  return /\.(?:sh|bash)$/.test(t[0]) ? unquote(t[0]) : null;
}

/**
 * The inline script of `bash [flags] -c '<script>'` (the rest of the run after -c), or null. Flags given to bash itself
 * (`bash -euo pipefail -c`) count: they are kept as a leading `set` line so the errexit check sees them.
 */
export function inlineScriptOf(run) {
  const parts = inlineParts(run);
  return parts ? parts.text : null;
}

/**
 * `bash [flags] -c <arg>` split in two: text = the script argument (with bash's own errexit flags as a leading `set`
 * line), outer = the run with that argument blanked to '' so the commands around it (`quox -p moo offload -- bash -c
 * '...'`, `quox ... set x && bash -c '...'`) are analysed as well. A quoted argument ends at its closing quote; an
 * unquoted one at the next blank.
 */
export function inlineParts(run) {
  const src = String(run || '');
  const m = /(?:^|[\s;&|(])(?:bash|sh)((?:\s+(?:-[a-zA-Z]*o\s+[a-z]+|-[a-zA-Z]+))*?)\s+-([a-zA-Z]*)c([a-zA-Z]*)\s+/.exec(src);
  if (!m) return null;
  const start = m.index + m[0].length;
  let end; let body;
  const q = src[start];
  if (q === "'") {
    end = src.indexOf("'", start + 1); if (end === -1) end = src.length - 1;
    body = src.slice(start + 1, end); end += 1;
  } else if (q === '"') {
    let j = start + 1; while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
    body = src.slice(start + 1, j).replace(/\\(["\\$`])/g, '$1'); end = Math.min(j + 1, src.length);
  } else {
    end = start; while (end < src.length && !/\s/.test(src[end])) end += 1;
    body = src.slice(start, end);
  }
  const flags = `${m[1]} -${m[2]}${m[3]}`.replace(/\s-$/, '').trim();
  const text = /(?:^|\s)-[a-zA-Z]*e|-o\s+errexit/.test(flags) ? `set ${flags}\n${body}` : body;
  return { text, outer: `${src.slice(0, start)}''${src.slice(end)}` };
}

const commandLines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** Does a script turn on errexit (set -e, set -eu, set -euo pipefail, set -o errexit, or `#!... bash -e`)? */
export function setsErrexit(text) {
  const src = String(text || '');
  if (/^#!.*\s-[a-zA-Z]*e[a-zA-Z]*\b/.test(src)) return true;
  const re = /(?:^|[\n;&|]|\bthen\b|\bdo\b)\s*set((?:\s+(?:-o\s+[a-z]+|[-+][a-zA-Z]+))+)/g;
  let m;
  while ((m = re.exec(src))) {
    const args = m[1];
    if (/-o\s+errexit\b/.test(args)) return true;
    if (args.split(/\s+/).some((a) => /^-[a-zA-Z]*e[a-zA-Z]*$/.test(a))) return true;
  }
  return false;
}

/**
 * Everything the gate and the preflight need from one step. readScript(path) -> text or null (tests inject; fs default).
 * -> { id, script: { kind, path?, text, readable }, profiles[], bareQuox, offload[], orgWrite, orgWriteLine }
 */
export function analyseStep(step, { readScript = defaultReadScript, cwd = process.cwd() } = {}) {
  const run = String(step.run || '');
  const file = scriptFileOf(run);
  const parts = file ? null : inlineParts(run);
  const inline = parts ? parts.text : null;
  let script = null;
  if (file) {
    const path = isAbsolute(expandHome(file)) ? expandHome(file) : resolve(cwd, file);
    const text = readScript(path);
    script = { kind: 'file', path, text: text ?? '', readable: text != null };
  } else if (inline) script = { kind: 'bash -c', text: inline, readable: true };
  else if (commandLines(run).length > 1) script = { kind: 'multi-line', text: run, readable: true };
  // A bash -c step is read twice: the run with the script argument blanked (the commands around it), then the script
  // itself; never the run line split mid-quote.
  const body = [parts ? parts.outer : run, parts ? parts.text : '', script && script.kind === 'file' ? script.text : '', step.verify || ''].join('\n');
  // Simple NAME=value assignments in the step resolve $NAME / ${NAME} / "$NAME" in later words; a word still holding a
  // $ is only known at run time (e.g. from QUOX_RUNBOOK_INPUT) and is listed as dynamic, never guessed.
  const vars = {};
  for (const seg of segments(body)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"$`]*"|'[^']*'|[^\s$`'"]+)$/.exec(seg);
    if (m) vars[m[1]] = unquote(m[2]);
  }
  const sub = (w) => unquote(String(w)).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, a, b) => (vars[a || b] !== undefined ? vars[a || b] : all));
  const dynamic = new Set();

  const profiles = new Set();
  let bareQuox = false; let bareNeedsPerson = false;
  const offload = [];
  let orgWrite = false; let orgWriteLine = null;
  const writeProfiles = new Set(); // the profile each org write runs as ('' = the default a bare quox resolves to)
  let lastCd = null;
  for (const seg of segments(body)) {
    const t = tokens(seg);
    if (t[0] === 'cd' && t[1]) { lastCd = sub(t[1]); continue; }
    const envProfile = (t.find((x) => /^QUOX_PROFILE=/.test(x)) || '').split('=')[1];
    const envWorker = (t.find((x) => /^QUOX_OFFLOAD_WORKER=/.test(x)) || '').split('=')[1];
    // quox-land runs its offload on `--worker "${QUOX_LAND_WORKER:-w2}"` (a VAR= prefix or an export earlier in the
    // step) and takes no --worker flag, so its lease check is on that worker, never on "default" (OCULUS 2026-12-21: two
    // owner-approved lands were refused 'offload worker "default" lease is NONE' while w3, the worker named, was leased).
    const landWorker = (t.find((x) => /^QUOX_LAND_WORKER=/.test(x)) || '').split('=')[1] || vars.QUOX_LAND_WORKER || 'w2';
    const ci = commandIndex(t);
    const qi = isQuoxWord(t[ci] || '') ? ci : -1;
    const li = isLandWord(t[ci] || '') ? ci : -1;
    if (li !== -1) {
      // quox-land <worktree>: it cds into the worktree and runs `quox offload` there as the shell's default profile.
      // It runs `quox offload` as the default profile (bareQuox), but that reuses a live lease (checked below), and
      // only re-leasing needs a person, so it does not set bareNeedsPerson.
      bareQuox = true;
      const wt = t.slice(li + 1).find((x) => !x.startsWith('-'));
      const path = wt ? sub(wt) : (lastCd || null);
      if (path && path.includes('$')) dynamic.add(`quox-land worktree ${path}`);
      else offload.push({ via: 'quox-land', path, hasDir: Boolean(wt), workers: [sub(landWorker)] });
    }
    if (qi === -1) continue;
    const rest = t.slice(qi + 1);
    const dd = rest.indexOf('--');
    const head = dd === -1 ? rest : rest.slice(0, dd);
    let prof = envProfile || null;
    head.forEach((x, i) => {
      if ((x === '-p' || x === '--profile') && head[i + 1]) prof = unquote(head[i + 1]);
      else if (/^(?:-p|--profile)=/.test(x)) prof = unquote(x.split('=').slice(1).join('='));
    });
    if (prof) prof = sub(prof);
    if (prof && prof.includes('$')) dynamic.add(`profile ${prof}`);
    else if (prof) profiles.add(prof); else { bareQuox = true; bareNeedsPerson = true; }
    if (head.includes('offload') && !/^(?:status|leases|release)$/.test(head[head.indexOf('offload') + 1] || '')) {
      const di = head.findIndex((x) => x === '--dir' || x.startsWith('--dir='));
      const dir = di === -1 ? null : (head[di].includes('=') ? head[di].split('=').slice(1).join('=') : head[di + 1]);
      const wi = head.findIndex((x) => x === '--worker' || x.startsWith('--worker='));
      const w = wi === -1 ? null : (head[wi].includes('=') ? head[wi].split('=').slice(1).join('=') : head[wi + 1]);
      const path = dir ? sub(dir) : (lastCd || null);
      if (path && path.includes('$')) dynamic.add(`offload dir ${path}`);
      else {
        // --fresh (before the --) is a fresh lease: the step IS the renew, so the preflight does not need it live.
        const use = { via: 'quox offload', path, hasDir: Boolean(dir), workers: [w ? sub(w) : (envWorker || 'default')] };
        if (head.includes('--fresh')) use.fresh = true;
        offload.push(use);
      }
    }
    const words = head.filter((x, i) => !x.startsWith('-') && !VALUE_FLAGS.has(head[i - 1]));
    const writeVerb = words.some((x) => /^(?:set|enable|disable)$/.test(x));
    const settingNoun = words.some((x) => /(?:^|-)(?:enforcement|policy)$/.test(x));
    const readVerb = words.some((x) => /^(?:show|get|list|status|view|describe)$/.test(x));
    if (words[0] !== 'config' && (writeVerb || (settingNoun && !readVerb))) {
      if (!orgWrite) { orgWrite = true; orgWriteLine = seg.slice(0, 200); }
      writeProfiles.add(prof || '');
    }
  }
  if (step.org) orgWrite = true;
  // creates_profile: this step signs that profile in itself (a fixture signup), so the preflight exempts it (quox#2294).
  const createsProfile = typeof step.creates_profile === 'string' && step.creates_profile.trim() ? step.creates_profile.trim() : null;
  return { id: step.id, script, profiles: [...profiles], bareQuox, bareNeedsPerson, offload, orgWrite, orgWriteLine, writeProfiles: [...writeProfiles], dynamic: [...dynamic], createsProfile };
}

function defaultReadScript(path) {
  try { return existsSync(path) ? readFileSync(path, 'utf8') : null; } catch { return null; }
}

/**
 * Does a script run commands one after another (so a failure in one lets the next run)? A file or multi-line script
 * does; a bash -c text does when it has `;`, a newline or `&` outside quotes. One pipeline (under pipefail) or an
 * && / || chain stops on its own and is exempt.
 */
export function sequencesCommands(script) {
  if (!script) return false;
  if (script.kind !== 'bash -c') return true;
  const bare = String(script.text).replace(/^set [^\n]*\n/, '').replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""');
  const flat = bare.replace(/&&/g, ' ').replace(/\d*>&\d*-?|&>>?|<&\d*-?/g, ' ').replace(/\s+$/, '');
  return /[;\n&]/.test(flat);
}

/** The check-time gate over every step -> { errors, warnings } (errors make the runbook not valid; nothing runs). */
export function scriptSafety(manifest, opts = {}) {
  const errors = []; const warnings = [];
  for (const s of manifest.steps) {
    const a = analyseStep(s, opts);
    const at = `step ${s.id}`;
    if (a.script) {
      const where = a.script.kind === 'file' ? `the script ${a.script.path}` : `its ${a.script.kind} script`;
      if (!a.script.readable) errors.push(`${at} runs ${where}, which cannot be read, so its safety cannot be checked`);
      else if (sequencesCommands(a.script) && !setsErrexit(a.script.text)) errors.push(`${at}: ${where} does not stop on the first failure: add \`set -euo pipefail\` (or set -e / set -o errexit) at its top. Without it a failed command (an org switch that did not happen) lets the next one run`);
      if (a.script.readable && /pipefail/.test(a.script.text) && /\|\s*head\b/.test(a.script.text)) warnings.push(`${at}: \`| head\` under pipefail can kill the script with SIGPIPE (exit 141) once head has read enough`);
    }
    if (a.dynamic.length) warnings.push(`${at}: ${a.dynamic.join(', ')} is only known at run time, so the preflight cannot check it; the script must check it itself`);
    if (a.orgWrite && !s.org) errors.push(`${at} looks like an org-scoped settings write (${a.orgWriteLine || 'org'}) but declares no \`org: <ID>\`; declare the org id (not a slug) so the runner can check whoami names that org first`);
  }
  return { errors, warnings };
}

/**
 * Why a profile is not a signed-in person (null = it is): missing, signed out, or an agent identity. The runner reads
 * this AFTER a creates_profile step too, so a signup step that exited 0 without signing the profile in fails (quox#2294).
 */
export function profileProblem(who, f) {
  if (!f || f.exists === false) return `${who} does not exist`;
  return HUMAN_PROBLEM(who, f);
}

const HUMAN_PROBLEM = (who, f) => {
  if (!f || f.signed_in === false || (!f.email && !f.user_id)) return `${who} is not signed in (no identity could be read)`;
  const kind = String(f.kind || '').toLowerCase(); const actor = String(f.actor_type || '').toLowerCase();
  if (kind === 'resident' || ['agent', 'resident', 'service'].includes(actor) || /@agents\.quox\.local$/i.test(String(f.email || ''))) {
    return `${who} is an agent identity (${f.email || f.user_id}${kind ? `, ${kind}` : ''}${actor ? `, ${actor}` : ''}), not a person: pool leases, PIN steps and owner writes refuse an agent`;
  }
  return null;
};

/** A profile URL the runner accepts: https anywhere, or plain http to this machine's loopback (localhost, 127.x, ::1). */
export function urlAllowed(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol === 'https:') return true;
  if (u.protocol !== 'http:') return false;
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/**
 * The refusal list from the facts gathered for a run (empty = go). facts:
 *   caller          the identity this `quox runbook run` resolved (who the record and witness name)
 *   defaultProfile  { name, ...identity } the profile a bare `quox` in a step resolves to (steps inherit this shell)
 *   profiles        { <name>: { exists, url, signed_in, email, user_id, org_id, kind, actor_type, error } }
 *   gitRepo         { <path>: boolean }
 *   leases          the `quox offload leases` report ({ leases: [{ worker, lease, ... }] }) or { error }
 */
export function preflightProblems(analyses, facts) {
  const problems = [];
  const c = HUMAN_PROBLEM('the identity running this runbook', facts.caller);
  if (c) problems.push(`${c}. Run it from a person's profile: quox -p <your profile> runbook run <file>`);
  const bare = analyses.filter((a) => a.bareNeedsPerson);
  if (bare.length) {
    const d = facts.defaultProfile || {};
    const p = HUMAN_PROBLEM(`the default profile ${d.name ? `"${d.name}"` : ''} (what a quox call without -p resolves to in this shell)`, d);
    if (p) problems.push(`${p}; ${bare.map((a) => a.id).join(', ')} call quox without -p (or quox-land). Pass -p <human profile> on every quox call, or set QUOX_PROFILE for the runner`);
  }
  const names = [...new Set(analyses.flatMap((a) => a.profiles))];
  // creates_profile: the declaring step signs the profile in itself, so it may not exist or be signed in yet. The
  // exemption holds only when no earlier step uses it; the runner re-checks the profile right after that step.
  const creators = new Map();
  analyses.forEach((a, i) => { if (a.createsProfile && !creators.has(a.createsProfile)) creators.set(a.createsProfile, { id: a.id, index: i }); });
  for (const n of names) {
    const f = (facts.profiles || {})[n];
    const users = analyses.filter((a) => a.profiles.includes(n)).map((a) => a.id).join(', ');
    const creator = creators.get(n);
    if (creator) {
      const early = analyses.filter((a, i) => i < creator.index && a.profiles.includes(n)).map((a) => a.id);
      if (early.length) problems.push(`profile "${n}" is used by ${early.join(', ')} before step ${creator.id} signs it in (creates_profile); move those steps after it, or sign it in yourself first`);
      if (f && f.exists !== false && f.url && !urlAllowed(f.url)) problems.push(`profile "${n}" (created by ${creator.id}) points at ${f.url}: plain http to a non-loopback host, not https; re-point it to the platform's https URL first`);
      continue;
    }
    if (!f || f.exists === false) { problems.push(`profile "${n}" (used by ${users}) does not exist; create it first (quox config profile add ${n} --url https://...)`); continue; }
    if (!urlAllowed(f.url)) problems.push(`profile "${n}" (used by ${users}) points at ${f.url || 'no URL'}: plain http to a non-loopback host, not https; re-point it to the platform's https URL first`);
    const h = HUMAN_PROBLEM(`profile "${n}" (used by ${users})`, f);
    if (h) problems.push(`${h}${f.error ? ` (${String(f.error).slice(0, 160)})` : ''}. Sign it in yourself first (quox -p ${n} login); the runner never signs anything in`);
  }
  for (const a of analyses) {
    for (const o of a.offload) {
      const path = o.path ? expandHome(o.path) : facts.cwd;
      const repo = (facts.gitRepo || {})[path];
      if (!repo) problems.push(`${a.id} calls ${o.via} ${o.hasDir ? `with ${path}` : `from ${path} (no --dir and no cd before it)`}, which is not a git repository; ${o.via} refuses outside one. Pass --dir <repo> (or the worktree to quox-land)`);
    }
  }
  const workers = [...new Set(analyses.flatMap((a) => a.offload.flatMap((o) => o.workers)))];
  if (workers.length) {
    const rep = facts.leases || {};
    if (rep.error) problems.push(`the offload leases could not be read (${String(rep.error).slice(0, 160)}), so ${workers.join(', ')} cannot be confirmed live`);
    else {
      // Steps run in order: a worker renewed by an earlier `offload --fresh` needs no live lease after it, and a fresh
      // use renews it itself. Only a non-fresh use before any renew needs the lease live now (quox#2257).
      const renewed = new Set(); const needsLive = new Set();
      for (const a of analyses) {
        for (const o of a.offload) {
          for (const w of o.workers) {
            if (o.fresh) renewed.add(w);
            else if (!renewed.has(w)) needsLive.add(w);
          }
        }
      }
      for (const w of workers) {
        const l = (rep.leases || []).find((x) => x.worker === w);
        if (!l) problems.push(`offload worker "${w}" is not configured on this box`);
        else if (needsLive.has(w) && !['OK', 'EXPIRING'].includes(l.lease)) problems.push(`offload worker "${w}" lease is ${l.lease}${l.vmid ? ` (vm ${l.vmid})` : ''}; offload would refuse or re-lease. Renew it first${l.renew ? `: ${l.renew}` : ''}`);
      }
    }
  }
  return problems;
}

/** Lines that say a command was refused or failed, whatever the exit code said (ANSI stripped). */
const MARKERS = [
  [/^\s*✖/, 'a line starting with ✖'],
  [/No organisation with slug or name/i, 'No organisation with slug or name'],
  [/\bHTTP 4\d\d\b/, 'HTTP 4xx'],
  [/\b403\b/, '403'],
];
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
export const stripAnsi = (s) => String(s).replace(ANSI_RE, '');
export function refusalMarker(line) {
  const l = stripAnsi(line);
  for (const [re, label] of MARKERS) if (re.test(l)) return label;
  return null;
}

/**
 * A terminal line as it was last DRAWN: a prompt that redraws itself on every key (erase line, back to column 1, draw
 * again) leaves every partial value in the raw bytes, so a typed secret survived redaction as its prefixes. Replay the
 * line on a one-line terminal with a cursor: CR, backspace, CSI n G / C / D move it; CSI K and J (0 from the cursor,
 * 1 to the cursor, 2 the whole line) erase; every other escape is dropped. Cursor up/down is not emulated.
 */
export function renderLine(line) {
  const src = String(line);
  if (!/[\r\b\u001b]/.test(src)) return src; // eslint-disable-line no-control-regex
  const cells = []; let cur = 0;
  const at = (n) => { while (cells.length < n) cells.push(' '); };
  const chars = [...src];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '\r') { cur = 0; continue; }
    if (ch === '\b') { cur = Math.max(0, cur - 1); continue; }
    if (ch === '\u001b') {
      if (chars[i + 1] === '[') {
        let j = i + 2; let params = '';
        while (j < chars.length && /[0-9;?]/.test(chars[j])) { params += chars[j]; j += 1; }
        while (j < chars.length && /[ -/]/.test(chars[j])) j += 1; // intermediate bytes
        const fin = chars[j] || ''; const n = parseInt(params.split(';')[0], 10);
        if (fin === 'G') cur = Math.max(0, (Number.isNaN(n) ? 1 : n) - 1);
        else if (fin === 'C') cur += Number.isNaN(n) || n < 1 ? 1 : n;
        else if (fin === 'D') cur = Math.max(0, cur - (Number.isNaN(n) || n < 1 ? 1 : n));
        else if (fin === 'K' || fin === 'J') {
          const mode = Number.isNaN(n) ? 0 : n;
          if (mode === 0) cells.length = Math.min(cells.length, cur);
          else if (mode === 1) { at(cur + 1); for (let k = 0; k <= cur; k += 1) cells[k] = ' '; }
          else cells.length = 0; // 2 (and 3 for J): the whole line
        }
        // every other CSI (colours, modes) is dropped
        i = j;
        continue;
      }
      if (chars[i + 1] === ']') { // OSC ... BEL or ST: dropped
        let j = i + 2; while (j < chars.length && chars[j] !== '\u0007' && !(chars[j] === '\u001b' && chars[j + 1] === '\\')) j += 1;
        i = chars[j] === '\u001b' ? j + 1 : j;
        continue;
      }
      i += 1; // a two-character escape: dropped
      continue;
    }
    at(cur); cells[cur] = ch; cur += 1;
  }
  return cells.join('');
}

/** The first balanced JSON object in a text (whoami may print an info line after its JSON). */
export function firstJson(text) {
  const s = String(text || ''); const i = s.indexOf('{');
  if (i === -1) return null;
  let depth = 0; let inStr = false; let esc = false;
  for (let j = i; j < s.length; j += 1) {
    const ch = s[j];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) { try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } } }
  }
  return null;
}
