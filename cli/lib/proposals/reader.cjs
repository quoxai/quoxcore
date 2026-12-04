'use strict';
/**
 * QINTEL (owner, 2026-11-24 and 2026-11-27): the people-first reader for QuoxProposals, in ONE place.
 *
 * `quox proposals list` (cli/lib/commands/proposals.js) prints these lines, and the chat tools proposals_list /
 * proposals_show / proposals_receipts (services/collector/lib/proposalsReadTools.js) return the same fields and the
 * same reader_summary, so a chat answer reads exactly like the CLI list. Pure functions only: no I/O, no Quox imports.
 * CommonJS so the ESM CLI (createRequire) and the CommonJS collector load the same file; it lives in the CLI's lib
 * because the CLI ships to npm on its own (only bin/, lib/ and vendor/ are packaged). The collector image has the CLI
 * at /opt/quox-cli, the source tree at cli/.
 */

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

// The short handle a person types instead of a whole prp_ id. It is a unique prefix of the id after prp_ (like a git
// short sha), never a list position: a position can point at a different proposal by the time someone acts.
const ID_PREFIX = 'prp_';
const HANDLE_MIN = 7;
const HANDLE_FLOOR = 4;
const idBody = (id) => (String(id).startsWith(ID_PREFIX) ? String(id).slice(ID_PREFIX.length) : String(id));

/** The shortest prefix (HANDLE_MIN or more) of each id's body that no other listed id shares. */
function shortHandles(ids) {
  const bodies = ids.map(idBody);
  const out = new Map();
  bodies.forEach((b, i) => {
    let n = Math.min(HANDLE_MIN, b.length);
    while (n < b.length && bodies.some((o, j) => j !== i && o.startsWith(b.slice(0, n)))) n++;
    out.set(ids[i], b.slice(0, n));
  });
  return out;
}

const OPEN_STATES = ['pending', 'deferred', 'changes_requested'];
const stateOf = (r) => r.effective_state || r.state || 'pending';
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dayText(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '';
  const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  const hh = d.getUTCHours(); const mm = d.getUTCMinutes();
  return hh || mm ? `${day}, ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} UTC` : day;
}

/** Word-wrap to width with the given indent; a word longer than a line is split, never allowed to overflow. */
function wrap(text, width, indent) {
  const room = Math.max(10, width - indent.length);
  const lines = [];
  let line = '';
  for (let w of String(text).replace(/\s+/g, ' ').trim().split(' ')) {
    while (w.length > room) {
      if (line) { lines.push(line); line = ''; }
      lines.push(w.slice(0, room)); w = w.slice(room);
    }
    if (!w) continue;
    if (!line) line = w;
    else if (line.length + 1 + w.length <= room) line += ` ${w}`;
    else { lines.push(line); line = w; }
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l);
}

/** The server cuts a long summary at a character; shorten it at a word instead. */
function sentenceOf(r) {
  let s = str(r.summary);
  if (!s || s === str(r.title)) return '';
  if (s.endsWith('…')) {
    const body = s.slice(0, -1);
    const sp = body.lastIndexOf(' ');
    s = `${(sp > 0 ? body.slice(0, sp) : body).replace(/[\s,;:·]+$/, '')}…`;
  }
  return s;
}

/** Where a proposal came from, in words, from what a list row carries. */
function sourceWords(r) {
  const c = r.content && typeof r.content === 'object' ? r.content : null;
  const sig = c && c.signal && typeof c.signal === 'object' ? c.signal : null;
  const url = (sig && str(sig.url)) || (c && (str(c.url) || str(c.source_url))) || '';
  const who = sig && (str(sig.author) || str(sig.channel));
  if (url || who) {
    let host = '';
    try { host = url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch { host = ''; }
    const video = /(^|\.)youtube\.com$|^youtu\.be$|(^|\.)vimeo\.com$|(^|\.)tiktok\.com$/.test(host);
    if (who) return `From ${/^[aeiou]/i.test(who) ? 'an' : 'a'} ${who} ${video ? 'video' : 'post'}`;
    if (host) return video ? 'From a video' : `From ${host}`;
  }
  const k = str(r.producer_key);
  if (k.startsWith('quoxseo:rec:')) return 'From a QuoxSEO recommendation';
  if (k.startsWith('quoxseo:issue:')) return 'From a QuoxSEO crawl issue';
  if (k.startsWith('mined:')) return 'Mined from a signal';
  const src = Array.isArray(r.sources) && r.sources[0] ? (r.sources[0].source_type || r.sources[0].type) : '';
  if (src === 'finding') return 'From a finding';
  if (src === 'opportunity') return 'From an opportunity';
  const kind = str(r.created_by_kind);
  if (kind === 'agent') return 'Drafted by an agent';
  if (kind === 'user' || kind === 'human') return 'Added by a person';
  if (kind === 'service') return 'Made by a Quox service';
  return 'Where it came from is not recorded';
}

const RISK_WORDS = {
  low: 'Low risk.',
  medium: 'Medium risk.',
  high: 'High risk: approving asks for your PIN.',
  critical: 'Critical risk: approving asks for your PIN.',
};
const DONE_WORDS = { approved: 'Approved.', rejected: 'Rejected.', superseded: 'Replaced by a newer proposal.', expired: 'Expired: it can no longer be decided.' };
const PENDING_WORDS = 'Pending: waiting for a decision.';

/** The risk in words, as the list prints it. */
function riskWords(r) {
  return RISK_WORDS[r.risk] || (r.risk ? `Risk: ${r.risk}.` : 'Risk not stated.');
}

/** The state facts the list prints for a proposal, in order (empty for a plain pending one). */
function stateFacts(r) {
  const st = stateOf(r);
  const facts = [];
  if (DONE_WORDS[st]) facts.push(DONE_WORDS[st]);
  if (st === 'deferred') facts.push(r.deferred_until ? `You deferred it until ${dayText(r.deferred_until)}.` : 'Deferred.');
  if (st === 'changes_requested') facts.push('Changes were asked for, waiting on a new revision (changes_requested).');
  if (r.assigned_to) facts.push(`Handed to ${r.assigned_to} to decide.`);
  return facts;
}

/** The state in words: the list's facts, or that it is pending and waiting for a decision. */
function stateWords(r) {
  const facts = stateFacts(r);
  if (stateOf(r) === 'pending') facts.unshift(PENDING_WORDS);
  return facts.join(' ');
}

const DECIDABLE = ['pending', 'deferred'];
/** What a person can do with one listed proposal, in words (each is a quox proposals leaf, or a decide verb). */
function actionWords(st) {
  return DECIDABLE.includes(st) ? 'approve · reject · defer · open · link' : 'open · link';
}

// QINTEL (owner 2026-11-27): in the CLI and TUI each listed proposal carries its list NUMBER (n). A number is a
// separate pick from the handle: the CLI resolves it only through the snapshot of the list the person was just shown.
// With no n (chat, 2026-11-28: chat keeps no saved list, so a number there would be a false instruction) the title
// starts at two spaces and the body keeps the same five-space indent, so the wrap is the numbered list's, minus "N. ".
const UNNUMBERED_BODY = '     ';
function proposalBlock(r, handle, width, n) {
  const st = stateOf(r);
  const numbered = n !== undefined && n !== null;
  const lead = numbered ? `  ${n}. ` : '  ';
  const body = numbered ? ' '.repeat(lead.length) : UNNUMBERED_BODY;
  const title = wrap(str(r.title) || '(no title)', width, body);
  title[0] = lead + title[0].slice(body.length);
  const lines = [...title];
  const why = sentenceOf(r);
  if (why) lines.push(...wrap(why, width, body));
  const facts = stateFacts(r); // the source is the group heading right above, said once (never repeated per item)
  facts.push(riskWords(r));
  if (r.expires_at && OPEN_STATES.includes(st)) facts.push(`Decide by ${dayText(r.expires_at)}.`);
  lines.push(...wrap(facts.join(' '), width, body));
  lines.push(...wrap(`Actions: ${actionWords(st)}   (handle ${handle})`, width, body));
  lines.push(...wrap(`Read it: quox proposals show ${handle}`, width, body));
  if (DECIDABLE.includes(st)) {
    lines.push(...wrap(`Approve: quox proposals decide ${handle} --approve --rev ${r.current_revision} --round ${r.current_round}`, width, body));
  }
  return lines;
}

/** The proposals a reader list shows, grouped by source in the order it shows them. */
function shownGroups(rows, state) {
  const shown = state ? rows : rows.filter((r) => OPEN_STATES.includes(stateOf(r)));
  const groups = new Map();
  for (const r of shown) {
    const k = sourceWords(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return groups;
}

/**
 * QINTEL (owner 2026-11-27): the numbered items of the reader list, exactly as numbered on screen:
 * [{ n, id, rev, round, handle, row }]. The CLI keeps these as the last-list snapshot; the TUI keeps them in memory.
 */
function readerListItems(rows, { state } = {}) {
  const handles = shortHandles(rows.map((r) => r.id));
  const out = [];
  for (const list of shownGroups(rows, state).values()) {
    for (const r of list) out.push({ n: out.length + 1, id: r.id, rev: r.current_revision, round: r.current_round, handle: handles.get(r.id), row: r });
  }
  return out;
}

/**
 * The lines of the reader list, wrapped to width: heading, groups by source, one block per proposal, what is not
 * shown. One formatter for the CLI list, the Quox TUI's /proposals and the chat reader_summary. numbered: true (the
 * CLI and TUI, which keep a saved list) prefixes each block with its list number and adds the "By number" footer;
 * the default false (chat) prints neither, and every command in it takes the handle.
 */
function readerListLines(rows, { state, last, total, width = 80, numbered = false } = {}) {
  width = Math.max(40, Number(width) || 80);
  const handles = shortHandles(rows.map((r) => r.id));
  const waiting = rows.filter((r) => stateOf(r) === 'pending').length;
  const out = [];
  if (state) {
    const asked = state === 'changes_requested';
    if (!rows.length) out.push(asked ? 'No proposals with changes asked for.' : `No ${state} proposals.`);
    else out.push(asked ? `${plural(rows.length, 'proposal', 'proposals')} with changes asked for` : plural(rows.length, `${state} proposal`, `${state} proposals`));
  } else if (!rows.length) {
    out.push('No proposals yet.');
  } else {
    // The heading says both numbers in words: what is pending for you, and how many proposals there are in all.
    const all = Number.isInteger(total) && total >= rows.length ? total : rows.length;
    const head = waiting ? `${plural(waiting, 'pending proposal', 'pending proposals')} waiting for you` : 'No pending proposals waiting for you';
    out.push(all === waiting ? head : `${head} (${all} in all)`);
  }
  let n = 0;
  for (const [k, list] of shownGroups(rows, state)) {
    out.push('');
    out.push(...wrap(list.length > 1 ? `${k} (${list.length})` : k, width, ''));
    for (const r of list) { ++n; out.push(''); out.push(...proposalBlock(r, handles.get(r.id), width, numbered ? n : undefined)); }
  }
  if (n && numbered) {
    const ex = n > 1 ? 2 : 1;
    out.push('');
    out.push(...wrap(`By number, for 15 minutes after this list: quox proposals show ${ex}, quox proposals decide ${ex} --approve (or --reject, or --defer --until <time>), quox proposals link ${ex}. Then list again; a handle always works.`, width, '  '));
  }
  if (!state) {
    const done = {};
    for (const r of rows) if (!OPEN_STATES.includes(stateOf(r))) done[stateOf(r)] = (done[stateOf(r)] || 0) + 1;
    const parts = Object.entries(done).map(([s, c]) => `${c} ${s}`);
    if (parts.length) {
      out.push('');
      out.push(...wrap(`Not shown: ${parts.join(', ')}.`, width, ''));
      out.push(`See them: quox proposals list --state ${Object.keys(done)[0]}`);
    }
  }
  if (last && last.has_more === true) { out.push(''); out.push(...wrap(`Stopped after ${rows.length}: more remain on the server.`, width, '')); }
  return out;
}

/**
 * QINTEL (owner 2026-11-27): one proposal as the Quox TUI opens it from the numbered list: what it says (summary, why,
 * evidence, source, recommendation), its state, risk and decide-by in words, and its revision and round. Producer
 * text is printed, never acted on. -> lines, none wider than width.
 */
function readerItemLines(p, { n, handle, width = 80 } = {}) {
  width = Math.max(40, Number(width) || 80);
  const c = (p && p.content && typeof p.content === 'object' && !Array.isArray(p.content)) ? p.content : {};
  const st = stateOf(p || {});
  const out = [];
  out.push(...wrap(`Proposal ${n}${handle ? ` (handle ${handle})` : ''} · ${st.replace('_', ' ')} · revision ${p.current_revision}, round ${p.current_round}`, width, ''));
  out.push(...wrap(str(p.title) || '(no title)', width, '  '));
  const summary = str(c.summary) || sentenceOf(p);
  const why = str(c.why) || str(c.rationale);
  const evidence = Array.isArray(c.evidence) ? c.evidence.filter((e) => e && typeof e === 'object' && str(e.quote)) : [];
  const source = (c.signal && typeof c.signal === 'object' && str(c.signal.url)) || str(c.url) || str(c.source_url);
  const rec = typeof c.recommendation === 'string' ? str(c.recommendation)
    : (c.recommendation && typeof c.recommendation === 'object' ? str(c.recommendation.text) || str(c.recommendation.summary) : '');
  if (summary && summary !== str(p.title)) out.push(...wrap(`Summary: ${summary}`, width, '  '));
  if (why) out.push(...wrap(`Why: ${why}`, width, '  '));
  for (const e of evidence.slice(0, 3)) {
    const at = [str(String(e.t ?? '')), str(e.url)].filter(Boolean).join(' · ');
    out.push(...wrap(`Evidence: "${str(e.quote)}"${at ? ` (${at})` : ''}`, width, '  '));
  }
  if (evidence.length > 3) out.push(...wrap(`(${evidence.length - 3} more quotes: open it to read them all)`, width, '  '));
  if (source) out.push(...wrap(`Source: ${source}`, width, '  '));
  if (rec) out.push(...wrap(`Recommendation: ${rec}`, width, '  '));
  const facts = [`${sourceWords(p)}.`];
  if (DONE_WORDS[st]) facts.push(DONE_WORDS[st]);
  if (st === 'deferred') facts.push(p.deferred_until ? `You deferred it until ${dayText(p.deferred_until)}.` : 'Deferred.');
  if (st === 'changes_requested') facts.push('Changes were asked for, waiting on a new revision.');
  if (p.assigned_to) facts.push(`Handed to ${p.assigned_to} to decide.`);
  facts.push(RISK_WORDS[p.risk] || (p.risk ? `Risk: ${p.risk}.` : 'Risk not stated.'));
  if (p.expires_at && OPEN_STATES.includes(st)) facts.push(`Decide by ${dayText(p.expires_at)}.`);
  out.push(...wrap(facts.join(' '), width, '  '));
  return out;
}

/** Whether a proposal in this state can still be approved, rejected or deferred. */
const isDecidable = (p) => DECIDABLE.includes(stateOf(p || {}));
/** "28 Nov 2026, 09:00 UTC" for a time in ms. */
const dayWords = (ms) => dayText(ms);

/** The reader fields of one proposal: what chat leads with. Producer text (title, why, source) is returned raw here;
 * the collector fences it before it reaches a model. */
function readerFields(r, handle) {
  return {
    handle,
    title: str(r.title) || '(no title)',
    why: sentenceOf(r) || null,
    source_words: sourceWords(r),
    risk_words: riskWords(r),
    state_words: stateWords(r),
  };
}

module.exports = {
  ID_PREFIX, HANDLE_MIN, HANDLE_FLOOR, OPEN_STATES, RISK_WORDS, DONE_WORDS, PENDING_WORDS,
  idBody, shortHandles, stateOf, plural, dayText, wrap, sentenceOf, sourceWords, riskWords, stateFacts, stateWords,
  DECIDABLE, actionWords, proposalBlock, shownGroups, readerListItems, readerListLines, readerItemLines, isDecidable, dayWords,
  readerFields,
};
