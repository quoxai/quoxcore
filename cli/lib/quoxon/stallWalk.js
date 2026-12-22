/**
 * CLI-QUOXON-13 (owner 2026-12-05: "this could be better", "elegance please"): `/sessions stalls` in Quoxon walks the
 * stalled sessions ONE at a time, worst first, each with the attach ask, instead of a table where every row ends in a
 * command to type. Pure helpers: the rows come from core/sessionStalls.js gatherStalls (the CLI table and --json are
 * unchanged). Nothing here acts: going in is the existing /sessions attach ask, answered by a person.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { formatAge } from '../core/claudeLs.js';
import { stallReportLines, stallTableLines } from '../core/sessionStalls.js';

/** Walk order: permission first, then the usage limit and unsent words, then quiet, then idle. */
const ORDER = { permission: 0, limit: 1, unsent: 2, quiet: 3, idle: 4 };
/** Quiet and idle sessions are lower priority: they come after a "walk those too?" question. */
export const LATER = new Set(['quiet', 'idle']);
const WORDS = { permission: 'on a permission prompt', limit: 'on the usage limit', unsent: 'holding words typed but not sent', quiet: 'quiet', idle: 'idle' };
const rank = (r) => (r in ORDER ? ORDER[r] : 9);

/** Worst first: by reason, then the longest wait, then the name. A new array. */
export function orderStalls(stalled = []) {
  return [...stalled].sort((a, b) => rank(a.reason) - rank(b.reason) || (b.idle_s ?? -1) - (a.idle_s ?? -1) || String(a.name).localeCompare(String(b.name)));
}

/** The reasons present, worst first, as words joined with "or": "idle or quiet" reads as "quiet or idle". */
function reasonWords(list) {
  return [...new Set(orderStalls(list).map((s) => s.reason))].map((r) => WORDS[r] || r);
}

/** "5 stalled: 2 on a permission prompt, 1 quiet, 2 idle". */
export function stallSummary(stalled = []) {
  const counts = new Map();
  for (const s of orderStalls(stalled)) counts.set(s.reason, (counts.get(s.reason) || 0) + 1);
  return `${stalled.length} stalled: ${[...counts].map(([r, n]) => `${n} ${WORDS[r] || r}`).join(', ')}`;
}

/**
 * One compact block per stall: "QINTEL · permission · 35m · waiting on an answer (claude agents)". A row aged by
 * promptAges uses that age; a lower bound says so after the detail.
 */
export function stallBlock(s) {
  const screen = s.idle_s == null ? '?' : formatAge(s.idle_s);
  if (s.age_floor) {
    const note = s.idle_s == null ? "the prompt's start was not seen" : `${screen} or more: the prompt's start was not seen`;
    return [s.name, s.reason, screen, `${s.detail ?? ''} (${note})`.trim()].filter((x) => x != null && x !== '').join(' · ');
  }
  return [s.name, s.reason, s.age ?? screen, s.detail].filter((x) => x != null && x !== '').join(' · ');
}

/*
 * CLI-QUOXON-13 (owner 2026-12-06: "doesn't seem like it's fresh or even stuck on prompts.. just idles"). The sessions
 * that need a person: a permission prompt, the usage limit, words typed and never sent. Idle (turn done) and quiet (no
 * screen change) wait on nobody, so Quoxon folds them into one line.
 */
export const NEEDS_YOU = new Set(['permission', 'limit', 'unsent']);

/**
 * The stuck-session alert hook (~/.claude/hooks/stuck-session-alert.sh) writes ~/.quox/stuck-alerts/<session id>.json
 * ({ alerted_at, mtime, name }) when Claude Code raises a permission prompt. Read only; unreadable is null.
 */
export function readStuckAlert(sid, { dir = join(homedir(), '.quox', 'stuck-alerts') } = {}) {
  if (!sid) return null;
  try { return JSON.parse(readFileSync(join(dir, `${String(sid).replace(/[^A-Za-z0-9_-]/g, '_')}.json`), 'utf8')); } catch { return null; }
}

/**
 * Age each permission row from when its prompt appeared, not from tmux's last screen change (any redraw resets that:
 * live 2026-12-06, three prompts that began hours apart all read 33m). The start is the stuck alert's alerted_at for
 * the session (by `claude agents --json` name -> sessionId), when it is after the session started, not in the future,
 * and no newer than the last screen change (the prompt has been on screen at least that long). Otherwise the screen
 * time is printed as a lower bound ("36m+"), never as a precise wrong number. -> a new array; other rows as they were.
 */
export function promptAges(rows = [], { native = [], nowS, stuckAlert = readStuckAlert } = {}) {
  const list = Array.isArray(native) ? native : [];
  return rows.map((s) => {
    if (s.reason !== 'permission') return s;
    const floor = Number.isFinite(s.idle_s) ? s.idle_s : null;
    const hits = list.filter((n) => n && n.sessionId && String(n.name || '').toLowerCase() === String(s.name).toLowerCase());
    if (hits.length === 1 && Number.isFinite(nowS)) {
      let alert = null;
      try { alert = stuckAlert(hits[0].sessionId); } catch { alert = null; }
      const at = Number(alert?.alerted_at);
      const started = Number.isFinite(hits[0].startedAt) ? hits[0].startedAt / 1000 : null;
      if (Number.isFinite(at) && at > 0 && at <= nowS && (started == null || at >= started) && (floor == null || nowS - at >= floor)) {
        const age = Math.round(nowS - at);
        return { ...s, age_s: age, age: formatAge(age), age_floor: false };
      }
    }
    return { ...s, age_s: floor, age: floor == null ? '?' : `${formatAge(floor)}+`, age_floor: true };
  });
}

/** "8 more are idle or quiet (nothing waiting on you): /sessions stalls all to list them", or null for none. */
export function foldLine(n) {
  if (!n) return null;
  return `${n} more ${n === 1 ? 'is' : 'are'} idle or quiet (nothing waiting on you): /sessions stalls all to list ${n === 1 ? 'it' : 'them'}`;
}

const slashy = (l) => String(l).replace(/\bquox sessions /g, '/sessions ');

/** Quoxon's `/sessions stalls`: the needs-you rows (in the CLI's table), one fold line, then the CLI's checked line. */
export function stallNeedsYouLines(res) {
  const needs = res.stalled.filter((s) => NEEDS_YOU.has(s.reason));
  const later = res.stalled.length - needs.length;
  const n = needs.length;
  const out = [`Ⓠ QUOX │ sessions stalls │ ${n ? `${n} need${n === 1 ? 's' : ''} you` : 'nothing needs you'} of ${res.checked} · ${res.host}`];
  if (n) out.push(...stallTableLines(needs));
  else out.push('Nothing is waiting on you: no permission prompt, usage limit or unsent words.');
  const fold = foldLine(later);
  if (fold) out.push(fold);
  out.push(stallReportLines(res).at(-1));
  return out.map(slashy);
}

/**
 * Split for the walk. first: walked straight away; rest: offered afterwards with restQuestion.
 * from 'stalls': everything but quiet and idle first. from 'walkthrough': only the permission prompts first.
 * When nothing would come first, the rest are walked straight away.
 */
export function splitStalls(stalled = [], { from = 'stalls' } = {}) {
  const all = orderStalls(stalled);
  const isFirst = from === 'walkthrough' ? (s) => s.reason === 'permission' : (s) => !LATER.has(s.reason);
  const first = all.filter(isFirst);
  const rest = all.filter((s) => !isFirst(s));
  return first.length ? { first, rest } : { first: rest, rest: [] };
}

/** "3 more are quiet or idle: walk those too?" */
export function restQuestion(rest = []) {
  return `${rest.length} more ${rest.length === 1 ? 'is' : 'are'} ${reasonWords(rest).join(' or ')}: walk ${rest.length === 1 ? 'that one' : 'those'} too?`;
}

/** /walkthrough's closing offer: "2 sessions are waiting on a permission prompt. Walk them too?" */
export function permissionOffer(n) {
  return `${n === 1 ? '1 session is' : `${n} sessions are`} waiting on a permission prompt. Walk ${n === 1 ? 'it' : 'them'} too?`;
}
