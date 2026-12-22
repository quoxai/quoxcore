/**
 * SIGNAL /signal (SCOUT, 2026-12-13): QuoxSignal in the TUI, read only. Pure helpers; app.js owns the calls.
 * Same reads as the proven `quox signal` verbs (cli/lib/commands/signal.js), through the collector proxy
 * /api/v1/signal/*: stats, sources list, items list, items show (+ lenses), proposals (ideas) list. Nothing here writes.
 */
// VULCAN 2026-12-13: titles, authors, URLs and summaries are scraped from the internet and bang.out prints as is, so
// C0/C1 controls (ESC sequences: OSC-8 links, screen clears, title changes) and bidi overrides become a space first.
export const safe = (s) => String(s ?? '').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
const clip = (s, n) => { const t = safe(s).replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t; };
const pad = (s, n) => { const t = clip(s === null || s === undefined || s === '' ? '-' : s, n); return t + ' '.repeat(Math.max(0, n - [...t].length)); };

export const SIGNAL_STAGES = ['discovered', 'transcribed', 'analysed'];
export const SIGNAL_ITEMS_LIMIT = 10;
export const SIGNAL_LIST_MAX_AGE_MS = 15 * 60 * 1000;
export const SIGNAL_USAGE = 'Usage: /signal | /signal items [discovered|transcribed|analysed] | /signal ideas | /signal N (after an items list) | /signal help. Read only.';

/** '' | items [stage] | ideas | N | #N | help -> { kind:'overview' } | { kind:'items', stage? } | { kind:'ideas' } | { kind:'show', n } | { kind:'help' } | { kind:'usage' } */
export function parseSignal(arg) {
  const a = String(arg || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!a) return { kind: 'overview' };
  if (a === 'help' || a === '-h' || a === '--help' || a === '?') return { kind: 'help' };
  if (a === 'ideas') return { kind: 'ideas' };
  const it = /^items(?: (\S+))?$/.exec(a);
  if (it) {
    if (!it[1]) return { kind: 'items' };
    return SIGNAL_STAGES.includes(it[1]) ? { kind: 'items', stage: it[1] } : { kind: 'usage' };
  }
  const m = /^#?(\d+)$/.exec(a);
  if (m && Number(m[1]) >= 1) return { kind: 'show', n: Number(m[1]) };
  return { kind: 'usage' };
}

/** The same score words as `quox signal items list`. */
export function scoreOf(o) {
  if (!o || typeof o !== 'object') return '-';
  if (typeof o.score === 'number') return String(o.score);
  if (typeof o.relevant === 'boolean') return o.relevant ? 'relevant' : 'not relevant';
  return '-';
}

/** A failed read as one honest line. 403 licence = not licensed; 404/502/503 = no QuoxSignal reachable here. */
export function signalErrorLine(e, what, verb) {
  what = safe(what); verb = safe(verb);
  const status = e?.status;
  const msg = safe(e?.message || e || 'failed');
  if (e?.code === 'not_licensed' || (status === 403 && /licen[cs]|entitle/i.test(msg))) {
    return `QuoxSignal is not licensed for this org, so the read was refused (HTTP 403). An org owner or admin can check it with: quox setup license status`;
  }
  if (status === 404 || status === 502 || status === 503 || status === 504) {
    return `This Quox has no QuoxSignal service it can reach (HTTP ${status}), so ${what} could not be read. That does not mean it is empty. Check with: ${verb}`;
  }
  return `Could not read ${what} (${msg}${status ? `, HTTP ${status}` : ''}). That does not mean it is empty; try again or run: ${verb}`;
}

const n = (v) => (v === null || v === undefined ? '-' : v);

/** Bare /signal: the stats lines (as `quox signal stats`) then the followed sources, numbered (as `quox signal sources list`). */
export function overviewLines(stats, sources, cols = 100) {
  const it = (stats && stats.items) || {};
  const pr = (stats && stats.proposals) || {};
  const out = ['QuoxSignal',
    `Items: discovered ${n(it.discovered)} · transcribed ${n(it.transcribed)} · analysed ${n(it.analysed)} · dismissed ${n(it.dismissed)}`,
    `Ideas: pending ${n(pr.pending)} · approved ${n(pr.approved)} · rejected ${n(pr.rejected)} · handed off ${n(pr.handed_off)} · awaiting deepen ${n(pr.awaiting_deepen)} · awaiting discussion ${n(pr.awaiting_discussion)}`,
    ''];
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) out.push('QuoxSignal follows no sources for this org yet.');
  else {
    const lw = Math.max(12, Math.min(30, cols - 46));
    out.push(`Followed sources (${list.length}):`);
    out.push(`  ${pad('#', 4)}${pad('label', lw)} ${pad('platform', 10)} ${pad('health', 8)} last polled`);
    list.forEach((s, i) => out.push(`  ${pad(i + 1, 4)}${pad(s.label || s.url || s.id, lw)} ${pad(s.platform, 10)} ${pad(s.health, 8)} ${safe(s.last_polled || 'never')}`));
  }
  out.push('', '/signal items · /signal ideas · /signal help', 'Same reads: quox signal stats, quox signal sources list');
  return out;
}

/** /signal items: newest items numbered (stage, score, source, title), as `quox signal items list --limit 10`. */
export function itemsLines(items, { stage, cols = 100 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const verb = `quox signal items list --limit ${SIGNAL_ITEMS_LIMIT}${stage ? ` --stage ${stage}` : ''}`;
  if (!list.length) return [stage ? `No QuoxSignal items at stage ${stage}.` : 'No QuoxSignal items yet.', `Same read: ${verb}`];
  const tw = Math.max(16, cols - 54);
  const out = [`QuoxSignal items, newest first${stage ? ` (stage ${stage})` : ''}:`,
    `  ${pad('#', 4)}${pad('stage', 12)}${pad('score', 13)}${pad('source', 18)} title`];
  list.forEach((x, i) => out.push(`  ${pad(i + 1, 4)}${pad(x.stage, 12)}${pad(scoreOf(x.triage), 13)}${pad(x.source_label, 18)} ${clip(x.title || '-', tw)}`));
  out.push('', `/signal N opens one (1 to ${list.length})`, `Same read: ${verb}`);
  return out;
}

/** /signal ideas: the pending ideas, as `quox signal proposals list --status pending`. */
export function ideasLines(ideas, cols = 100) {
  const list = Array.isArray(ideas) ? ideas : [];
  const verb = 'quox signal proposals list --status pending';
  if (!list.length) return ['No pending QuoxSignal ideas.', `Same read: ${verb}`];
  const sw = Math.max(16, cols - 40);
  const out = [`Pending QuoxSignal ideas (${list.length}):`, `  ${pad('#', 4)}${pad('handoff', 10)}${pad('item', 22)} summary`];
  list.forEach((p, i) => out.push(`  ${pad(i + 1, 4)}${pad(p.handoff_state, 10)}${pad(p.item_id, 22)} ${clip(p.summary || '-', sw)}`));
  out.push('', `Read only here. Same read: ${verb}`, 'One in full: quox signal ideas show <id>');
  return out;
}

/** /signal N: one item and its lens scores, as `quox signal items show <id>`. */
export function itemDetailLines(item, lenses, n0 = 0) {
  const it = item || {};
  const out = [safe(it.title).trim() || '(untitled item)'];
  for (const k of ['id', 'source_label', 'platform', 'author', 'stage', 'published_at', 'url']) {
    if (it[k] !== undefined && it[k] !== null && it[k] !== '') out.push(`  ${k.padEnd(13)} ${safe(it[k])}`);
  }
  const t = it.triage;
  if (t) out.push(`  ${'triage'.padEnd(13)} ${scoreOf(t)}${Array.isArray(t.topics) && t.topics.length ? ` · ${safe(t.topics.join(', '))}` : ''}`);
  const ls = Array.isArray(lenses) ? lenses : [];
  if (!ls.length) out.push('No lens has scored this item yet.');
  else {
    out.push('Lens scores:');
    for (const l of ls) out.push(`  ${pad(l.lens_id, 22)} v${l.version ?? '?'}  ${pad(scoreOf(l.verdict), 12)} ${safe(l.provider || '-')}  ${safe(l.created_at || '')}`.trimEnd());
  }
  if (n0) out.push('', '/signal items for the list');
  out.push(`Same read: quox signal items show ${safe(it.id || '<id>')}`);
  return out;
}

// VULCAN 2026-12-13 follow-up: a /signal read that finishes after other output has printed is headed with the command it
// answers, so its lines never read as the answer to whatever printed in between.
export function signalLateLines(lines, label, late) {
  if (!late) return lines;
  return [`Late reply to ${safe(label).replace(/\s+/g, ' ').trim()} (other output printed while it was reading):`, ...lines];
}

// VULCAN 2026-12-21: late means a NEW line was printed after the read started. note.retext and slotmsg.settle rebuild the
// tail item in place (new object, same id), so compare ids, never object identity.
export function signalReplyLate(startTail, history) {
  const tail = history?.at?.(-1);
  return (startTail?.id ?? null) !== (tail?.id ?? null);
}

export function signalHelpLines() {
  return [
    '/signal               stats (items by stage, ideas by status) and the followed sources',
    '/signal items [stage] the newest 10 items, numbered; stage is discovered, transcribed or analysed',
    '/signal N             open item N from the last /signal items list (its lens scores)',
    '/signal ideas         the pending ideas drawn from items',
    '/signal help          this list',
    'Read only: following, unfollowing or deciding is never done here. The CLI verbs: quox signal stats | sources list | items list | items show <id> | ideas list.',
  ];
}
