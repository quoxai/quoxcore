/**
 * L0 command palette: the pure model behind the list that opens under the composer when a draft
 * starts with `/`. Built from the one REGISTRY (commands.js), so the palette, /help and dispatch can
 * never disagree. Only commands that can work here are bright; anything this session cannot run is
 * dim with the reason. Planned commands stay hidden unless typed exactly.
 */
import { REGISTRY, entryVisible } from '../commands.js';
import { useOf } from './useCounts.js';

export const PALETTE_MAX = 8;

/** The draft as a palette query: '/co' -> 'co'; null when the draft is not a bare command word. */
export function paletteQuery(draft) {
  const t = String(draft ?? '');
  if (!t.startsWith('/') || t.startsWith('//')) return null;
  if (/[\s]/.test(t)) return null; // args typed (or several lines): the palette steps aside
  return t.slice(1).toLowerCase();
}

const TRANSIENT = /not running|not reachable|unreachable|could not reach|cannot reach|connection (refused|reset)|timed? ?out|econn|enotfound|fetch failed|service unavailable|\b50[234]\b/i;
/** Does this capability reason read as a failed dynamic check rather than a standing fact about the command? */
export const transientReason = (r) => TRANSIENT.test(String(r || ''));

/**
 * Why a command cannot run in this session, or null. `api` is the session's server wrapper (a method
 * missing means this mode has no route for it); `caps` is GET /api/v1/capabilities when the server has
 * it ({ id: { available, reason } }), else null; `blocked` is the not-signed-in message.
 */
export function unavailableReason(entry, { api = {}, caps = null, blocked = null } = {}) {
  const cap = caps ? caps[entry.cap || entry.id] : null;
  // A reason that is really a failed probe ("Auth service not running or not reachable...") is an error string, not a
  // property of the command: it never becomes the palette note. The row keeps its static description; running the
  // command reports the real failure.
  if (cap && cap.available === false && !transientReason(cap.reason)) return cap.reason || 'not available on this server';
  for (const m of entry.needs || []) if (typeof api[m] !== 'function') return 'not available in this mode';
  if (blocked && entry.server) return '(sign in)';
  return null;
}

/**
 * GET /api/v1/capabilities as api.capabilities() returns it ({ ok, capabilities:[{ id, availability, reason, setup }] })
 * -> { id: { available, reason } }, or null when the server has no contract. Only `installed` runs.
 */
export function capabilityMap(res) {
  if (!res || res.ok !== true || !Array.isArray(res.capabilities)) return null;
  const label = { requires_setup: 'needs setup', unavailable: 'unavailable on this server', planned: 'planned, not built yet' };
  return Object.fromEntries(res.capabilities.filter(c => c && c.id).map(c => {
    const available = c.availability === 'installed';
    return [c.id, { available, reason: available ? null : (c.reason || label[c.availability] || 'not available on this server'), setup: c.setup || null }];
  }));
}

/** All palette rows for this session, registry order. */
export function paletteItems(ctx = {}, registry = REGISTRY) {
  return registry.filter(e => e.kind === 'command' && entryVisible(e)).map(e => ({
    id: e.id,
    name: '/' + e.id,
    usage: e.usage,
    desc: e.short || e.desc, // the palette row is short (commandShort.js); the long wording is searched and shown by /help
    longDesc: e.desc,
    aliases: (e.aliases || []).map(a => '/' + a),
    planned: e.status === 'planned',
    disabled: e.status === 'planned' ? 'planned, not built yet' : unavailableReason(e, ctx)
  }));
}

/** Subsequence score of q in s (lower is better), or null when q is not a subsequence. */
export function fuzzy(q, s) {
  q = String(q).toLowerCase(); s = String(s).toLowerCase();
  if (!q) return 0;
  if (s.startsWith(q)) return 0;
  const at = s.indexOf(q);
  if (at >= 0) return 10 + at;
  let i = 0, gaps = 0, last = -1;
  for (let j = 0; j < s.length && i < q.length; j++) {
    if (s[j] === q[i]) { if (last >= 0) gaps += j - last - 1; last = j; i++; }
  }
  return i === q.length ? 100 + gaps : null;
}

/**
 * Filter + rank. Planned rows appear only on an exact name or alias match. Every name that starts with the query ranks
 * above every alias, substring, description or fuzzy match (owner 2026-11-11: "/y" must show the /y... commands first);
 * within those prefix matches, `uses` (slash/useCounts.js, this profile's run counts) puts the most-used first, then
 * alphabetical. A bare "/" keeps the curated registry order.
 */
export function filterPalette(items, query, { uses = null } = {}) {
  const q = String(query ?? '').toLowerCase();
  const exact = (it) => it.id === q || it.aliases.includes('/' + q);
  const wordStart = (text) => q.length >= 2 && new RegExp('(^|[^a-z0-9])' + q.replace(/[^a-z0-9]/g, '\\$&')).test(String(text).toLowerCase());
  const scored = [];
  items.forEach((it, idx) => {
    if (it.planned && !exact(it)) return;
    // Rank: exact, prefix of the name, prefix of an alias, inside a name, a word in the description at a word start,
    // then fuzzy subsequence, then any other mention in the description.
    let best = null;
    const long = it.longDesc || it.desc;
    const nameSc = fuzzy(q, it.id);
    if (nameSc === 0) best = 0;
    else if (it.aliases.some(a => a.slice(1).toLowerCase().startsWith(q))) best = 1;
    else if (nameSc != null && nameSc < 100) best = nameSc; // a substring of the name (10 + position)
    else {
      for (const a of it.aliases) { const sc = fuzzy(q, a.slice(1)); if (sc != null && sc < 100 && (best == null || sc < best)) best = sc; }
      if (best == null && wordStart(long)) best = 60;
      if (best == null) { // fuzzy subsequence of the name or an alias
        for (const n of [it.id, ...it.aliases.map(a => a.slice(1))]) { const sc = fuzzy(q, n); if (sc != null && (best == null || sc < best)) best = sc; }
      }
      if (best == null && q.length >= 3 && long.toLowerCase().includes(q)) best = 500;
    }
    if (best == null) return;
    if (exact(it)) best = -1;
    if (it.disabled) best += best >= 10 ? 1000 : 0.5; // a non-prefix match on an unavailable command ranks below every working match; a prefix keeps its place on a tie
    scored.push({ it, best, idx });
  });
  const prefixTie = (a, b) => q && a.best === b.best && (a.best === 0 || a.best === 0.5);
  return scored.sort((a, b) => a.best - b.best
    || (prefixTie(a, b) ? (useOf(uses, b.it.id) - useOf(uses, a.it.id) || (a.it.id < b.it.id ? -1 : a.it.id > b.it.id ? 1 : 0)) : 0)
    || a.idx - b.idx).map(x => x.it);
}

/**
 * A match too loose to pre-highlight: not a prefix of the name or an alias, and not a description word that starts
 * with a 2+ letter query. "/y" -> /hyperion (a letter inside the name) is weak; "/one" -> /approvals ("one at a time")
 * is not. A weak top row is shown without the marker until the user moves the selection.
 */
const isSubsequence = (q, s) => { let i = 0; for (const ch of s) if (ch === q[i]) i++; return i === q.length; };

export function weakMatch(query, it) {
  const q = String(query ?? '').toLowerCase();
  if (!q || !it) return false;
  if ([it.id, ...(it.aliases || []).map(a => a.slice(1))].some(n => String(n).toLowerCase().startsWith(q))) return false;
  // A 3+ letter abbreviation of the name ("/aprvl" -> /approvals) is deliberate, not a stray letter inside it.
  if (q.length >= 3 && isSubsequence(q, String(it.id).toLowerCase())) return false;
  const long = String(it.longDesc || it.desc || '').toLowerCase();
  return !(q.length >= 2 && new RegExp('(^|[^a-z0-9])' + q.replace(/[^a-z0-9]/g, '\\$&')).test(long));
}

/** Bulk or destructive commands: never offered (so never pre-highlighted) by a loose query (owner 2026-10-26: Enter on "/" approved everything). */
export const GUARDED_IDS = new Set(['yestoall', 'approve', 'deny']);

/**
 * Drops GUARDED_IDS rows unless the query is an exact name, or a 3+ letter prefix of the name that no unguarded command
 * shares. So they are reachable only by typing enough of the name to make them the unique match.
 */
export function guardBulk(list, query) {
  const q = String(query ?? '').toLowerCase();
  const names = (it) => [it.id, ...it.aliases.map(a => a.slice(1))].map(n => n.toLowerCase());
  const shared = list.some(o => !GUARDED_IDS.has(o.id) && names(o).some(n => q && n.startsWith(q)));
  return list.filter(it => !GUARDED_IDS.has(it.id) || names(it).includes(q) || (q.length >= 3 && !shared && names(it).some(n => n.startsWith(q))));
}

/**
 * The guarded commands a loose query hid, so the palette can say why they are missing instead of leaving a weak
 * fuzzy hit on top (owner 2026-11-05: "/y" showed /hyperion). Only names that START with the query count, and only
 * for a non-empty query (a bare "/" stays quiet). `reach` is the shortest input that makes it the unique match.
 * These are notes, never rows: the guard still decides what can be selected.
 */
export function guardedHints(items, query) {
  const q = String(query ?? '').toLowerCase();
  if (!q) return [];
  const shown = (p) => guardBulk(filterPalette(items, p), p).map(i => i.id);
  const now = shown(q);
  const out = [];
  for (const it of items) {
    if (!GUARDED_IDS.has(it.id) || it.planned || now.includes(it.id) || !it.id.startsWith(q)) continue;
    let reach = it.name;
    for (let n = Math.max(3, q.length + 1); n < it.id.length; n++) {
      const p = it.id.slice(0, n);
      if (shown(p).includes(it.id)) { reach = '/' + p; break; }
    }
    out.push({ name: it.name, reach });
  }
  return out;
}

/** What Tab puts in the draft: the name, plus a space when the command takes arguments. */
export function completion(item) {
  const takesArgs = /^\S+\s+\S/.test(String(item.usage).trim());
  return item.name + (takesArgs ? ' ' : '');
}

/** View rows for the palette: a window of PALETTE_MAX around the selection. */
export function paletteView(rows, sel, max = PALETTE_MAX) {
  if (!rows.length) return { rows: [], sel: 0, more: 0, empty: true };
  const s = Math.max(0, Math.min(sel, rows.length - 1));
  const start = Math.max(0, Math.min(s - max + 1, rows.length - max));
  const win = rows.slice(Math.max(0, start), Math.max(0, start) + max);
  return { rows: win, sel: s - Math.max(0, start), more: rows.length - win.length, empty: false };
}
