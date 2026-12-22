/**
 * HITL-INBOX-BAR (owner 2026-10-26): the owner's Quox inbox in the chat. Pure helpers: the status-area bar text,
 * the arrival line, the /inbox table and the one-item view. No I/O here; app.js owns the calls.
 */
import { bursts, burstLine } from './approvalBatch.js';
import { subOf } from './slash/subcommands.js';
import { shortRef } from '../core/shortRef.js';
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t; };
const pad = (s, n) => { const t = clip(s, n); return t + ' '.repeat(Math.max(0, n - [...t].length)); };
const ms = (v) => { const t = Date.parse(String(v ?? '').includes('T') || !v ? v : `${String(v).replace(' ', 'T')}Z`); return Number.isFinite(t) ? t : 0; };
const CLOSED = new Set(['resolved', 'cancelled', 'expired', 'withdrawn', 'deleted', 'archived']);

/** Newest first. */
export const newestFirst = (items) => [...(Array.isArray(items) ? items : [])].filter((i) => i && i.id).sort((a, b) => ms(b.created_at ?? b.createdAt) - ms(a.created_at ?? a.createdAt));
/** Unread = the server's per-user is_read flag is not set, and the item is not closed or archived. */
export const isUnread = (it) => !it.is_read && !it.archived_at && !CLOSED.has(String(it.status || '').toLowerCase());
/** Read but still open: what `/inbox unread all` flips back. */
export const readItems = (items) => newestFirst(items).filter((i) => i.is_read && !i.archived_at && !CLOSED.has(String(i.status || '').toLowerCase()));
export const unreadItems = (items) => newestFirst(items).filter(isUnread);

const titleOf = (it) => String(it.title || it.kind || 'untitled');

/** Clip at a word boundary (a word longer than half the room is hard-cut), ending in …. */
export function clipWords(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  if ([...t].length <= n) return t;
  let cut = [...t].slice(0, Math.max(0, n - 1)).join('');
  const sp = cut.lastIndexOf(' ');
  if (sp >= Math.floor(n / 2)) cut = cut.slice(0, sp);
  return `${cut.replace(/[\s,;:·]+$/, '')}…`;
}
/** "claude in app via QUOX → BROWSER-Q (CLI)" -> "BROWSER-Q": the last hop, without its (surface). */
const shortAsker = (who) => {
  const last = String(who || '').split(/\s*(?:→|->)\s*/).filter(Boolean).pop() || '';
  return clip(last.replace(/\s*\([^)]*\)\s*$/, '').trim() || String(who || '').trim(), 24);
};
/**
 * QUOXON-OUTPUT (owner 2026-11-20): what an item is for, leading with the action. Approval titles start
 * "<who> wants to: <action>" (approvalContext.js buildContextTitle) or "<who> wants to <intent>: <action>"; the
 * action leads and the asker moves to the end, short. -> { what, who } (who is '' for any other title).
 */
export function whatOf(title) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim();
  const m = /^([^:]{1,80}?)\s+wants to(?::\s*|\s+(?=[^:]+:))/i.exec(t);
  if (!m || !t.slice(m[0].length).trim()) return { what: t, who: '' };
  return { what: t.slice(m[0].length).trim(), who: shortAsker(m[1]) };
}
/** whatOf as one line that fits n columns: the action clipped at a word, then ` · ASKER` (never clipped away). */
export function whatLine(title, n) {
  const { what, who } = whatOf(title);
  const tail = who ? ` · ${who}` : '';
  return clipWords(what, Math.max(8, n - [...tail].length)) + tail;
}
const sameTitle = (a, b) => titleOf(a) === titleOf(b);

/** Inbox noise (owner 2026-10-27). Mutes are { [source lowercase]: expiryEpochMs }, stored per profile in the CLI settings. */
export const REPEAT_WINDOW_MS = 12 * 3600000;
export const MUTE_DEFAULT_MS = 8 * 3600000;
/** '30m' | '8h' | '1d' -> ms, or null when it is not a duration. */
export function muteDuration(text) {
  const m = /^(\d+)\s*(m|h|d)$/i.exec(String(text || '').trim());
  if (!m || !Number(m[1])) return null;
  return Number(m[1]) * { m: 60000, h: 3600000, d: 86400000 }[m[2].toLowerCase()];
}
/** The mutes that have not expired. */
export function activeMutes(mutes, now = Date.now()) {
  const out = {};
  for (const [k, v] of Object.entries(mutes && typeof mutes === 'object' ? mutes : {})) if (Number(v) > now) out[String(k).toLowerCase()] = Number(v);
  return out;
}
/** An approval is NEVER muted: approvals always announce. */
export const isMuted = (it, mutes, now = Date.now()) => !isApprovalItem(it) && Boolean(activeMutes(mutes, now)[fromOf(it).toLowerCase()]);
/** Decide which fresh arrivals print. `announced` is a Map(title -> { at, n }) kept for the window session and updated here. -> { print, collapsed, muted } */
export function announceFresh(fresh, announced, { mutes = {}, now = Date.now() } = {}) {
  const print = []; let collapsed = 0; let muted = 0;
  for (const it of fresh) {
    if (isMuted(it, mutes, now)) { muted++; continue; }
    const key = titleOf(it); const prev = announced.get(key);
    if (!isApprovalItem(it) && prev && now - prev.at < REPEAT_WINDOW_MS) { prev.n++; collapsed++; continue; }
    announced.set(key, { at: now, n: 1 }); print.push(it);
  }
  return { print, collapsed, muted };
}

/** The status-area line, or '' when nothing is unread: `📨 2 new · <newest title> (×3)`. Muted sources are left out of the count. */
export function inboxBarText(items, cols = 80, { mutes = {}, now = Date.now(), announced = null } = {}) {
  const un = unreadItems(items).filter((i) => !isMuted(i, mutes, now));
  if (!un.length) return '';
  const head = `📨 ${un.length} new · `;
  const burst = bursts(un).find((b) => b.items.includes(un[0])); // APPROVAL-BURST: a burst of one agent's same-tool approvals reads as one line
  if (burst) return head + clip(burstLine(burst).replace(/^📨 /, '').replace(/ · \/approvals$/, ''), Math.max(8, cols - 4 - [...head].length));
  const reps = Math.max(un.filter((i) => sameTitle(i, un[0])).length, announced?.get(titleOf(un[0]))?.n || 0);
  const tail = reps > 1 ? ` (×${reps})` : '';
  return head + whatLine(titleOf(un[0]), Math.max(8, cols - 4 - [...head].length - [...tail].length)) + tail;
}

/** Unread items not seen on an earlier poll. `seen` is a Set of ids; the first poll seeds it and announces nothing. */
export function arrivals(items, seen) {
  const un = unreadItems(items);
  const fresh = seen ? un.filter((i) => !seen.has(i.id)) : [];
  // Cumulative: a short or empty read (collector restarting) or an item rolling out of the polled page must not make it "new" on return.
  const ids = new Set(seen || []);
  for (const i of Array.isArray(items) ? items : []) if (i?.id) ids.add(i.id);
  return { fresh, ids };
}
export const SEEN_KEEP = 300;
/** The persisted seen ids for one org (profile settings `inboxSeenByOrg`), or null when none were saved. */
export const loadSeen = (settings, orgId) => { const v = settings?.inboxSeenByOrg?.[orgId || '_']; return Array.isArray(v) && v.length ? new Set(v) : null; };
/** The settings value with this org's seen ids (newest kept, capped) stored. */
export const withSeen = (settings, orgId, ids) => ({ ...(settings?.inboxSeenByOrg || {}), [orgId || '_']: [...ids].slice(-SEEN_KEEP) });
/** One arrival line; `n` is the item's own absolute /inbox number (0 only when it is not in the read at all; defaults to 1). */
export const arrivalLine = (it, n = 1) => `📨 ${whatLine(it.title || it.kind || 'untitled', 70)} · /inbox${n ? ` ${n}` : ''}`;

/** INBOX-PAGING (owner 2026-11-12): /inbox shows 10 at a time; item numbers are absolute (the Nth newest), on every page. */
export const INBOX_PAGE = 10;
/** The page an absolute item number is on. */
export const pageOfItem = (n, size = INBOX_PAGE) => Math.max(1, Math.ceil(Number(n) / size));
/** An item's absolute /inbox number in a newest-first list that starts at #1, or 0 when it is not in the list. */
export const numberOf = (list, it) => (Array.isArray(list) ? list.findIndex((x) => x && it && x.id === it.id) : -1) + 1;
/**
 * The paging footer: where this page sits and the exact command for the next one. Parts drop from the end (least useful
 * first) until the line fits `cols` (default 72): it never wraps. mode 'unread' counts unread items, not inbox positions.
 */
export function pagingLine({ mode = 'all', first, last, total = null, hasMore = null, page = 1, cols = 72 } = {}) {
  const more = total != null ? last < total : Boolean(hasMore);
  const of = total != null ? String(total) : `${last}${more ? '+' : ''}`;
  let parts;
  if (mode === 'unread') parts = [`unread ${first}-${last} of ${of}`, more ? '/inbox more for the next 10' : 'no more', '/inbox for all'];
  else if (more) parts = [`${first}-${last} of ${of}`, `/inbox more for ${last + 1}-${total != null ? Math.min(last + INBOX_PAGE, total) : last + INBOX_PAGE}`, '/inbox page N', '/inbox unread'];
  else parts = [`${first}-${last} of ${of}`, 'no more', ...(page > 1 ? ['/inbox for the newest'] : []), '/inbox unread'];
  const w = Math.max(20, Math.min(72, Number(cols) || 72));
  while (parts.length > 1 && [...parts.join(' · ')].length > w) parts.pop();
  return clip(parts.join(' · '), w);
}

export const fromOf = (it) => String(it.created_by_name || it.payload?.source || it.payload?.approval_context?.source_label || it.source || it.inbox_type || it.kind || 'system');
export function ageOf(v, now = Date.now()) {
  const t = ms(v); if (!t) return '?';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 90) return 'now';
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 129600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

/**
 * The latest 10 as a compact table; unread rows carry a dot. -> [{ text, tone }]
 * INBOX-PAGING: `rows` (one page) with `nums` (their absolute numbers) replaces the latest 10; `items` stays the basis
 * for the (×N) and unread counts. `paging` is the footer line from pagingLine(); `unreadMore` marks the count a floor.
 */
export function inboxTable(items, now = Date.now(), cols = 100, max = 10, mutes = {}, { rows: pageRows = null, nums = null, paging = '', unreadMore = false } = {}) {
  const rows = pageRows || newestFirst(items).slice(0, max);
  if (!rows.length) return [{ text: 'Your inbox is empty. (email is /mail)', tone: 'dim' }];
  const tw = Math.max(16, Math.min(60, cols - 40));
  const out = [{ text: `  ${pad('#', 3)}${pad('when', 6)}${pad('from', 14)}${pad('title', tw)} state`, tone: 'dim' }];
  rows.forEach((it, i) => {
    const un = isUnread(it); const mu = isMuted(it, mutes, now);
    const reps = un ? unreadItems(items).filter((x) => sameTitle(x, it)).length : 0;
    const title = titleOf(it); const shown = reps > 1 ? `${whatLine(title, Math.max(8, tw - 6))} (×${reps})` : whatLine(title, tw);
    out.push({ text: `${un ? '●' : ' '} ${pad(nums ? nums[i] : i + 1, 3)}${pad(ageOf(it.created_at ?? it.createdAt, now), 6)}${pad(fromOf(it), 14)}${pad(shown, tw)} ${un ? 'unread' : (it.status || 'read')}${mu ? ' (muted)' : ''}${shortRef(it.id) ? ` · ref ${shortRef(it.id)}` : ''}`, tone: un && !mu ? 'accent' : 'dim' });
  });
  const un = unreadItems(items).filter((i) => !isMuted(i, mutes, now)).length;
  if (paging) out.push({ text: paging, tone: 'dim' });
  out.push({ text: `${un}${unreadMore ? '+' : ''} unread · /inbox N reads · /inbox help`, tone: 'dim' }); // QUOXON-OUTPUT (owner 2026-11-20): one short line; the full grammar is /inbox help
  return out;
}

/** '5 6', '5-8', '1,3', '#2 4-5' -> sorted unique numbers, or null when any token is not a number or range. */
export function parseNumbers(text) {
  const toks = String(text || '').trim().split(/[\s,]+/).filter(Boolean);
  if (!toks.length) return null;
  const out = new Set();
  for (const t of toks) {
    const m = /^#?(\d+)(?:-#?(\d+))?$/.exec(t); if (!m) return null;
    const a = Number(m[1]), b = m[2] === undefined ? a : Number(m[2]);
    if (a < 1 || b < 1 || b - a > 200) return null;
    for (let k = Math.min(a, b); k <= Math.max(a, b); k++) out.add(k);
  }
  return [...out].sort((x, y) => x - y);
}
const one = (kind, ns) => (ns.length === 1 ? { kind, n: ns[0] } : { kind, ns });

/** Arg grammar: '' | more | page N | unread [page N] | N | N open|read | read N..|all | open N. Several numbers and ranges (5 6, 5-8) are fine for read. -> { kind, n? | ns? | all? } | { kind:'usage' } */
export function parseInbox(arg) {
  // The verb (first word, or last in "N verb" order) is read through the /inbox table (slash/subcommands.js), so the
  // menu and this grammar share one list of words: latest -> list, view -> show.
  const toks = String(arg || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (toks.length) toks[0] = subOf('inbox', toks[0]) ?? toks[0];
  if (toks.length > 1 && !subOf('inbox', toks[0])) toks[toks.length - 1] = subOf('inbox', toks[toks.length - 1]) ?? toks[toks.length - 1];
  const a = toks.join(' ');
  if (!a || a === 'list') return { kind: 'list' };
  if (a === 'mutes') return { kind: 'mutes' };
  if (a === 'help') return { kind: 'usage', help: true }; // QUOXON-OUTPUT: the /inbox table footer points here
  if (a === 'more') return { kind: 'more' };
  if (a === 'unread') return { kind: 'unreadList', page: 1 };
  let p = /^(unread\s+)?page\s+#?(\d+)$/.exec(a);
  if (p) return Number(p[2]) >= 1 ? (p[1] ? { kind: 'unreadList', page: Number(p[2]) } : { kind: 'list', page: Number(p[2]) }) : { kind: 'usage' };
  if (/^(unread\s+)?page\b/.test(a)) return { kind: 'usage' };
  let m = /^(mute|unmute)\s+(\S+)(?:\s+(\S+))?$/.exec(a);
  if (m) {
    if (m[1] === 'unmute') return m[3] ? { kind: 'usage' } : { kind: 'unmute', source: m[2] };
    const dur = m[3] === undefined ? MUTE_DEFAULT_MS : muteDuration(m[3]);
    return dur ? { kind: 'mute', source: m[2], ms: dur } : { kind: 'usage' };
  }
  m = /^(?:show\s+)?#?(\d+)$/.exec(a); if (m) return { kind: 'show', n: Number(m[1]) };
  m = /^(open|read|unread)\s+(.+)$/.exec(a);
  if (m) {
    if ((m[1] === 'read' || m[1] === 'unread') && m[2] === 'all') return { kind: m[1], all: true };
    const ns = parseNumbers(m[2]); if (!ns) return { kind: 'usage' };
    if (m[1] === 'open') return ns.length === 1 ? { kind: 'open', n: ns[0] } : { kind: 'usage' };
    return one(m[1], ns);
  }
  m = /^(.+?)\s+(open|read|unread|show)$/.exec(a); // word order: /inbox 1 open, /inbox 5-8 read, /inbox 1 show
  if (m) {
    const ns = parseNumbers(m[1]); if (!ns) return { kind: 'usage' };
    if (m[2] === 'open') return ns.length === 1 ? { kind: 'open', n: ns[0] } : { kind: 'usage' };
    if (m[2] === 'show') return ns.length === 1 ? { kind: 'show', n: ns[0] } : { kind: 'usage' };
    return one(m[2], ns);
  }
  return { kind: 'usage' };
}
export const INBOX_USAGE = 'Usage: /inbox (the newest 10) | /inbox more (the next 10) | /inbox page N | /inbox unread [page N] | /inbox N or /inbox show N or /inbox N show (the whole item) | /inbox read N|N-M|all (marks read, does not show) | /inbox unread N|N-M|all (undo a read) | /inbox open N (an approval goes to /approvals; shows any other item) | /inbox mute <from> [1h|8h|1d] | /inbox unmute <from> | /inbox mutes (email is /mail)';

/** The first non-empty string among the item's own body fields and the payload's (body_md is the stored column every task/info item uses). */
const bodyOf = (it) => {
  const p = it.payload || {};
  for (const v of [it.body_md, it.body, it.message, p.body_md, p.body, p.body_text, p.text, p.message, p.summary, p.description]) if (typeof v === 'string' && v.trim()) return v;
  return '';
};
/** One item in full: sender, subject, the whole body (every line, nothing cut), then the actions that apply. `n` is its /inbox number. -> [{ text, tone }] */
export function inboxDetail(it, now = Date.now(), n = 0) {
  const p = it.payload || {};
  const body = bodyOf(it);
  const subject = p.subject || p.email_subject || '';
  const out = [{ text: `${it.title || it.kind || 'untitled'}`, tone: 'accent' },
    { text: `from ${p.from || p.sender || p.from_email || fromOf(it)} · ${ageOf(it.created_at ?? it.createdAt, now)} ago · ${it.kind || 'item'} · ${it.priority || 'normal'} · ${it.status || '?'}${shortRef(it.id) ? ` · ref ${shortRef(it.id)}` : ''}`, tone: 'dim' }];
  if (subject && subject !== it.title) out.push({ text: `subject: ${subject}`, tone: 'dim' });
  if (body) for (const l of String(body).split('\n')) out.push({ text: l, tone: 'text' });
  else out.push({ text: '(no body: this item carries only a title)', tone: 'dim' });
  if (it.dashboard_url) out.push({ text: it.dashboard_url, tone: 'dim' });
  const at = n ? ` ${n}` : ' N';
  out.push({ text: `actions: /inbox unread${at} (keep it unread) · /inbox read${at} · /inbox${isApprovalItem(it) ? ` open${at} (decide it in /approvals)` : ''}`, tone: 'dim' });
  return out;
}
/** Approval-type items route to /approvals (the existing view). */
export const isApprovalItem = (it) => String(it.kind || '').toLowerCase() === 'approval' || Boolean(it.payload?.approval_context) || it.payload?.type === 'decision';

/** /inbox mutes -> [{ text, tone }] with each expiry. */
export function mutesLines(mutes, now = Date.now()) {
  const act = Object.entries(activeMutes(mutes, now));
  if (!act.length) return [{ text: 'No sources muted. /inbox mute <from> [1h|8h|1d] (default 8h). Approvals are never muted.', tone: 'dim' }];
  const left = (v) => { const m = Math.ceil((v - now) / 60000); return m < 90 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`; };
  return act.map(([k, v]) => ({ text: `${k} muted until ${new Date(v).toISOString().slice(0, 16).replace('T', ' ')} UTC (${left(v)} left)`, tone: 'dim' }));
}
