/**
 * QUOXON J2: `quox sessions` overview of GET /api/v1/sessions, grouped by
 * agent, newest activity first. overviewLines() is plain text + a tone per
 * line, shared by the CLI renderer (ANSI colour) and the quox conversation
 * client's `/sessions all` (which colours by tone itself).
 */
import { hostname as osHostname } from 'node:os';
import { line } from './quoxglyph.js';
import { formatAge } from './claudeLs.js';
import { loadNames } from '../quoxon/session.js';
import { slotOf } from './sessionResolve.js';
import { pickableName, numberLines } from './sessionsPick.js';
import { lastActiveText, compareIdle } from './sessionLastActive.js';
import { BUSY_WITHIN_MIN, utcStamp } from './sessionsProgress.js';
import { sessionType, isClientHolder, typeContext, typeFooterText, SESSION_TYPES, DEFAULT_VIEW_TYPES, parseTypes, filterIndexByTypes, withRowTypes, loadTypeContext } from './sessionsTypes.js';

export const GLYPH = { working: '◐', waiting: '⏸', resting: '○', failing: '✖' };
// AS-5 (owner): an idle row is something the user reads, so it is plain, never grey.
const TONE = { working: 'ok', waiting: 'warn', failing: 'warn', resting: 'plain' };
/**
 * AS-5 (owner): the word for a state. "off" is reserved for not running (`VULCAN is off. Resume its conversation?`),
 * so a running-but-quiet row says idle, never resting. The JSON keeps the `resting` key (additive, never renamed).
 */
export const STATE_WORD = { working: 'working', waiting: 'waiting', resting: 'idle', failing: 'failing' };
/** The status word shown on a row: what `claude agents --json` said (busy, idle, waiting), else the index state's word. */
export const stateWord = (r) => (r && r.native) || STATE_WORD[r && r.state] || (r && r.state) || '?';
/** The counts line, in the same words in the CLI and in Quoxon. */
export const countsText = (c = {}) => `${c.working || 0} working · ${c.waiting || 0} waiting · ${c.resting || 0} idle · ${c.failing || 0} failing`;
/**
 * AS-29 (owner finding, 21:15Z: "28 live" over 24 rows): the header is the whole org's counts, so when fewer rows are
 * listed the view says how many are left out, why, and how to see them, in one line; shown + N = the header total.
 * types: rows left out by the session-type filter; chats: quiet chats past the recent cap; the rest (counted by the
 * index but not listed) is "not listed". -> the line, or null when every counted session is listed.
 */
export function notShownText(total, shown, { types = 0, chats = 0 } = {}, cmd = 'quox sessions all') {
  const n = (Number(total) || 0) - shown;
  if (n <= 0) return null;
  const t = Math.min(n, Math.max(0, types));
  const c = Math.min(n - t, Math.max(0, chats));
  const why = [[t, 'other types'], [c, 'older chats'], [n - t - c, 'not listed']].filter(([k]) => k > 0);
  const reason = why.length === 1 ? why[0][1] : why.map(([k, w]) => `${k} ${w}`).join(', ');
  return `${n} more not shown (${reason}) · ${cmd}`;
}
const ANSI = { ok: '\x1b[32m', warn: '\x1b[33m', fail: '\x1b[31m', dim: '\x1b[2m', accent: '\x1b[36m', reset: '\x1b[0m' };
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

const clip = (v, n) => {
  const a = [...String(v ?? '')];
  return a.length > n ? a.slice(0, n - 1).join('') + '…' : String(v ?? '');
};
const pad = (v, n) => clip(v, n).padEnd(n);

/**
 * QUOXIDENTITY AS-34: a session's own status (index row `status: { task, blocker, set_at, set_by, expired }`, null when
 * none) as the lines shown under its row: `doing: <task>`, `blocked: <blocker>`, or, once expired,
 * `no update since <HH:MMZ>`. The text is the session's own (untrusted): control and bidi characters become spaces,
 * so it prints as data, and each line is bounded to STATUS_MAX characters. -> [string]
 */
export const STATUS_MAX = 120;
const asData = (v) => String(v ?? '').replace(/[\x00-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
export function ownStatusTexts(r, now = Date.now()) {
  const s = r && r.status;
  if (!s || typeof s !== 'object') return [];
  if (s.expired) return [`no update since ${utcStamp(Date.parse(s.set_at || ''), now)}`];
  return [s.task ? `doing: ${asData(s.task)}` : null, s.blocker ? `blocked: ${asData(s.blocker)}` : null]
    .filter(Boolean).map((t) => clip(t, STATUS_MAX));
}

function kindLabel(r) {
  if (r.kind === 'tmux') return r.backend ? `tmux·${r.backend}` : 'tmux';
  return r.kind;
}

function hostLabel(r, localHost) {
  if (!r.host) return r.kind === 'tmux' ? '?' : 'server';
  return localHost && r.host === localHost ? 'this host' : r.host;
}

export const RECENT_CONVERSATIONS = 5;
const KEEP_KINDS = new Set(['tmux', 'slot', 'resident', 'objective', 'loop', 'workflow']);

/** One-line title, clipped on a word boundary when one is near the end, never mid-surrogate. */
export function clipTitle(raw, max = 34) {
  const s = String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const a = [...s];
  if (a.length <= max) return s;
  const cut = a.slice(0, max - 1).join('');
  const sp = cut.lastIndexOf(' ');
  return (sp >= Math.floor(max / 2) ? cut.slice(0, sp) : cut).replace(/[\s,.;:-]+$/, '') + '…';
}

const timeOf = (r) => { const t = Date.parse(r.last_active); return Number.isFinite(t) ? t : -Infinity; };

/**
 * AS-5 (pick by number): what a row's number points at, or null when the row has no action here. A terminal session
 * only on this machine (or one whose host the index does not say); a slot by the session holding it, else its name.
 */
export function rowPick(r, localHost) {
  if (!r) return null;
  if (r.kind === 'tmux') {
    const here = !r.host || !localHost || r.host === localHost;
    const n = here ? pickableName(r.name) : null;
    return n ? { name: n, kind: 'live' } : null;
  }
  if (r.kind === 'slot') {
    // AS-22: a slot held by a resident or the bare client is the slot itself (its row says `slot <name>`).
    const n = (isClientHolder(r.holder_session) ? null : pickableName(r.holder_session)) || pickableName(r.name);
    return n ? { name: n, kind: 'slot' } : null;
  }
  return null;
}
const withPick = (line, pick) => (pick ? { ...line, pick } : line);

/**
 * The default view shows what is useful or eventful: every tmux session, slot,
 * resident and running piece of work, every working/waiting conversation, and
 * only the RECENT_CONVERSATIONS most recent other conversations. `all` keeps
 * everything. Conversation names use the local /rename name when known, else
 * the server title. Regrouped by each row's own agent; "no agent" goes last.
 * -> { groups, hiddenConversations, shown }
 */
export function prepareIndex(index, { all = false, names = {}, keep = RECENT_CONVERSATIONS, sort = null } = {}) {
  const rows = (index.groups || []).flatMap((g) => g.rows).map((r) => (r.kind === 'conversation'
    // The hint is this client's own command, so set it here too (correct against an older server's --print hint).
    ? { ...r, name: clipTitle((names && names[r.id] && names[r.id].name) || r.name || '(untitled)'), attach_hint: SAFE_ID(r.id) ? `quox --conversation ${r.id}` : null }
    : r));
  let hidden = 0;
  let kept = rows;
  if (!all) {
    const quiet = rows.filter((r) => r.kind === 'conversation' && r.state !== 'working' && r.state !== 'waiting').sort((a, b) => timeOf(b) - timeOf(a));
    const keepIds = new Set(quiet.slice(0, keep));
    hidden = quiet.length - keepIds.size;
    kept = rows.filter((r) => KEEP_KINDS.has(r.kind) || r.kind !== 'conversation' || r.state === 'working' || r.state === 'waiting' || keepIds.has(r));
  }
  const by = new Map();
  // AS-13: --sort idle puts the longest idle first (last real tool call), unknown last; else newest activity first.
  const order = sort === 'idle' ? (a, b) => compareIdle(a.last_active_at, b.last_active_at) || timeOf(b) - timeOf(a) : (a, b) => timeOf(b) - timeOf(a);
  for (const r of [...kept].sort(order)) {
    const k = r.agent || null;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  const groups = [...by.entries()].map(([agent, rs]) => ({ agent, rows: rs }))
    .sort((a, b) => (a.agent === null) - (b.agent === null) || order(a.rows[0], b.rows[0]));
  return { groups, hiddenConversations: hidden, shown: kept.length };
}

/**
 * VULCAN HOLD (AS-7 paste injection): session names and slot holders are member-written,
 * and a printed hint is pasted into a shell. A hint is printed only when it is plain
 * words of [A-Za-z0-9._:=/-] (the collector builds hints only around names that pass
 * sessionWitness.js NAME); anything carrying a quote, $, `, ;, |, &, <, >, or a newline
 * is dropped, never printed. -> the hint or null.
 */
const PASTE_SAFE_HINT_RE = /^(quox|tmux)( [A-Za-z0-9._:=/-]{1,128}){1,6}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
// The argument (the hint's last word: the name or id) must not start with '-', or it reads as an option.
const SAFE_ID = (v) => SAFE_ID_RE.test(String(v)) && !String(v).startsWith('-');
export const pasteSafeHint = (h) => (typeof h === 'string' && PASTE_SAFE_HINT_RE.test(h) && !h.split(' ').pop().startsWith('-') ? h : null);

/** -> [{ text, tone, state? }] */
export function overviewLines(index, { now = Date.now(), localHost = null, all = false, names = {}, sort = null, typed = false } = {}) {
  const prepared = prepareIndex(index, { all, names, sort });
  const counts = index.counts || {};
  const total = counts.total || 0;
  const out = [
    { text: stripAnsi(line('quox', 'sessions', { result: `${total} live` })), tone: 'accent' },
    { text: `${total} live · ${countsText(counts)}`, tone: 'plain' },
  ];
  if (!total) out.push({ text: 'No live sessions in this org.', tone: 'plain' });
  for (const g of prepared.groups) {
    out.push({ text: `${g.agent || 'no agent'} (${g.rows.length})`, tone: 'accent' });
    for (const r of g.rows) {
      const t = Date.parse(r.last_active);
      const age = Number.isFinite(t) ? formatAge((now - t) / 1000) : '-';
      const extra = [r.slot ? `slot ${r.slot}` : null, r.state_reason || null].filter(Boolean).join(', ');
      // AS-13: a row whose transcript was read says when it last did real work ('-' when unknown).
      const last = 'last_active_at' in r ? `last active ${lastActiveText(r.last_active_at, now).padEnd(16)} ` : '';
      const text = `  ${GLYPH[r.state] || '?'} ${pad(stateWord(r), 8)} ${pad(r.name, 34)} ${pad(kindLabel(r), 13)} ${pad(hostLabel(r, localHost), 12)} ${pad(age, 5)} ${last}${pasteSafeHint(r.attach_hint) || ''}${extra ? `  (${extra})` : ''}`;
      out.push(withPick({ text, tone: TONE[r.state] || 'plain', state: r.state }, rowPick(r, localHost)));
      for (const st of ownStatusTexts(r, now)) out.push({ text: clip(`      ${st}`, STATUS_MAX), tone: 'plain' }); // AS-34
    }
  }
  if (prepared.hiddenConversations > 0) {
    out.push({ text: `  +${prepared.hiddenConversations} more conversations (last 24 h) · quox sessions --all`, tone: 'plain' });
  }
  // AS-29: typed (an explicit --type filtered the rows): the rows the header counts but this list lacks are other types.
  const listed = prepared.groups.reduce((n, g) => n + g.rows.length, 0);
  const chats = prepared.hiddenConversations;
  const ns = notShownText(total, listed, { chats, types: typed ? total - listed - chats : 0 }, 'quox sessions all');
  if (ns) out.push({ text: `  ${ns}`, tone: 'plain' });
  const bad = (index.sources || []).filter((s) => s.state !== 'connected' && !isPlaceholder(s)); // AS-6: a stub source is not news
  if (bad.length) {
    out.push({ text: `sources: ${bad.map((s) => `${s.id}: ${s.state}${s.note ? ` (${s.note})` : ''}`).join(' · ')}`, tone: 'warn' });
  }
  return out;
}

/**
 * SESSIONS (owner 2026-10-15): the quox conversation client's bare `/sessions`.
 * Human first: every row leads with the session NAME and WHERE it runs, then
 * how long it has been up and when it was last active. Ids and attach commands
 * only appear with `refs` (one dim line under each row). Sections by what the
 * thing is (terminal sessions, slots, work, chats), newest activity first.
 * A row with no host says "host unknown"; nothing is guessed.
 * -> [{ text, tone, state? }]
 */
const SECTIONS = [
  { title: 'Terminal sessions', test: (r) => r.kind === 'tmux' },
  { title: 'Slots', test: (r) => r.kind === 'slot' },
  { title: 'Work', test: (r) => r.kind !== 'tmux' && r.kind !== 'slot' && r.kind !== 'conversation' },
  { title: 'Chats', test: (r) => r.kind === 'conversation' },
];

/**
 * AS-5 (owner): where a row runs, only when it is worth reading: nothing for this machine, `on HOST` for another
 * one, `host unknown` when the index does not say (nothing is guessed), `on the Quox server` for a chat.
 */
function whereLabel(r, localHost) {
  if (r.kind === 'conversation') return 'on the Quox server';
  if (!r.host) return 'host unknown';
  return localHost && r.host === localHost ? null : `on ${r.host}`;
}

function sessionName(r) {
  if (r.kind === 'slot' && isClientHolder(r.holder_session) && r.name) return `slot ${r.name}`; // AS-22: not a session
  if (r.kind === 'slot') return r.holder_session || r.name || '(unnamed slot)';
  return r.name || '(unnamed)';
}

/** A source the server only stubs today (its note says `placeholder`) is not news to the reader: left out. */
const isPlaceholder = (src) => /^placeholder\b/i.test(String((src && src.note) || ''));

export const SESSIONS_FOOTER = 'go in: /sessions attach <name> · look: /sessions peek <name>';

/**
 * extra: lines placed after the sections (AS-5: the Off group), before the source errors and the one footer.
 * AS-5 (owner) row shape: `◐ busy  VULCAN  agent forge · slot vulcan · up 8d · 1h ago`; the host only when it is
 * not this machine, the backend only when it is not claude. No grey for anything the user reads.
 */
export function humanSessionLines(index, { now = Date.now(), localHost = null, all = false, refs = false, names = {}, extra = [], typed = false } = {}) {
  const prepared = prepareIndex(index, { all, names });
  const rows = prepared.groups.flatMap((g) => g.rows).sort((a, b) => timeOf(b) - timeOf(a));
  const counts = index.counts || {};
  const ago = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? formatAge((now - t) / 1000) : null; };
  const out = [
    { text: stripAnsi(line('quox', 'sessions', { result: `${counts.total || 0} live` })), tone: 'accent' },
    { text: countsText(counts), tone: 'plain' },
  ];
  if (!rows.length) out.push({ text: 'No live sessions in this org.', tone: 'plain' });
  for (const sec of SECTIONS) {
    const rs = rows.filter(sec.test);
    if (!rs.length) continue;
    out.push({ text: `${sec.title} (${rs.length})`, tone: 'accent' });
    for (const r of rs) {
      const bits = [];
      const where = whereLabel(r, localHost);
      if (where) bits.push(where);
      if (r.kind === 'slot' && r.holder_session && r.name && r.name !== r.holder_session) bits.push(`holds slot ${r.name}`);
      if (r.agent) bits.push(`agent ${r.agent}`);
      if (r.kind === 'tmux' && r.slot) bits.push(`slot ${r.slot}`);
      if (r.backend && r.backend !== 'claude') bits.push(r.backend);
      const up = r.started_at ? ago(r.started_at) : null;
      if (up) bits.push(`up ${up}`);
      const act = ago(r.last_active);
      bits.push(act ? `${act} ago` : 'no activity recorded');
      if ('last_active_at' in r) bits.push(`last active ${lastActiveText(r.last_active_at, now)}`); // AS-13
      if (r.unread) bits.push(`${r.unread} unread`);
      if (r.turns) bits.push(`${r.turns} turn${r.turns === 1 ? '' : 's'}`);
      if (r.state_reason && r.state === 'failing') bits.push(r.state_reason);
      out.push(withPick({ text: `  ${GLYPH[r.state] || '?'} ${stateWord(r)}  ${sessionName(r)}  ${bits.join(' · ')}`, tone: TONE[r.state] || 'plain', state: r.state }, rowPick(r, localHost)));
      if (refs) out.push({ text: `      ${[pasteSafeHint(r.attach_hint), r.id ? `id ${r.id}` : null].filter(Boolean).join(' · ')}`, tone: 'plain' });
    }
  }
  if (prepared.hiddenConversations > 0) out.push({ text: `  +${prepared.hiddenConversations} older chats (last 24 h) · /sessions all`, tone: 'plain' });
  { // AS-29: typed (type words filtered the rows): the rows the header counts but this list lacks are other types.
    const total = counts.total || 0;
    const chats = prepared.hiddenConversations;
    const ns = notShownText(total, rows.length, { chats, types: typed ? total - rows.length - chats : 0 }, '/sessions all');
    if (ns) out.push({ text: `  ${ns}`, tone: 'plain' });
  }
  for (const l of extra || []) out.push(l);
  const bad = (index.sources || []).filter((src) => src.state !== 'connected' && !isPlaceholder(src));
  if (bad.length) out.push({ text: `could not read: ${bad.map((src) => `${src.id} (${src.state}${src.note ? `: ${src.note}` : ''})`).join(' · ')}`, tone: 'warn' });
  if (rows.length || (extra && extra.length)) out.push({ text: SESSIONS_FOOTER, tone: 'plain' });
  return out;
}

/**
 * QUOXIDENTITY AS-20 (owner: "/sessions is so messy, too many columns"): the DEFAULT list, shared by `quox sessions`
 * and Quoxon `/sessions`. One line per row, never wrapped: `<n>  <glyph> <type>  <NAME padded>  <x ago>` (AS-22: the
 * status word went, the glyph carries it; newest last active first).
 * The glyph is always there (a no-colour terminal still reads it); colour, when on, tints the glyph only.
 * "failing" is the index row's `state === 'failing'` (its reason, `state_reason`, stays behind --detailed).
 */
export const ROW_GLYPH = { working: '●', waiting: '⏸', resting: '○', failing: '✖', off: '○' };
export const ROW_WORD = { working: 'busy', waiting: 'waiting', resting: 'idle', failing: 'failing', off: 'off' };
const ROW_ANSI = { working: '\x1b[32m', waiting: '\x1b[33m', resting: '\x1b[90m', failing: '\x1b[31m', off: '\x1b[90m' };
const SURFACE = {
  cli: { allCmd: 'quox sessions all', hidden: (n) => `+${n} more conversations (last 24 h) · quox sessions --all`, footer: null },
  quoxon: { allCmd: '/sessions all', hidden: (n) => `+${n} older chats (last 24 h) · /sessions all`, footer: SESSIONS_FOOTER },
};

/** Last active (ms): the last real tool call (last_active_at, AS-13) when known, else the index activity time. */
function rowTime(r) {
  for (const v of [r.last_active_at, r.last_active]) {
    const t = Date.parse(v || '');
    if (Number.isFinite(t)) return t;
  }
  return -Infinity;
}

/**
 * -> [{ text, tone, state?, mark?, row?, pick? }]. Row lines carry `row: true` (keep the padding) and `mark` (the glyph
 * to colour). surface 'cli' keeps the CLI's agent-group order, 'quoxon' its section order, so a row number means the
 * same row the pick verbs take. width: the columns there are; the number in front (numberLines) is budgeted for.
 * offCount: off sessions as ONE summary line; offRows (the attach picker): the off rows themselves, numbered last.
 */
/**
 * AS-22 (owner, live tidy view): busy needs a real tool call in the last BUSY_WITHIN_MIN minutes (the progress-report
 * rule, sessionsProgress.js). A working row whose last_active_at is known and older shows idle; a row with no known
 * last tool call is left as it is. The counts are moved with it, so the header agrees with the rows.
 */
export function demoteStaleBusy(index, now = Date.now()) {
  if (!index || !Array.isArray(index.groups)) return index;
  let moved = 0;
  const groups = index.groups.map((g) => ({ ...g, rows: (g.rows || []).map((r) => {
    if (!r || r.state !== 'working') return r;
    const t = Date.parse(r.last_active_at || '');
    if (!Number.isFinite(t) || now - t < BUSY_WITHIN_MIN * 60000) return r;
    moved += 1;
    return { ...r, state: 'resting', ...(r.native ? { native: 'idle' } : {}) };
  }) }));
  if (!moved) return index;
  const c = index.counts || {};
  return { ...index, groups, counts: { ...c, working: Math.max(0, (c.working || 0) - moved), resting: (c.resting || 0) + moved } };
}

export function compactSessionLines(index0, { now = Date.now(), localHost = null, all = false, names = {}, sort = null, surface = 'cli', width = 80, offCount = 0, offRows = null, types = null, typeCtx = null } = {}) {
  const S = SURFACE[surface] || SURFACE.cli;
  const index = demoteStaleBusy(index0, now);
  const prepared = prepareIndex(index, { all, names, sort });
  const rows = prepared.groups.flatMap((g) => g.rows);
  // AS-22 (owner 2026-11-20): every row carries its type as a word; types (an array) = only rows of those types show.
  const tc = typeContext(typeCtx || {});
  const items = rows.map((r) => ({
    state: r.state, glyph: ROW_GLYPH[r.state] || '?', type: sessionType(r, tc),
    name: sessionName(r), at: rowTime(r), pick: rowPick(r, localHost), live: true, status: ownStatusTexts(r, now), // AS-34
  }));
  for (const c of Array.isArray(offRows) ? offRows : []) {
    items.push({ state: 'off', glyph: ROW_GLYPH.off, type: sessionType({ kind: 'off', name: c.name }, tc), name: String(c.name), at: Number.isFinite(c.lastActive) ? c.lastActive : -Infinity, pick: pickableName(c.name) ? { name: c.name, kind: 'off' } : null, live: false });
  }
  // AS-22 (owner): newest last active first (the time the "x ago" column shows), so a stalled session sinks; unknown
  // last. --sort idle: the oldest first. Both surfaces, the same order, so the numbers mean the same rows.
  const known = (x) => Number.isFinite(x.at);
  items.sort((a, b) => (known(a) !== known(b) ? (known(a) ? -1 : 1) : !known(a) ? 0 : sort === 'idle' ? a.at - b.at : b.at - a.at));
  for (const x of items) { x.ago = Number.isFinite(x.at) ? `${formatAge(Math.max(0, now - x.at) / 1000)} ago` : '-'; }
  const typed = Array.isArray(types);
  for (const x of items) x.hidden = typed && !types.includes(x.type);
  const vis = items.filter((x) => !x.hidden);
  const picks = vis.filter((x) => x.pick).length; // AS-22: a hidden row gets no number
  const numW = Math.max(2, String(picks).length);
  const wordW = Math.max(0, ...vis.map((x) => x.type.length));
  const agoW = Math.max(0, ...vis.map((x) => x.ago.length));
  const longest = Math.max(1, ...vis.map((x) => [...x.name].length));
  const W = Math.max(20, Number.isFinite(width) ? Math.floor(width) : 80);
  const nameW = Math.max(1, Math.min(longest, W - (numW + 2 + 2 + wordW + 2 + 2 + agoW)));
  const fit = (s, n) => clip(s, Math.max(1, n));
  const counts = index.counts || {};
  const out = [
    { text: fit(stripAnsi(line('quox', 'sessions', { result: `${counts.total || 0} live` })), W), tone: 'accent' },
    // The counts line each surface already had (no section or agent headers: one column of names reads at a glance).
    { text: fit(surface === 'quoxon' ? countsText(counts) : `${counts.total || 0} live · ${countsText(counts)}`, W), tone: 'plain' },
  ];
  if (!items.length) out.push({ text: 'No live sessions in this org.', tone: 'plain' });
  for (const x of vis) {
    // numberLines puts the number in front of a picked row's two leading spaces; an unpicked row is indented to match.
    // AS-22 (owner: "the status indicator icon is enough"): the glyph, the type word, the name, last active.
    const lead = x.pick ? '  ' : ' '.repeat(numW + 2);
    const text = fit(`${lead}${x.glyph} ${x.type.padEnd(wordW)}  ${pad(x.name, nameW)}  ${x.ago}`, W - (x.pick ? numW : 0));
    out.push(withPick({ text, tone: 'row', state: x.state, mark: x.glyph, row: true, type: x.type }, x.pick));
    // AS-34: what the session says it is doing, one line each under its row (no number, never wrapped).
    for (const st of x.status || []) out.push({ text: fit(`${' '.repeat(numW + 4)}${st}`, Math.min(W, STATUS_MAX)), tone: 'plain', row: true });
  }
  const indent = ' '.repeat(numW + 2);
  if (prepared.hiddenConversations > 0) out.push({ text: fit(`${indent}${S.hidden(prepared.hiddenConversations)}`, W), tone: 'plain', row: true });
  if (!offRows && offCount > 0) out.push({ text: fit(`${indent}${offCount} off · ${S.allCmd}`, W), tone: 'plain', row: true });
  if (typed) { // AS-22: one line, every type there is, and how many are hidden
    const counts = { stream: 0, crew: 0, agent: 0, adhoc: 0 };
    let hidden = 0;
    for (const x of items) { if (!x.live) continue; counts[x.type] += 1; if (x.hidden) hidden += 1; }
    const ft = typeFooterText(counts, { hidden, allCmd: S.allCmd });
    if (ft) out.push({ text: fit(`${indent}${ft}`, W), tone: 'plain', row: true });
  }
  { // AS-29: the header total = the live rows listed + this one line (how many, why, the command that shows them).
    const typeHidden = items.filter((x) => x.live && x.hidden).length;
    const ns = notShownText(counts.total || 0, vis.filter((x) => x.live).length, { types: typeHidden, chats: prepared.hiddenConversations }, S.allCmd);
    if (ns) out.push({ text: fit(`${indent}${ns}`, W), tone: 'plain', row: true });
  }
  const bad = (index.sources || []).filter((src) => src.state !== 'connected' && !isPlaceholder(src));
  if (bad.length) out.push({ text: `could not read: ${bad.map((src) => `${src.id} (${src.state}${src.note ? `: ${src.note}` : ''})`).join(' · ')}`, tone: 'warn' });
  if (S.footer && (items.length || offCount > 0)) out.push({ text: S.footer, tone: 'plain' });
  return out;
}

/**
 * QUOXIDENTITY AS-2: true busy/idle. `claude agents --json` knows whether each
 * interactive claude on THIS host is busy, idle or waiting for an answer; the index only guesses from
 * tmux activity. Overlay it on this host's tmux rows (by pid, then name) and
 * recount. Rows on other hosts, or not known to the CLI, keep the index guess.
 * Returns the same object when there is nothing to overlay.
 */
export function applyNative(index, native, localHost) {
  if (!Array.isArray(native) || !native.length || !index || !Array.isArray(index.groups)) return index;
  const lower = (v) => String(v || '').toLowerCase();
  const pick = (r) => {
    const byPid = Number.isInteger(r.pid) ? native.find((n) => n.pid === r.pid && n.status) : null;
    if (byPid) return byPid.status;
    const hits = native.filter((n) => n.status && lower(n.name) === lower(r.name));
    return hits.length === 1 ? hits[0].status : null;
  };
  let changed = false;
  const groups = index.groups.map((g) => ({
    ...g,
    rows: g.rows.map((r) => {
      if (r.kind !== 'tmux' || !localHost || r.host !== localHost || r.state === 'failing') return r;
      const st = pick(r);
      if (!st) return r;
      changed = true;
      const state = st === 'busy' ? 'working' : st === 'waiting' ? 'waiting' : 'resting';
      return { ...r, native: st, state };
    }),
  }));
  if (!changed) return index;
  const counts = { ...(index.counts || {}), working: 0, waiting: 0, resting: 0, failing: 0 };
  for (const g of groups) for (const r of g.rows) if (r.state in counts) counts[r.state] += 1;
  return { ...index, groups, counts };
}

/**
 * `quox sessions all`: registry agents with no live session are listed as off.
 * Running = an agent on any tmux row of the index, or in a local attach kit.
 */
export function offAgentLines(index, roster, { localAgents = new Set() } = {}) {
  const running = new Set(localAgents);
  for (const g of (index && index.groups) || []) for (const r of g.rows) if (r.kind === 'tmux' && r.agent) running.add(r.agent);
  const off = (roster || []).filter((a) => a && a.id && !running.has(a.id))
    .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
  if (!off.length) return [];
  return [
    { text: `Agents not running (${off.length})`, tone: 'accent' },
    ...off.map((a) => withPick({ text: `  ○ off      ${pad(a.name || a.id, 16)} ${pad(a.id, 16)} quox sessions attach ${a.id}`, tone: 'plain' }, pickableName(a.id) ? { name: a.id, kind: 'agent' } : null)),
  ];
}

/** AS-5: saved conversations that are not running here (live = lower-case names and session ids running on this host). */
export function restingRows(saved, { live = new Set() } = {}) {
  const lc = (v) => String(v || '').toLowerCase();
  return (Array.isArray(saved) ? saved : []).filter((c) => c && c.name && !live.has(lc(c.name)) && !(c.sessionId && live.has(lc(c.sessionId))));
}

/** AS-5: names and session ids of the claude conversations `claude agents --json` reports live, lower-cased. */
export function nativeLive(native) {
  const out = new Set();
  for (const n of Array.isArray(native) ? native : []) {
    if (n && n.name) out.add(String(n.name).toLowerCase());
    if (n && n.sessionId) out.add(String(n.sessionId).toLowerCase());
  }
  return out;
}

export const OFF_DAYS = 7;
export const OFF_MAX = 8;

/**
 * AS-5: conversations that are off but resumable, one line each, under one header that says how.
 * cmd is the verb prefix (`quox sessions attach`, or `/sessions attach` in Quoxon). No grey lines.
 * Plain `sessions` passes limit (OFF_MAX) and days (OFF_DAYS): only the recent ones, then `+N older · <allCmd>`;
 * `sessions all` passes neither and lists them all.
 */
export function restingLines(saved, { now = Date.now(), live = new Set(), cmd = 'quox sessions attach', limit = Infinity, days = Infinity, allCmd = 'quox sessions all' } = {}) {
  const rows = restingRows(saved, { live });
  if (!rows.length) return [];
  const since = Number.isFinite(days) ? now - days * 86400000 : -Infinity;
  const shown = rows.filter((c) => c.lastActive >= since).slice(0, limit);
  const older = rows.length - shown.length;
  const w = Math.max(16, ...shown.map((c) => String(c.name).length));
  return [
    { text: `Off (${rows.length}) · ${cmd} <name> resumes it`, tone: 'accent' },
    // The full name, never clipped: it is what you type to resume it.
    ...shown.map((c) => withPick({ text: `  ${GLYPH.resting} ${'off'.padEnd(8)} ${String(c.name).padEnd(w)} ${formatAge(Math.max(0, now - c.lastActive) / 1000)} ago`, tone: 'plain' }, pickableName(c.name) ? { name: c.name, kind: 'off' } : null)),
    ...(older > 0 ? [{ text: `  +${older} older · ${allCmd}`, tone: 'plain' }] : []),
  ];
}

/** Lower-case names of the tmux sessions the index shows on this host. */
function liveHere(index, localHost) {
  const out = new Set();
  for (const g of (index && index.groups) || []) for (const r of g.rows || []) if (r.kind === 'tmux' && r.name && (!r.host || r.host === localHost)) out.add(String(r.name).toLowerCase());
  return out;
}

/**
 * AS-13: this host's tmux rows gain last_active_at (ISO | null): the last real tool call in each one's Claude
 * transcript. read([{ name, sessionId }]) -> Map(lower-case name -> ISO | null); the session id comes from
 * `claude agents --json` by pid when it knows it. Rows on another host are left alone (never guessed). Returns a new
 * object (the same one when there is nothing to read); a failed read is the index unchanged.
 */
export function annotateLastActive(index, read, { native = [], localHost = null } = {}) {
  if (!index || !Array.isArray(index.groups) || typeof read !== 'function') return index;
  const here = (r) => r && r.kind === 'tmux' && r.name && (!r.host || !localHost || r.host === localHost);
  const idOf = (r) => {
    const list = Array.isArray(native) ? native : [];
    const byPid = Number.isInteger(r.pid) ? list.find((n) => n && n.pid === r.pid && n.sessionId) : null;
    if (byPid) return byPid.sessionId;
    const hits = list.filter((n) => n && n.sessionId && String(n.name).toLowerCase() === String(r.name).toLowerCase());
    return hits.length === 1 ? hits[0].sessionId : null;
  };
  const want = [];
  for (const g of index.groups) for (const r of g.rows || []) if (here(r)) want.push({ name: r.name, sessionId: idOf(r) });
  if (!want.length) return index;
  let got;
  try { got = read(want); } catch { return index; }
  if (got && typeof got.then === 'function') return index; // a sync reader only; an async one is awaited by the caller
  const map = got instanceof Map ? got : new Map();
  return { ...index, groups: index.groups.map((g) => ({ ...g, rows: (g.rows || []).map((r) => (here(r) ? { ...r, last_active_at: map.get(String(r.name).toLowerCase()) ?? null } : r)) })) };
}

/**
 * AS-5 (pick by number): the CLI listing as shown, numbered. raw = the un-numbered lines (the attach picker filters
 * them); lines = the numbered ones; targets = [{ n, name, kind }], what each number means.
 */
export function overviewListing(index, { now = Date.now(), localHost = osHostname(), all = false, names = {}, extra = [], sort = null, compact = false, width = 80, offRows = null, types = null, typeCtx = null, typed = false } = {}) {
  // AS-20: compact = the default list (number, status, name, last active); the off rows are one summary line, or
  // (offRows, the attach picker) rows numbered after the live ones. extra (the Off group) is the detailed view's.
  // AS-22: types (compact only) = the session types shown; the others keep their numbers and fold into the footer.
  const raw = compact
    ? compactSessionLines(index, { now, localHost, all, names, sort, surface: 'cli', width, offCount: Array.isArray(index && index.resting) ? index.resting.length : 0, offRows, types, typeCtx })
    : [...overviewLines(index, { now, localHost, all, names, sort, typed }), ...(extra || [])];
  return { raw, ...numberLines(raw) };
}

export function paintLines(lines, color = false) {
  return lines.map((l) => {
    if (!color) return l.text;
    if (l.mark) { // AS-20: a compact row tints its glyph only; the name and the rest stay the terminal's own colour
      const i = l.text.indexOf(`${l.mark} `);
      return i < 0 ? l.text : `${l.text.slice(0, i)}${ROW_ANSI[l.state] || ''}${l.mark}${ANSI.reset}${l.text.slice(i + l.mark.length)}`;
    }
    const c = l.state === 'failing' ? ANSI.fail : ANSI[l.tone] || '';
    return `${c}${l.text}${ANSI.reset}`;
  }).join('\n');
}

export function renderOverview(index, { now = Date.now(), localHost = osHostname(), color = false, all = false, names = {}, extra = [] } = {}) {
  return paintLines(overviewListing(index, { now, localHost, all, names, extra }).lines, color);
}

/**
 * AS-5: the collector could not be reached (a network error, or the gateway saying the service is down).
 * An auth error or any other 4xx is NOT this: those stay errors, never a quietly local list.
 */
export function isUnreachable(e) {
  if (!e) return false;
  if (e.name === 'QuoxNetworkError') return true;
  return [502, 503, 504].includes(Number(e.status));
}
export const LOCAL_ONLY_LINE = 'collector unreachable, showing this host only';
/** AS-6: what the local view cannot show (they live on the server). Said once, after LOCAL_ONLY_LINE. */
export const NOT_READ_NOTE = 'slots and chats not shown';
const NATIVE_STATE = { busy: 'working', waiting: 'waiting', idle: 'resting' };

/**
 * AS-5: this host's own view in the index shape: tmux quox-* sessions, the agent in each one's attach kit, the
 * slot it holds (held-slots.json) and busy/idle from `claude agents --json`. A session the CLI does not know is
 * 'unknown', never guessed idle. local = gatherLocal() output.
 */
export function localIndex(local, { localHost = osHostname() } = {}) {
  const L = local || {};
  const rows = (L.sessions || []).map((x) => {
    const state = NATIVE_STATE[x.status] || 'unknown';
    return {
      kind: 'tmux', name: x.name, host: localHost, pid: x.pid ?? null, agent: (x.agents && x.agents[0]) || null,
      slot: slotOf(L.held || {}, x.name), state, ...(x.status ? { native: x.status } : {}),
      started_at: x.created ? new Date(x.created * 1000).toISOString() : null, last_active: null,
      attach_hint: `quox sessions attach ${x.name}`, backend: null,
    };
  });
  const counts = { total: rows.length, working: 0, waiting: 0, resting: 0, failing: 0 };
  for (const r of rows) if (r.state in counts) counts[r.state] += 1;
  return { source: 'local', host: localHost, counts, groups: rows.length ? [{ agent: null, rows }] : [], sources: [] };
}

/**
 * AS-6 (seen live 2026-11-15): the index is the org's register, so a login in another org than the one this machine
 * heartbeats to shows none of this host's tmux sessions. Add this host's own sessions (localIndex rows) that the index
 * does not already show here (same lower-case name, or same pid), each marked `source: 'local'`, and recount.
 * local = gatherLocal() output. Returns a new object (the same one when nothing is added); the input is not changed.
 */
export function mergeLocalRows(index, local, localHost) {
  if (!index || !Array.isArray(index.groups)) return index;
  const lower = (v) => String(v || '').toLowerCase();
  const names = new Set();
  const pids = new Set();
  for (const g of index.groups) for (const r of g.rows || []) {
    if (r.kind !== 'tmux' || (r.host && r.host !== localHost)) continue;
    if (r.name) names.add(lower(r.name));
    if (Number.isInteger(r.pid)) pids.add(r.pid);
  }
  const add = localIndex(local, { localHost }).groups.flatMap((g) => g.rows)
    .filter((r) => r.name && !names.has(lower(r.name)) && !(Number.isInteger(r.pid) && pids.has(r.pid)))
    .map((r) => ({ ...r, source: 'local' }));
  if (!add.length) return index;
  const groups = index.groups.map((g) => ({ ...g, rows: [...(g.rows || [])] }));
  for (const r of add) {
    const g = groups.find((x) => (x.agent || null) === (r.agent || null));
    if (g) g.rows.push(r);
    else groups.push({ agent: r.agent || null, rows: [r] });
  }
  const counts = { ...(index.counts || {}) };
  counts.total = (counts.total || 0) + add.length;
  for (const r of add) if (['working', 'waiting', 'resting', 'failing'].includes(r.state)) counts[r.state] = (counts[r.state] || 0) + 1;
  return { ...index, groups, counts };
}

const errText = (e) => `${e && e.status ? `HTTP ${e.status}: ` : ''}${(e && e.message) || 'request failed'}`;

/** The overview's injectable deps with their defaults (shared by the list and the pick-by-number re-list). */
export function overviewDefaults(over = {}) {
  return {
    write: (s) => process.stdout.write(s),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    localHost: osHostname(),
    color: !!process.stdout.isTTY && !process.env.NO_COLOR,
    columns: process.stdout.columns || 80, // AS-20: the compact list is clipped to this, never wrapped
    iterations: Infinity,
    names: undefined,
    ...over,
  };
}

/**
 * The listing behind `quox sessions` (offAgents: `sessions all`), without printing it: the index with native
 * busy/idle, plus the extra groups (agents that are off, the Off conversations). -> { idx, extra }. Throws what the
 * index fetch threw. localFallback: when the collector is unreachable, this host's own view instead, and
 * `local` carries the error text for the one line that says so.
 */
export async function loadListing({ offAgents = false, localFallback = true } = {}, d) {
  if (!d.fetchIndex) throw new Error('fetchIndex required');
  // AS-5: saved conversations that are off but resumable. They are LOCAL, so the offline view shows them too (AS-6).
  const offView = async (idx, native) => {
    if (typeof d.saved !== 'function') return null;
    try {
      const got = await d.saved();
      const live = liveHere(idx, d.localHost);
      for (const k of nativeLive(native)) live.add(k);
      try { for (const n of (d.liveNames ? await d.liveNames() : [])) live.add(String(n).toLowerCase()); } catch { /* the index alone */ }
      const rows = restingRows(got && got.rows, { live });
      return {
        lines: restingLines(rows, { now: d.now(), ...(offAgents ? {} : { limit: OFF_MAX, days: OFF_DAYS }) }),
        resting: rows.map((c) => ({ name: c.name, session_id: c.sessionId, cwd: c.cwd, last_active: new Date(c.lastActive).toISOString(), attach_hint: `quox sessions attach ${c.name}` })),
      };
    } catch { return null; }
  };
  const readNativeSafe = async () => { try { return d.native ? await d.native() : []; } catch { return []; } };
  let raw;
  try {
    raw = await d.fetchIndex();
  } catch (e) {
    // AS-5: the collector is down, not the question: show what THIS host knows, and say so once.
    if (!localFallback || !isUnreachable(e) || typeof d.local !== 'function') throw e;
    let idx;
    try { idx = localIndex(await d.local(), { localHost: d.localHost }); } catch { idx = null; }
    if (!idx) throw e;
    const nat = await readNativeSafe();
    idx = annotateLastActive(idx, d.lastActive, { native: nat, localHost: d.localHost }); // AS-13
    const off = await offView(idx, nat); // AS-6: the Off group is local: it still shows
    if (off) idx = { ...idx, resting: off.resting };
    return { idx, extra: off ? off.lines : [], local: errText(e) };
  }
  // AS-2: native busy/idle for this host; AS-2 `sessions all`: agents that are off.
  const native = await readNativeSafe();
  // AS-6: this host's own sessions the index does not show (a login in another org). Best effort: a failed read
  // is the index alone, never a failed list.
  if (typeof d.local === 'function') {
    try { raw = mergeLocalRows(raw, await d.local(), d.localHost); } catch { /* the index alone */ }
  }
  const idx = annotateLastActive(applyNative(raw, native, d.localHost), d.lastActive, { native, localHost: d.localHost }); // AS-13
  let extra = [];
  if (offAgents) {
    let localAgents = new Set();
    try { localAgents = d.localAgents ? await d.localAgents() : new Set(); } catch { localAgents = new Set(); }
    extra = offAgentLines(idx, d.roster || [], { localAgents });
  }
  // AS-5: `sessions all` lists every Off conversation; plain `sessions` the last OFF_DAYS days, at most OFF_MAX.
  // Best effort: a failed read is no group, never a failed list.
  const off = await offView(idx, native);
  if (off) extra = [...extra, ...off.lines];
  return { idx: off ? { ...idx, resting: off.resting } : idx, extra, local: null };
}

/**
 * AS-22: the session types plain `quox sessions` and `/sessions` show when no --type is given (null: every row, no
 * type column). explicit: the --type words already parsed (null when none); all: `--all` / `sessions all`.
 */
// Owner default (2026-11-20): streams and crew; agent and adhoc rows fold into the footer until --type or all.
export const PLAIN_VIEW_TYPES = DEFAULT_VIEW_TYPES;
export function viewTypes(explicit, { all = false } = {}) {
  if (Array.isArray(explicit)) return explicit;
  if (all) return PLAIN_VIEW_TYPES ? [...SESSION_TYPES] : null;
  return PLAIN_VIEW_TYPES ? [...PLAIN_VIEW_TYPES] : null;
}

/** AS-22: the type context for one listing (one read each, best effort): d.typeContext, else the deps' reads. */
export async function listingTypeContext(d) {
  if (typeof d.typeContext === 'function') { try { return typeContext(await d.typeContext()); } catch { return typeContext({}); } }
  return loadTypeContext({ streamIds: d.streamIds, register: d.register, overrides: d.typeOverrides });
}

/**
 * Bare `quox sessions`. --json prints the raw index; --watch redraws every 2 s
 * until interrupted. An error is printed with its status (never shown as an
 * empty list) and exits 1; in --watch it is shown and the next refresh retries.
 * AS-5: each actionable row carries a number (peek|attach|kill <n> re-list this plain view and take row n). `sessions
 * all` shows no numbers: its rows differ, so a number from it would not mean the same row.
 */
export async function runSessionsOverview({ json = false, watch = false, all = false, offAgents = false, sort = null, detailed = false, types: typeWords = null } = {}, over = {}) {
  const d = overviewDefaults(over);
  if (sort != null && sort !== 'idle') {
    d.write(`--sort takes idle (longest idle first), got ${JSON.stringify(String(sort))}. Nothing was listed.\n`);
    return 2;
  }
  // AS-22: --type stream|crew|agent|adhoc (repeatable). --json rows carry `type` and are filtered only by an explicit
  // --type, never by the default, so a script loses no rows.
  const pt = parseTypes(typeWords);
  if (pt.error) { d.write(`quox sessions: ${pt.error} Nothing was listed.\n`); return 2; }
  const explicit = pt.types;
  let tctx = null;
  const typeCtxOnce = async () => { if (!tctx) tctx = await listingTypeContext(d); return tctx; };
  const jsonOf = async (idx) => {
    const c = await typeCtxOnce();
    return withRowTypes(explicit ? filterIndexByTypes(idx, explicit, c) : idx, c);
  };
  // (named readNames, not names: the fs-leaves export follows a bare name, and `names` is a key everywhere here)
  const readNames = () => d.names ?? loadNames();
  if (!d.fetchIndex) throw new Error('fetchIndex required');
  const listed = async (idx0, extra) => {
    // AS-20: plain `quox sessions` is the compact list; --detailed and `sessions all` keep the wide rows.
    const compact = !detailed && !offAgents;
    const types = compact ? viewTypes(explicit, { all }) : null;
    const typeCtx = compact || explicit ? await typeCtxOnce() : null; // AS-22: every compact row shows its type
    // AS-22: the wide rows are filtered by an explicit --type only (they have no type column).
    const idx = !compact && explicit ? filterIndexByTypes(idx0, explicit, typeCtx) : idx0;
    const L = overviewListing(idx, { now: d.now(), localHost: d.localHost, all, names: readNames(), extra, sort, compact, width: d.columns, types, typeCtx, typed: !compact && !!explicit });
    // AS-22 (owner): the numbers shown are the numbers peek|attach|kill N take: keep them (names only, best effort).
    if (compact && d.lastList && typeof d.lastList.write === 'function') {
      try { d.lastList.write({ v: 1, at: d.now(), targets: L.targets.map((t) => ({ n: t.n, name: t.name, kind: t.kind })) }); } catch { /* a number then re-lists */ }
    }
    return paintLines(offAgents ? L.raw : L.lines, d.color);
  };
  if (!watch) {
    try {
      const { idx, extra, local } = await loadListing({ offAgents }, d);
      if (json) d.write(JSON.stringify(await jsonOf(idx), null, 2) + '\n');
      else d.write(`${local ? `${LOCAL_ONLY_LINE}: ${NOT_READ_NOTE} (${local})\n` : ''}${await listed(idx, extra)}\n`);
      return 0;
    } catch (e) {
      d.write(`quox sessions: ${errText(e)}\n`);
      return 1;
    }
  }
  for (let i = 0; i < d.iterations; i++) {
    let body;
    try {
      const { idx, extra } = await loadListing({ offAgents, localFallback: false }, d);
      body = json ? JSON.stringify(await jsonOf(idx)) : await listed(idx, extra);
    } catch (e) {
      body = `quox sessions: ${errText(e)} (retrying)`;
    }
    d.write(`\x1b[2J\x1b[H${body}\n\n(refreshing every 2 s, Ctrl-C to stop)\n`);
    await d.sleep(2000);
  }
  return 0;
}
