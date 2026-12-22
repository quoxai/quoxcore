/**
 * quoxai/quox#1819: `quox sessions stalls [--quiet-min N] [--json]`. Which of this host's governed tmux sessions
 * (quox-NAME) are stuck, and why. Proof case: six Claude sessions sat about 10 h on the usage-limit menu, unnoticed.
 *
 * Read only. The only tmux calls are `list-panes` and `capture-pane -p -e`, as argv arrays, with exact `=quox-NAME:`
 * targets; a name tmux could misread (anything but letters, digits, - and _) never reaches tmux. Never send-keys,
 * never attach, never kill.
 *
 * Reasons, most urgent first:
 *   limit       the screen shows Claude Code's usage-limit notice or menu (the reset time when it is shown)
 *   permission  the screen shows a permission dialog, or `claude agents --json` says the session is waiting
 *   unsent      AS-13 (owner 2026-11-18): `claude agents --json` says idle (at its prompt), the input box holds typed
 *               words (never Claude Code's grey suggestion) and tmux saw no screen change for more than N minutes: the
 *               words were typed and never sent. Report only: nothing here ever sends a key or Enter.
 *   quiet       `claude agents --json` says busy, yet tmux saw no screen change for more than N minutes: possibly hung
 *   idle        the same, but the last turn line says `done <time>` and the prompt is empty: the turn finished and it
 *               waits for a person (a background shell keeps native status busy)
 * classifyStall is pure (screen text + timestamps in, reason out), so every pattern is unit-tested on fixtures.
 */
import os from 'node:os';
import { spawnSync as realSpawnSync } from 'node:child_process';
import { PREFIX } from './governedSession.js';
import { RESUMABLE_NAME } from './savedConversations.js';
import { readNative, nativeFor } from './sessionResolve.js';
import { formatAge } from './claudeLs.js';

export const QUIET_DEFAULT = 30;
export const QUIET_MAX = 1440;
/** One row per pane: tmux's own last-activity time for the window, never a guess. */
export const STALL_PANE_FORMAT = '#{session_name}\t#{pane_pid}\t#{window_activity}';
/** Only the bottom of the visible screen is read: a menu or dialog waiting on someone sits at the bottom. */
export const BOTTOM_ROWS = 25;

const RANK = { limit: 0, permission: 1, unsent: 2, quiet: 3, idle: 4 };
export const REASONS = ['limit', 'permission', 'unsent', 'quiet', 'idle'];

// ANSI CSI and OSC sequences, then any other lone escape.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
export const stripAnsi = (s) => String(s ?? '').replace(ANSI_RE, '');

/*
 * Limit wordings. Sources: the matrix engine's own fixtures of the Claude CLI notice (scripts/matrix/
 * engine-provider-stop.test.mjs: "You've hit your weekly limit · resets Oct 19, 4am (UTC)", "You've hit your usage
 * limit · resets 7pm"), Claude Code's rate-limit options menu ("Stop and wait for limit to reset"), and its older
 * notice ("Claude usage limit reached. Your limit will reset at 7pm"). A screen merely TALKING about limits matches
 * none of these.
 */
export const LIMIT_PATTERNS = [
  /You['’]ve hit your (?:[\w-]+ ){0,3}limit\b/i,
  /\bStop and wait for (?:the )?limit to reset\b/i,
  /\bClaude (?:AI )?usage limit reached\b/i,
];
const RESET_RE = /\b(?:resets|will reset at|reset at)\s+(?:at\s+)?([^\n·•|]+)/i;
const OLD_EPOCH_RE = /usage limit reached\|(\d{10})\b/i;

/*
 * Permission dialogs: Claude Code's numbered menu ("❯ 1. Yes") under a question ("Do you want to proceed?",
 * "Do you want to make this edit to x?", "Allow ... ?"). Both must be on screen: a prose question alone is not a
 * dialog, and neither is a "1. Yes" in a numbered list without the question.
 */
export const PERMISSION_YES = /^[\s│|]*(?:❯|>)?\s*1\.\s+Yes\b/;
export const PERMISSION_QUESTION = /^[\s│|]*((?:Do you want to (?:proceed|make this edit|create|allow|run|fetch|use|write|delete|overwrite)\b[^?\n]{0,120}\?)|(?:Allow [^?\n]{1,120}\?))/;

/*
 * A finished turn: Claude Code's turn line ("✻ Crunched for 37s · done 5:44 PM · 1 shell still running"), then an
 * empty input prompt, and no live spinner ("esc to interrupt") after it.
 */
export const TURN_DONE = /\bdone \d{1,2}:\d{2}(?:\s?[AaPp][Mm])?\b/;
const EMPTY_PROMPT = /^[\s│|]*[❯>][\s│|]*$/;
const LIVE_SPINNER = /\besc to interrupt\b/i;
/*
 * Claude Code greys a suggested next prompt into an empty input box (dim, SGR 2). With the colour kept (capture -e),
 * a dim run straight after the prompt glyph is that suggestion, not a typed draft, so it is dropped: live finding
 * 2026-11-15, three idle sessions showed as quiet. Typed text is never dim, so a person mid-reply still reads as quiet.
 */
const PROMPT_SUGGESTION = /^((?:[\s\u00a0│|]|\x1b\[[0-9;]*m)*[❯>](?:[\s\u00a0]|\x1b\[[0-9;]*m)*)\x1b\[2m[^\x1b\n]*\x1b\[0?m/gm;

/*
 * AS-13: the input box. Claude Code draws it between two horizontal rules (`────`, the top one may carry the session
 * name), the prompt glyph then a space or a no-break space; the older UI boxes it (`│ > text │`). A `> text` line in
 * the conversation above (an echoed past message) has neither, so it is not read as the input box. The grey suggestion
 * is already dropped (PROMPT_SUGGESTION) before rows are read.
 */
const PROMPT_TEXT = /^[\s\u00a0]*(│)?[\s\u00a0]*[❯>][\s\u00a0]+([^\s\u00a0│|].*?)[\s\u00a0│|]*$/;
const RULE_ROW = /[─━]{3,}|^[\s]*╭/;
/** Spinners while working: the older `esc to interrupt`, and today's narrow `✽ Unfurling… (1m 28s · thinking)`. */
const SPINNER_NOW = /^[\s]*[✻✽✶✳✢·*●]\s+\S+…\s*\(\d/;

/** The typed words in the input box at the bottom of the screen, or null (empty prompt, or no input box found). */
export function typedPrompt(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!/[❯>]/.test(rows[i])) continue;
    const m = PROMPT_TEXT.exec(rows[i]);
    const boxed = !!(m && m[1]);
    const ruled = i > 0 && RULE_ROW.test(rows[i - 1]);
    if (!boxed && !ruled) {
      if (EMPTY_PROMPT.test(rows[i])) return null;
      continue;
    }
    if (!m) return null; // the input box, empty
    if (/^\d+\.\s/.test(m[2])) return null; // a numbered menu choice, not typed words
    return m[2].trim() || null;
  }
  return null;
}

function finishedTurn(rows) {
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i--) if (TURN_DONE.test(rows[i])) { at = i; break; }
  if (at < 0) return null;
  const after = rows.slice(at + 1);
  if (after.some((r) => LIVE_SPINNER.test(r)) || !after.some((r) => EMPTY_PROMPT.test(r))) return null;
  const line = rows[at].replace(/[│|]/g, ' ');
  return line.slice(line.search(TURN_DONE)).replace(/\s+/g, ' ').trim();
}

const clip = (s, n = 72) => { const t = String(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

function bottomRows(screen) {
  const rows = stripAnsi(String(screen ?? '').replace(PROMPT_SUGGESTION, '$1')).replace(/\r/g, '').split('\n').filter((r) => r.trim() !== '');
  return rows.slice(-BOTTOM_ROWS);
}

function resetText(text) {
  const m = RESET_RE.exec(text);
  if (m) {
    const t = clip(m[1].replace(/[\s.,;]+$/, ''), 48).replace(/^[\s.]+/, '');
    if (t) return `resets ${t}`;
  }
  const e = OLD_EPOCH_RE.exec(text);
  if (e) return `resets ${new Date(Number(e[1]) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return null;
}

/**
 * Pure. -> null (not stalled) | { reason: 'limit'|'permission'|'quiet', detail, idle_s }.
 * screen: the captured pane text (ANSI tolerated); status: native busy|idle|waiting|null;
 * activityS / nowS: epoch seconds (activityS from tmux, null when unknown); quietMin: the quiet threshold.
 */
export function classifyStall({ screen = '', status = null, activityS = null, nowS, quietMin = QUIET_DEFAULT } = {}) {
  const known = Number.isFinite(activityS) && activityS > 0 && Number.isFinite(nowS);
  const idle = known ? Math.max(0, Math.round(nowS - activityS)) : null;
  const rows = bottomRows(screen);
  const text = rows.join('\n');
  if (LIMIT_PATTERNS.some((re) => re.test(text))) {
    return { reason: 'limit', detail: resetText(text) || 'usage limit menu (no reset time shown)', idle_s: idle };
  }
  if (rows.some((r) => PERMISSION_YES.test(r))) {
    const q = rows.map((r) => PERMISSION_QUESTION.exec(r)).find(Boolean);
    if (q) return { reason: 'permission', detail: clip(q[1]), idle_s: idle };
  }
  if (status === 'waiting') return { reason: 'permission', detail: 'waiting on an answer (claude agents)', idle_s: idle };
  const q = Number(quietMin);
  // AS-13: at its prompt with words typed and never sent, quiet past the threshold (under it, someone may be typing).
  if (status === 'idle' && idle != null && Number.isFinite(q) && idle > q * 60 && !rows.some((r) => LIVE_SPINNER.test(r) || SPINNER_NOW.test(r))) {
    const typed = typedPrompt(rows);
    // VULCAN: alerts bridge to Discord and Telegram, so the typed text never leaves the box: the fact and the size only.
    if (typed) return { reason: 'unsent', detail: `${typed.length} characters typed but not sent`, idle_s: idle };
  }
  if (status === 'busy' && idle != null && Number.isFinite(q) && idle > q * 60) {
    const done = finishedTurn(rows);
    if (done) return { reason: 'idle', detail: clip(done), idle_s: idle };
    return { reason: 'quiet', detail: `busy, no screen change for ${formatAge(idle)} (over ${formatAge(q * 60)})`, idle_s: idle };
  }
  return null;
}

/** `tmux list-panes -a -F STALL_PANE_FORMAT` -> [{ tmux, name, pid, activity, safe }], quox-* only, first pane wins. */
export function parseStallPanes(out) {
  const seen = new Map();
  for (const l of String(out || '').split('\n')) {
    const c = l.split('\t');
    if (c.length < 3 || !c[0].startsWith(PREFIX) || c[0].length <= PREFIX.length || seen.has(c[0])) continue;
    const name = c[0].slice(PREFIX.length);
    const pid = Number.parseInt(c[1], 10);
    const act = Number(c[2]);
    seen.set(c[0], { tmux: c[0], name, pid: Number.isInteger(pid) ? pid : null, activity: Number.isFinite(act) && act > 0 ? act : null, safe: RESUMABLE_NAME.test(name) });
  }
  return [...seen.values()];
}

function defaults(over = {}) {
  const injected = !!over.spawnSync;
  return {
    spawnSync: realSpawnSync,
    hostname: () => os.hostname(),
    now: () => new Date(),
    write: (s) => process.stdout.write(s),
    // Tests inject spawnSync; then `claude agents --json` is never run unless native is injected too.
    native: injected ? () => [] : () => readNative(),
    ...over,
  };
}

/** Parse --quiet-min: whole minutes 1..1440, default 30. -> number | null (refused). */
export function quietMinOf(v) {
  if (v === undefined || v === null || v === '') return QUIET_DEFAULT;
  const s = String(v).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= QUIET_MAX ? n : null;
}

/**
 * Gather and classify. -> { error } | { host, quiet_min, checked, skipped, unreadable, stalled[, missing] }.
 * only (slice 2, `sessions watch NAME...`): just these session names, case-insensitive; a name not running here is
 * listed in `missing` and never reaches tmux.
 */
export function gatherStalls({ quietMin = QUIET_DEFAULT, only = null } = {}, over) {
  const d = defaults(over);
  const host = d.hostname();
  const lp = d.spawnSync('tmux', ['list-panes', '-a', '-F', STALL_PANE_FORMAT], { encoding: 'utf8' });
  if (!lp || lp.error) return { error: 'tmux is not available here, so no session could be checked.' };
  // A non-zero exit here is tmux's "no server running": no sessions, not a failure.
  const all = lp.status === 0 ? parseStallPanes(lp.stdout) : [];
  const want = Array.isArray(only) && only.length ? new Set(only.map((n) => String(n).toLowerCase())) : null;
  const panes = want ? all.filter((p) => want.has(p.name.toLowerCase())) : all;
  const missing = want ? [...want].filter((n) => !all.some((p) => p.name.toLowerCase() === n)) : null;
  const safe = panes.filter((p) => p.safe);
  let native = [];
  if (safe.length) { try { native = d.native() || []; } catch { native = []; } }
  const nowS = d.now().getTime() / 1000;
  const stalled = [];
  const unreadable = [];
  let checked = 0;
  for (const p of safe) {
    // Visible screen only (no -S): old scrollback is history, not what the session is waiting on now.
    const cap = d.spawnSync('tmux', ['capture-pane', '-p', '-e', '-t', `=${PREFIX}${p.name}:`], { encoding: 'utf8' });
    if (!cap || cap.error || cap.status !== 0) { unreadable.push(p.name); continue; }
    checked += 1;
    const status = nativeFor(native, { pid: p.pid, name: p.name });
    const r = classifyStall({ screen: cap.stdout, status, activityS: p.activity, nowS, quietMin });
    if (r) stalled.push({ name: p.name, reason: r.reason, detail: r.detail, idle_s: r.idle_s, next: `quox sessions attach ${p.name}` });
  }
  stalled.sort((a, b) => RANK[a.reason] - RANK[b.reason] || (b.idle_s ?? -1) - (a.idle_s ?? -1) || a.name.localeCompare(b.name));
  return { host, quiet_min: quietMin, checked, skipped: panes.length - safe.length, unreadable, stalled, ...(missing ? { missing } : {}) };
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

/**
 * The SESSION REASON FOR DETAIL NEXT table. FOR is the row's `age` when a caller worked out a better one (Quoxon ages a
 * permission row from when the prompt appeared, CLI-QUOXON-13), else tmux's last screen change. The CLI rows carry no
 * `age`, so its table is unchanged.
 */
export function stallTableLines(rows) {
  const cols = [['SESSION', 'REASON', 'FOR', 'DETAIL', 'NEXT'], ...rows.map((s) => [s.name, s.reason, s.age ?? (s.idle_s == null ? '?' : formatAge(s.idle_s)), s.detail, s.next])];
  const w = [0, 1, 2, 3].map((i) => Math.max(...cols.map((c) => c[i].length)));
  return cols.map((c) => `  ${c.slice(0, 4).map((x, i) => x.padEnd(w[i])).join('  ')}  ${c[4]}`);
}

/** The human lines for a gathered result (no trailing newline). */
export function stallReportLines(res) {
  const head = res.stalled.length ? `${res.stalled.length} stalled of ${res.checked}` : 'none stalled';
  const out = [`Ⓠ QUOX │ sessions stalls │ ${head} · ${res.host}`];
  if (res.stalled.length) {
    out.push(...stallTableLines(res.stalled));
  } else if (!res.checked && !res.unreadable.length) {
    out.push('No quox sessions are running on this host.');
  } else {
    out.push('No session is on the usage limit, waiting on a permission answer, or quiet while busy.');
  }
  if (res.stalled.length) out.push(REASONS.map((k) => [k, res.stalled.filter((x) => x.reason === k).length]).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · '));
  const notes = [];
  if (res.skipped) notes.push(`${res.skipped} skipped: names tmux could misread`);
  if (res.unreadable.length) notes.push(`could not read the screen of ${res.unreadable.join(', ')}`);
  out.push(`${plural(res.checked, 'session')} checked, ${res.stalled.length} stalled${notes.length ? ` (${notes.join('; ')})` : ''}`);
  return out;
}

/** `quox sessions stalls [--quiet-min N] [--json]`. Read only. Returns the exit code. */
export function runStalls({ quietMin, json = false } = {}, over) {
  const d = defaults(over);
  const q = quietMinOf(quietMin);
  if (q == null) {
    d.write(`--quiet-min takes whole minutes, 1 to ${QUIET_MAX} (got ${JSON.stringify(String(quietMin))}). Nothing was checked.\n`);
    return 2;
  }
  const res = gatherStalls({ quietMin: q }, d);
  if (res.error) { d.write(`${res.error}\n`); return 1; }
  if (json) { d.write(JSON.stringify(res, null, 2) + '\n'); return 0; }
  d.write(stallReportLines(res).join('\n') + '\n');
  return 0;
}
