/**
 * SLOT-RUN B (owner 2026-10-16: "if its a request to run the command, let me just say yes"). A slot message may
 * carry ONE command for the human to run here (`quox slot say <slot> --run '<command>' "<why>"`, stored by the
 * collector as the message's `run` field, never executed server-side).
 *
 * The TUI shows it with the shared ask: "▶ SENDER asks you to run this here: why", the FULL command in a code
 * block (wrapped, never truncated: this is a confirm-what-you-see boundary), then "Run it? y/N/c". y hands the
 * terminal over (like /restart: the user's own shell, stdio inherited, so OTP and login prompts work), then
 * the TUI resumes and prints the exit code.
 *
 * Rules (non-negotiable): never auto-run; only from a verified sender (author_identity) in this org, otherwise
 * shown but refused; one command; the ask expires after RUN_TTL_MS; never through the model (no turn, never a
 * terminal_suggest_command offer); secret-shaped or destructive commands need "run" typed instead of y.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, mkdtempSync, statSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { redactSecrets } from './secretShape.js';
import { askText, askAnswer } from './ask.js';
import { looksLikeKey } from './connect.js';
import { resolveCliSlash } from './slash/cliCommand.js';
import { tokenize } from './bang.js';
import { codeRows } from './slotFormat.js';
import { RUN_BAD_RE, hiddenCharsRe, inertChars } from './hiddenChars.js'; // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class
import { graphemes } from './textBuffer.js';
import { TERMINAL_RESTORE } from './slash/restart.js';
import { PASTE_ON } from './keys.js';
import { isWebPty, SHELL_REFUSED } from './webPty.js';

export const RUN_TTL_MS = 10 * 60 * 1000;
export const RUN_MAX_LEN = 2000;
// Same rule as the collector (devSlotMessagesStore validateRunCommand): one line, nothing that can make the
// screen differ from what runs (control/ESC/CR, bidi overrides, zero-width, line separators).

/** FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: a REFUSED command made inert for display, each hidden character named (`⟨U+001B⟩`). */
export const inertRunCmd = inertChars;

/** null when cmd may be offered as one run command; otherwise why not (same rule as the collector and `slot say --run`). */
export function runCmdProblem(cmd) {
  const c = String(cmd ?? '');
  if (!c.trim()) return 'the command is empty';
  if (c.length > RUN_MAX_LEN) return `the command is too long (max ${RUN_MAX_LEN} characters)`;
  if (RUN_BAD_RE.test(c)) return 'it must be one command on one line, without control, bidi or zero-width characters';
  return null;
}

// VULCAN: the why sits beside a command a person may run, so it must not hide, recolour, link or reorder text on their
// terminal. Same rule as the collector (devSlotMessagesStore sanitizeRunWhy), applied again here before anything is
// drawn: line breaks stay (U+2028/2029 become \n), a tab becomes a space, every other C0 control, DEL, C1 control, bidi
// embedding/isolate and zero-width character is removed.
const WHY_STRIP_RE = hiddenCharsRe({ keepNewline: true }); // FND_01M7NEY5Q68N0SSH9V7RS2FMQ2: the one shared class, line breaks kept
export function cleanRunWhy(text) {
  if (text === undefined || text === null) return '';
  return String(text).replace(/[\u2028\u2029]/g, '\n').replace(/[\t\u00a0]/g, ' ').replace(WHY_STRIP_RE, '');
}

/**
 * CLI-QUOXON-13: the server's expiry (the org's run_request_ttl_min) wins when the request carries one (expires_at on a
 * run request row, run_expires_at on a message), measured on this window's clock; an already past one is expired now.
 * Without one (or an unreadable one) the ask lasts RUN_TTL_MS.
 */
export function runExpiresAt(m, now = Date.now(), wallNow = Date.now()) {
  const at = Date.parse(m?.run_expires_at ?? m?.expires_at ?? '');
  return Number.isFinite(at) ? now + Math.max(0, at - wallNow) : now + RUN_TTL_MS;
}

/**
 * CLI-QUOXON-13: how long a run request lasts, in words, for an "expired while it waited" note. An owner-routed one
 * (a slot no person holds) lasts as long as the org setting says (`quox approvals run-ttl`, 15 minutes unless an org
 * admin changed it); one sent to a slot a person holds lasts 10 minutes.
 */
export function runLastsNote(rq) {
  return rq && rq.ownerRouted
    ? 'run requests to a slot nobody holds last as long as this org sets with quox approvals run-ttl, 15 minutes by default'
    : 'run requests last 10 minutes';
}

/**
 * -> null (no run request) | { id, slot, cmd, why, who, runnable, refuse, danger, editable, expiresAt }.
 * recorded (QUOXON RUN-REQUEST): this window can record the decision on the server (api.slotRunDecide), so the
 * request may be edited (e) and its result goes back to the sender. Without it the card is the original y/N/c.
 */
export function runRequest(m, { orgId = null, now = Date.now(), wallNow = Date.now(), recorded = false, readScript = null } = {}) {
  if (!m || m.run === undefined || m.run === null || m.run === '') return null;
  const cmd = String(m.run);
  const who = String(m.from || m.author_identity || 'someone').replace(/\s*\(.*$/, '').trim() || 'someone';
  let refuse = null;
  if (!m.author_identity) refuse = `${who} is not a verified sender, so this window will not run it`;
  else if (orgId && m.org_id && m.org_id !== orgId) refuse = `it came from another org, so this window will not run it`;
  else if (cmd.length > RUN_MAX_LEN || !cmd.trim() || RUN_BAD_RE.test(cmd)) refuse = 'it is not one plain command on one line, so this window will not run it';
  const otherOrg = Boolean(refuse && m.author_identity && orgId && m.org_id && m.org_id !== orgId); // QUOXON ONE-PROMPT: held for the org, listed by /waiting
  const sc = refuse ? { script: null, danger: null } : runScriptCheck(cmd, readScript, runDanger(cmd));
  // interactive (owner 2026-11-11): the sender marked it as needing a terminal (`--interactive`), so the card recommends r.
  // needsTerminal (RUN-TTY 2026-11-14): the sender marked it --needs-terminal (it prompts), so y runs it here, not in the background.
  return { id: m.id || null, slot: m.slot_name || null, fromSlot: m.from_slot || null, sender: m.author_identity ? String(m.author_identity) : null, cmd, why: cleanRunWhy(m.text).trim(), who, runnable: !refuse, refuse, danger: sc.danger, ...(sc.script ? { script: sc.script } : {}), editable: Boolean(recorded && !refuse && m.id && m.slot_name), interactive: m.run_interactive === true, needsTerminal: m.run_needs_terminal === true, fromOrg: m.org_id || null, ...(otherOrg ? { otherOrg: true } : {}), expiresAt: runExpiresAt(m, now, wallNow) };
}

// QUOXON RUN-REQUEST, scripts (live gap 2026-11-11): `bash <file>` showed only that line, so a script was approved
// unseen. A command that runs a local file now shows the file (bounded), carries its sha256 (checked again before it
// runs), and a file this window cannot show needs "run" typed.
export const RUN_SCRIPT_MAX_BYTES = 64 * 1024;
export const RUN_SCRIPT_SHOW_LINES = 120;
const INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'python', 'python2', 'python3', 'node', 'perl', 'ruby', 'php', 'deno', 'bun', 'source', '.']);
const NO_FILE_FLAGS = new Set(['-c', '-e', '-m', '-p', '--eval', '--print', '--command']);
const PREFIX_WORDS = new Set(['sudo', 'doas', 'env', 'exec', 'time', 'nohup', 'nice']);

/** The local file a command runs (first one found), or null. afterCd: a cd came first, so the path is uncertain. */
export function runScriptPath(cmd) {
  let afterCd = false;
  for (const seg of String(cmd || '').split(/&&|\|\||;|\|/)) {
    let w = tokenize(seg.trim());
    while (w.length && (PREFIX_WORDS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
    if (!w.length) continue;
    if (w[0] === 'cd' || w[0] === 'pushd') { afterCd = true; continue; }
    if (/^\.\.?\//.test(w[0])) return { path: w[0], afterCd };
    if (!INTERPRETERS.has(w[0].split('/').pop())) continue;
    for (const t of w.slice(1)) {
      if (NO_FILE_FLAGS.has(t)) break;
      if (t.startsWith('-')) continue;
      return { path: t, afterCd };
    }
  }
  return null;
}

const INVISIBLE = [[0x200b, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069], [0xfeff, 0xfeff]];
/** A file line made safe to show: control characters become ^X, invisible/bidi characters <U+XXXX>. */
function visibleLine(line) {
  let out = ''; let hidden = false;
  for (const ch of line) {
    const c = ch.codePointAt(0);
    if (c === 9) out += ch;
    else if (c < 32 || c === 127) { out += c === 127 ? '^?' : `^${String.fromCharCode(c + 64)}`; hidden = true; }
    else if ((c >= 0x80 && c <= 0x9f) || INVISIBLE.some(([a, b]) => c >= a && c <= b)) { out += `<U+${c.toString(16).toUpperCase().padStart(4, '0')}>`; hidden = true; }
    else out += ch;
  }
  return { out, hidden };
}

/** Read the file a run request runs, as this window sees it. -> { ok, path, abs, sha256, size, lines, hidden } | { ok: false, path, abs, problem }. */
export function readRunScript(p, { cwd = process.cwd(), home = homedir(), read = readFileSync, stat = statSync } = {}) {
  const path = String(p);
  const abs = path === '~' || path.startsWith('~/') ? join(home, path.slice(2)) : isAbsolute(path) ? path : resolve(cwd || process.cwd(), path);
  try {
    const st = stat(abs);
    if (!st.isFile()) return { ok: false, path, abs, problem: `${path} cannot be read (not a file)` };
    if (st.size > RUN_SCRIPT_MAX_BYTES) return { ok: false, path, abs, problem: `${path} is too large to show (${st.size} bytes, max ${RUN_SCRIPT_MAX_BYTES})` };
    const buf = read(abs);
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
    const text = raw.toString('utf8').replace(/\n$/, '');
    let hidden = false;
    const lines = text.split('\n').map((l) => { const v = visibleLine(l.replace(/\r$/, '^M')); hidden ||= v.hidden; return v.out; });
    return { ok: true, path, abs, sha256: createHash('sha256').update(raw).digest('hex'), size: raw.length, lines, hidden };
  } catch (e) {
    return { ok: false, path, abs, problem: `${path} cannot be read (${e?.code || 'error'})` };
  }
}

/** The script a command runs, and the danger it adds: a file this window cannot show or with hidden characters wins; else the first dangerous line in it. */
export function runScriptCheck(cmd, readScript, baseDanger = null) {
  if (typeof readScript !== 'function') return { script: null, danger: baseDanger };
  const sp = runScriptPath(cmd);
  if (!sp) return { script: null, danger: baseDanger };
  const script = sp.afterCd
    ? { ok: false, path: sp.path, abs: null, problem: `it changes directory before running ${sp.path}, so which file runs is not certain` }
    : readScript(sp.path);
  if (!script.ok) return { script, danger: `Unchecked file: this window cannot show the file it runs (${script.problem})` };
  if (script.hidden) return { script, danger: 'The file it runs has hidden control characters' };
  if (baseDanger) return { script, danger: baseDanger };
  for (const l of script.lines) { const d = runDanger(l); if (d) return { script, danger: `The file it runs: ${d[0].toLowerCase()}${d.slice(1)}` }; }
  return { script, danger: null };
}

/**
 * VULCAN (additive, the title is unchanged): the line under a run card's title naming the server-verified sender
 * (author_identity), cleaned like the why and kept to one line. When the sender's claimed label does not match the
 * verified identity's name (agent:quoxon -> quoxon, owner@x -> owner, user:moo -> moo), the line says so.
 * -> string | null (no verified sender: the card already refuses it).
 */
export function runSenderLine(run) {
  if (!run?.sender) return null;
  const id = cleanRunWhy(run.sender).replace(/\s+/g, ' ').trim();
  if (!id) return null;
  const name = (id.includes('@') ? id.split('@')[0] : id.split(':').pop()).toLowerCase();
  const label = String(run.who || '').trim().toLowerCase();
  const differs = Boolean(label) && label !== 'someone' && label !== name && label !== id.toLowerCase();
  return `verified sender: ${id}${differs ? ' ⚠ label differs from verified sender' : ''}`;
}

/** The rows that show the file under the command (shared by the card renderers). */
export function scriptRows(script, width) {
  if (!script) return [];
  const w = Math.max(20, width);
  if (!script.ok) return wrapWords(`The file it runs: ${script.problem}`, w).map((l) => [{ t: l, role: 'warn', bold: true }]);
  const rows = wrapWords(`The file it runs: ${script.abs} (${script.size} bytes, sha256 ${script.sha256.slice(0, 12)}), shown below:`, w).map((l) => [{ t: l, role: 'label' }]);
  rows.push(...codeRows(script.lines.slice(0, RUN_SCRIPT_SHOW_LINES).map((l) => l || ' '), w));
  const more = script.lines.length - RUN_SCRIPT_SHOW_LINES;
  if (more > 0) rows.push(...wrapWords(`… ${more} more lines not shown. Read them all before you answer: less ${script.abs}`, w).map((l) => [{ t: l, role: 'warn', bold: true }]));
  return rows;
}

// Destructive shell shapes (the bang runner has no shell danger list of its own; these are the ones that cost
// real work to undo). Matching one means "type run", never a refusal: it is the human's machine.
const DESTRUCTIVE = [
  /(^|[\s;&|(])rm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)*-[a-zA-Z]*[rRf]/, /(^|[\s;&|(])sudo\s/, /(^|[\s;&|(])doas\s/,
  /(^|[\s;&|(])mkfs(\.\w+)?\s/, /(^|[\s;&|(])dd\s+[^|;&]*\bof=/, />\s*\/dev\/(sd|nvme|hd|vd|disk)/,
  /\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/, /\bgit\s+push\b[^|;&]*\s(--force\b|-f\b|--force-with-lease\b|--delete\b)/,
  /\bgit\s+reset\s+--hard\b/, /\bgit\s+clean\s+-[a-zA-Z]*f/, /\bchmod\s+-R\b/, /\bchown\s+-R\b/,
  /:\(\)\s*\{/, /(^|[\s;&|(])(shutdown|reboot|halt|poweroff)\b/, /\bdrop\s+(table|database)\b/i, /\bdocker\s+(system\s+prune|volume\s+rm)\b/,
  /(^|[\s;&|(])dd\s/, // QUOXON RUN-REQUEST: any dd, not only one writing a device (reading a disk is still a disk)
];
// QUOXON RUN-REQUEST (owner 2026-11-10): the other shapes the owner named. Each needs "run" typed, with its own reason.
const SSH_KEY = [/\b(ssh|scp|sftp)\b[^|;&]*\s-i\s*\S/, /\bssh-add\b/, /\brsync\b[^|;&]*-e\s*['"]?ssh\b[^'"]*\s-i\s/];
const SECRET_READ = /(^|[\s='"\/~:])(\.env(\.[\w.-]+)?|id_(rsa|dsa|ecdsa|ed25519)\b|[\w.-]*\.pem|[\w.-]*\.key|\.npmrc|\.netrc|\.pgpass|\.git-credentials|\.aws\/credentials|\.ssh\/\S*|\.kube\/config|kubeconfig|credentials(\.json)?|[\w.-]*(token|secret)[\w.-]*)(?=$|[\s;&|'")])/i;
const SEND_FILE = /\b(curl|wget|http|https|nc|ncat)\b[^|;&]*(\s-d\s*@|\s--data(-binary|-raw|-urlencode)?[=\s]+@|\s-F\s*['"]?[^\s=]+=@|\s-T\s|\s--upload-file\b|\s--post-file\b)/;
const SERVICE = [
  /\bsystemctl\s+(--user\s+)?(restart|stop|disable|kill|mask|reload|isolate)\b/, /\bservice\s+\S+\s+(restart|stop)\b/,
  /\bdocker(-compose|\s+compose)\b[^|;&]*\s(down|rm|kill|stop|restart)\b/, /\bdocker\s+(stop|kill|rm|restart)\b/,
];

/** null when y is enough; otherwise the reason "run" must be typed. Reuses the bang secret check and the quox CLI leaf policy. */
export function runDanger(cmd) {
  const c = String(cmd || '');
  if (looksLikeKey(c)) return 'It contains something that looks like a key or token';
  const words = tokenize(c);
  if (words[0] === 'quox' || words[0] === 'q') {
    const hit = resolveCliSlash(`/${words[1] || ''}`, words.slice(2).map(w => (/[\s"']/.test(w) ? JSON.stringify(w) : w)).join(' '));
    if (hit?.cls === 'never') return `${hit.display} is a never-from-chat quox command`;
  }
  if (DESTRUCTIVE.some(re => re.test(c))) return /(^|[\s;&|(])(sudo|doas)\s/.test(c) ? 'It runs as root' : 'It looks destructive';
  if (SSH_KEY.some(re => re.test(c))) return 'It uses an ssh key';
  if (SEND_FILE.test(c)) return 'It sends a local file over the network';
  if (SECRET_READ.test(c)) return 'It touches keys, tokens or a .env file';
  if (SERVICE.some(re => re.test(c))) return 'It stops or restarts a service';
  return null;
}

/**
 * 'run' (in the background) | 'run-here' (interactive, the terminal handed over) | 'needs-run' (y or r on a dangerous
 * one) | 'edit' | 'no' | 'chat' | 'command'. r and "run here" exist only on a request the server records (the only kind
 * that ever runs); an unrecorded card keeps y/N/c. RUN-TTY: a recorded request marked --needs-terminal hands the
 * terminal to a sender-chosen command, so it never runs on a single key: only "run here", typed, runs it (here, never in
 * the background); y, r and run are 'needs-run' (VULCAN 2026-11-14).
 */
export function runAnswer(text, req) {
  const t = String(text ?? '').trim();
  if (req?.editable && req?.needsTerminal) {
    if (/^run\s+here$/i.test(t)) return 'run-here';
    if (/^(run|r)$/i.test(t) || askAnswer(t) === 'yes') return 'needs-run';
  }
  if (/^run$/i.test(t)) return 'run';
  if (req?.editable && /^run\s+here$/i.test(t)) return 'run-here';
  if (req?.editable && /^r$/i.test(t)) return req?.danger ? 'needs-run' : 'run-here';
  if (req?.editable && /^e(dit)?$/i.test(t)) return 'edit';
  const a = askAnswer(t);
  if (a === 'yes') return req?.danger ? 'needs-run' : 'run';
  return a;
}

/**
 * AS-24 (owner 2026-11-23): the refusal said when a run request runs a file this window could not check (runScriptCheck
 * script.ok false) and the answer did not run it. Plain words: what happened, then the one thing to do. Display only: the
 * keys and what each does are runAnswer's, unchanged. -> string | null (not an unchecked-file request).
 */
export function uncheckedRefusal(run) {
  if (!run?.script || run.script.ok !== false) return null;
  const reason = String(run.script.problem || 'it cannot be read').replace(/ \(([^()]*)\)$/, ', $1');
  const todo = run.editable && run.needsTerminal ? 'type run here (it runs in this terminal); n to decline; e to edit; c to ask in chat'
    : run.editable ? 'type run (in the background) or run here (here, interactive); n to decline; e to edit; c to ask in chat'
      : 'type run; n to decline; c to ask in chat';
  return `Not run yet. ${run.script.path} could not be checked (${reason}). To run it anyway, ${todo}.`;
}

const len = (s) => graphemes(String(s)).length;
function wrapWords(text, width) {
  const out = []; let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (line && len(line) + 1 + len(w) > width) { out.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out;
}

/** The ask as rows of segments (render.js paints them; slotFormat rows shape). */
export function runAskRows(req, width) {
  const w = Math.max(20, width);
  const head = askText(req.edited ? `You edited ${req.who}'s command. This is what will run:` : `${req.who} asks you to run this here:`, { keys: '' }) + (req.why ? ` ${req.why}` : '');
  const rows = wrapWords(head, w).map((l, i) => [{ t: i ? `  ${l}` : l, role: 'ask', bold: true }]);
  // wrapWords may push an indented continuation over the width: re-wrap continuations at w - 2
  const fixed = [];
  for (const r of rows) { if (len(r[0].t) <= w) fixed.push(r); else for (const p of wrapWords(r[0].t, w - 2)) fixed.push([{ t: `  ${p}`, role: 'ask', bold: true }]); }
  // QUOXON RUN-REQUEST: a danger is a banner ABOVE the command, so it is read before the command is.
  if (req.runnable && req.danger) for (const l of wrapWords(`⛔ DANGER: ${req.danger}. Read the whole command; y alone will not run it.`, w)) fixed.push([{ t: l, role: 'warn', bold: true }]);
  fixed.push(...codeRows([req.cmd], w));
  fixed.push(...scriptRows(req.script, w));
  let last;
  if (!req.runnable) last = { t: `✖ Not offered: ${req.refuse}. Copy it yourself only if you trust it.`, role: 'warn' };
  else if (req.danger) last = { t: askText('Type run to run it, n to skip?', { keys: req.editable ? 'run/N/e/c' : 'run/N/c', reason: req.danger }), role: 'ask', bold: true };
  else last = { t: req.editable ? askText('Run it?', { keys: 'y/N/e/c' }) : askText('Run it?'), role: 'ask', bold: true };
  for (const l of wrapWords(last.t, w)) fixed.push([{ ...last, t: l }]);
  return fixed;
}

/**
 * QUOXON RUN-REQUEST queue (live 2026-11-11 21:24: ENQRYPT's request replaced SDK-TEAM's open card). Only the SAME
 * verified sender re-sending the SAME command replaces its own earlier request; anything else queues behind it.
 */
export function sameRunResend(a, b) { return Boolean(a?.sender && b?.sender && a.sender === b.sender && a.cmd === b.cmd); }

/** The card's "N more waiting" line, naming who waits (each name once), or null when nothing waits. */
export function runWaitingNote(waiting) {
  const n = Array.isArray(waiting) ? waiting.length : 0;
  if (!n) return null;
  const names = [...new Set(waiting.map(String))];
  return `${n} more run request${n === 1 ? '' : 's'} waiting: ${names.join(', ')} (each comes up after you answer this one)`;
}

/** QUOXIDENTITY AS-10(e), VULCAN: a window that cannot decide an owner-routed request says exactly what to do instead. */
export function ownerOnlyLine(id) { return `Only the org owner decides this. Run: quox run-request decide ${id || '<id>'} y`; }

/** The card row naming the owner route: who decides, and why (no person holds the slot it was sent to). */
export function ownerRouteRow(run) {
  const where = run.slot ? `slot ${run.slot}` : 'its slot';
  return run.ownerOk ? `owner decides: no person holds ${where}, so an org owner (you) decides this` : `owner decides: no person holds ${where}, so an org owner decides this, not this window`;
}

/**
 * The card's answer line (render.js draws it). A recorded request (the only kind that runs): y in the background, r here
 * interactive; a sender's --interactive puts r first as the recommendation. An unrecorded one keeps the original line.
 */
export function runCardFooter(run) {
  if (run.ownerRouted) { // QUOXIDENTITY AS-10(e): an owner decides it (the slot it was sent to has no person holding it)
    if (!run.ownerOk) return `▶ ${ownerOnlyLine(run.id)}`;
    return run.danger
      ? `▶ ${run.danger}. Owner decides: type run to run it here, in this terminal, after your PIN, n to decline? run · n no`
      : '▶ Owner decides: run it here, in this terminal, after your PIN? y yes · n decline';
  }
  const e = run.editable ? ' e edit ·' : '';
  if (run.editable && run.needsTerminal) { // RUN-TTY: it gets your terminal, so: typed run here only, and who may prompt said plainly
    return `▶ ${run.danger ? `${run.danger}. ` : ''}${run.who} says this needs your terminal: the command itself may prompt you (not Quox), and Quox never asks for your PIN inside a command. Type run here to run it here, in this terminal, n to skip? run here · n no ·${e} c chat`;
  }
  if (run.danger) {
    return run.editable
      ? `▶ ${run.danger}. Type run to run it in the background, run here to run it here, interactive, n to skip? run · run here · n no ·${e} c chat`
      : `▶ ${run.danger}. Type run to run it, n to skip? run · n no · c chat`;
  }
  if (!run.editable) return '▶ Run it? y yes · n no · c chat';
  if (run.interactive) return `▶ ${run.who} says it needs your terminal (a password or a prompt). Run it? r here, interactive (recommended) · y in background · n no ·${e} c chat`;
  return `▶ Run it? y in background · r here, interactive · n no ·${e} c chat`;
}

/**
 * CLI-QUOXON-13: the keys a run request card takes, for the headers that name them (the ANSWERING marker, the
 * /waiting open line, the footer tally). A needs-terminal request takes only run here or n, so its header never
 * says y/r/n (the owner pressed y on a y/r/n header, was re-prompted, and declined). -> 'run here / n' | 'run/n' | 'y/r/n'.
 */
export function runCardKeys(rq) {
  if (rq?.editable && rq?.needsTerminal) return 'run here / n';
  return rq?.danger ? 'run/n' : 'y/r/n';
}

/**
 * Run the command in the user's own shell with the terminal handed over (stdio inherited), then take it back.
 * The live frame is cleared first and padded after, so the TUI redraws below the command's output instead of
 * over it. -> { code, signal, ms } | { error, ms }.
 */
export function handOverRun({ cmd, file = null, args = null, env = process.env, cwd = process.cwd(), stdout = null, setRawMode = null, spawn = spawnSync, shell, now = Date.now, resume = '', capture = null }) {
  if (isWebPty(env)) return { error: SHELL_REFUSED, ms: 0 }; // QUOXON web PTY: never hand a browser terminal a local program
  const tty = Boolean(stdout?.isTTY);
  const rows = tty ? Math.max(0, Number(stdout.frameRows) || 0) : 0;
  const put = (s) => { try { stdout.write(Buffer.from(s)); } catch { /* closed */ } };
  if (tty) put(`\r${rows ? `\x1b[${rows}A` : ''}\x1b[J${TERMINAL_RESTORE}`);
  try { setRawMode?.(false); } catch { /* not a tty */ }
  const t0 = now();
  let r;
  try { // file + args (BANG-TTY: !quox runs this binary's argv) or a shell command line
    if (capture && !file) { // QUOXON RUN-REQUEST: script(1) keeps the terminal a real tty (OTP prompts work) and copies what it printed
      const sh = shell || env.SHELL || '/bin/sh';
      r = spawn('script', ['-qefc', SCRIPT_LINE, capture.logPath], { stdio: 'inherit', cwd, env: { ...env, SHELL: '/bin/sh', QUOX_RUN_SHELL: sh, QUOX_RUN_CMD: cmd } });
    } else r = file ? spawn(file, args || [], { stdio: 'inherit', cwd, env }) : spawn(shell || env.SHELL || '/bin/sh', ['-lc', cmd], { stdio: 'inherit', cwd, env });
  } catch (e) { r = { error: e }; }
  let out = null;
  if (capture && !file) {
    try { out = cleanRunOutput((capture.read || ((p) => readFileSync(p, 'utf8')))(capture.logPath)); } catch { out = null; }
    try { (capture.remove || ((p) => rmSync(p, { force: true })))(capture.logPath); } catch { /* best effort */ }
  }
  const ms = now() - t0;
  try { setRawMode?.(true); } catch { /* not a tty */ }
  if (tty) put(`\n${'\n'.repeat(rows)}${PASTE_ON}${resume}`); // resume: mouse tracking back on when /mouse on (QUOXON-MOUSE)
  const o = out ? { output: out.text, truncated: out.truncated } : {};
  if (r?.error) return { error: `${r.error.code || 'failed'}: ${r.error.message}`, ms, ...o };
  return { code: r?.status ?? null, signal: r?.signal || null, ms, ...o };
}

// The line script(1) runs (via /bin/sh -c): the command and the user's shell come in through the env, so nothing is
// re-quoted; both are unset before the user's own login shell runs the command, exactly as the bang runner would.
const SCRIPT_LINE = 'c="$QUOX_RUN_CMD"; s="$QUOX_RUN_SHELL"; unset QUOX_RUN_CMD QUOX_RUN_SHELL; SHELL="$s"; export SHELL; exec "$s" -lc "$c"';
export const RUN_OUTPUT_MAX = 4000;

// FND_01M858W4RG5RYNCSP1TMDEA1CF (VULCAN, 2026-11-23): script(1) copies what the terminal ECHOES, including keys typed
// before a no-echo prompt switches echo off, and that copy went out as the run result to every bridge. A request the
// sender marked as prompting (--interactive or --needs-terminal: a passphrase, an OTP) is never captured: it runs with
// the terminal handed over and reports the exit code and duration only; its output stays in that terminal.
export const neverCapture = (ra) => Boolean(ra && (ra.interactive || ra.needsTerminal));
/** Capture is on where script(1) is util-linux (Linux). Elsewhere: exit code only, the original spawn. */
export function runCaptureFor({ platform = process.platform, hasScript = defaultHasScript, tmp, id = 'run' } = {}) {
  if (platform !== 'linux' || !tmp || !hasScript()) return null;
  return { logPath: join(tmp, `quox-run-${String(id).replace(/[^\w-]/g, '').slice(0, 40) || 'run'}-${process.pid}.log`) };
}
/** The window's capture for one recorded run: a private temp dir (0700), removed with the log after the run. */
export function defaultRunCapture(ra, { platform = process.platform } = {}) {
  let tmp;
  try { tmp = mkdtempSync(join(tmpdir(), 'quox-run-')); } catch { return null; }
  const c = runCaptureFor({ platform, tmp, id: ra?.id || 'run' });
  const remove = () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } };
  if (!c) { remove(); return null; }
  return { ...c, remove };
}
let scriptOk;
function defaultHasScript() {
  if (scriptOk === undefined) { try { scriptOk = spawnSync('script', ['--version'], { stdio: 'ignore', timeout: 2000 }).status === 0; } catch { scriptOk = false; } }
  return scriptOk;
}

/** A script(1) log -> what the command printed: no header/footer, no escapes, last redraw of each line, tail, redacted. */
export function cleanRunOutput(log) {
  let lines = String(log ?? '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b[@-_]/g, '').split('\n');
  if (/^Script started on /.test(lines[0] || '')) lines.shift();
  lines = lines.map((l) => { const t = l.replace(/\r+$/, ''); const i = t.lastIndexOf('\r'); return i >= 0 ? t.slice(i + 1) : t; });
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (/^Script done on /.test(lines[lines.length - 1] || '')) lines.pop();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let text = redactSecrets(lines.join('\n')).replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{10,}/g, 'Bearer [REDACTED:bearer]');
  let truncated = false;
  if (text.length > RUN_OUTPUT_MAX) { const mark = '[... earlier output cut ...]\n'; text = mark + text.slice(text.length - (RUN_OUTPUT_MAX - mark.length)); truncated = true; }
  return { text, truncated };
}

/** The footer after a hand-over run. */
export function runFooter(r) {
  const secs = `${(r.ms / 1000).toFixed(1)}s`;
  if (r.error) return `Could not start it: ${r.error}`;
  if (r.signal) return `killed by ${r.signal} · ${secs}`;
  return `exit ${r.code} · ${secs}`;
}
