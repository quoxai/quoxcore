// APPROVAL-WWWH (owner 2026-10-16 "why? what command for 17 hosts! insufficient info to authorise. who?? what? why???"):
// the four facts an approver needs, read from the item and nothing else: WHAT (the exact command or tool input), WHERE
// (host count and names), WHO (the delegation chain and the human it acts for) and WHY (reason, the user's own words,
// when). Pure, so the card, the /approvals row and /approvals N detail cannot drift apart.

import { startsBackgroundWork } from './backgroundWork.js';

export const CMD_CARD_MAX = 400;
/** Server text can arrive HTML-escaped ("2&gt;/dev/null"); decode for display. Never renders HTML. */
const dec = (t) => (typeof t === 'string' ? t.replace(/&(amp|lt|gt|quot|apos|#39|#x27);/gi, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'" })[e.toLowerCase()]) : t);
const str = (v) => (typeof v === 'string' ? v : v == null ? '' : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());

/** Text cut at `max` with a visible, honest tail. `n` is the /approvals number when known. */
export function clipVisible(text, max, n = null) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)} (+${s.length - max} chars, /approvals ${n ?? 'N'} detail for full)`;
}

/**
 * TUI-POLISH (owner 2026-11-12): tool input as the approver reads it. An object is one `key: value` row per field, string
 * values exactly as given (a multi-line script keeps its lines, indented under its key so no line of a value can pass for
 * a key), anything else as JSON. A string is itself; anything else is JSON.
 */
function inputText(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return str(a);
  const out = [];
  for (const [k, v] of Object.entries(a)) {
    if (typeof v === 'string' && /\r?\n/.test(v)) out.push(`${k}:`, ...v.split(/\r?\n/).map((l) => `  ${l}`));
    else out.push(`${k}: ${typeof v === 'string' ? v : str(v)}`);
  }
  return out.length ? out.join('\n') : str(a);
}

/** Every string in a (bounded-depth) input value HTML-decoded, structure unchanged. */
function decDeep(v, depth = 0) {
  if (typeof v === 'string') return dec(v);
  if (v == null || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => decDeep(x, depth + 1));
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decDeep(x, depth + 1)]));
}

/** The exact command or tool input, verbatim: method.command, else the reach request, else args. */
export function commandOf(it) {
  const p = it?.payload || {}; const c = p.approval_context || {}; const m = c.method || {};
  // quox#2263 follow-up: method.command is the whole stored command (newlines kept); past the collector's storage cap it says
  // command_truncated + command_length, carried here so the card never presents a capped text as the whole command.
  if (typeof m.command === 'string' && m.command) return { text: dec(m.command), kind: 'command', ...(m.command_truncated === true ? { truncated: true, length: Number(m.command_length) || null } : {}) };
  const rq = (p.reach?.requests || []).find(r => r && r.kind === 'command' && typeof r.id === 'string' && r.id);
  if (rq) return { text: dec(rq.id), kind: 'command' };
  // quox#2263: a command carried beside the method (where describeInboxItem also reads it) is shown whole too, never only as the clipped target
  const other = [c.command, p.command].find(v => typeof v === 'string' && v) || [m.argv, c.argv, p.argv].find(v => Array.isArray(v) && v.length);
  if (other) return { text: dec(Array.isArray(other) ? other.join(' ') : other), kind: 'command' };
  const a = m.args ?? c.args ?? p.args ?? null;
  // QUOXON-RENDER: an object input also rides as `fields` (strings HTML-decoded) so the card can draw labelled fields
  if (a != null && a !== '') return { text: dec(inputText(a)), kind: 'input', ...(a && typeof a === 'object' ? { fields: decDeep(a) } : {}) };
  return null;
}

/** Hosts (or other comma-separated targets) with the count. The full target string wins over the clipped what.target. */
export function hostsOf(it) {
  const p = it?.payload || {}; const c = p.approval_context || {};
  const raw = [c.method?.target, c.target, p.targetId, p.what?.target].find(v => typeof v === 'string' && v.trim() && !v.trim().endsWith('…')) || p.what?.target || '';
  const list = String(raw).split(',').map(x => x.trim()).filter(Boolean);
  return { list, count: list.length };
}

/** "17 hosts: a, b, c (+14 more, /approvals N detail for all)". `all` lists every name. */
export function whereText(it, { all = false, first = 3, n = null } = {}) {
  const { list, count } = hostsOf(it);
  if (!count) return null;
  if (count === 1) return list[0];
  const tool = String(it?.payload?.toolName || it?.payload?.approval_context?.method?.tool || '');
  const w = /ssh|exec|host|shell/i.test(tool) ? 'hosts' : 'targets';
  if (all) return `${count} ${w}: ${list.join(', ')}`;
  const shown = list.slice(0, first).join(', ');
  return count > first ? `${count} ${w}: ${shown} (+${count - first} more, /approvals ${n ?? 'N'} detail for all)` : `${count} ${w}: ${shown}`;
}

/** Read-only or write, only as the server classified it. Null when it did not say. */
export function accessOf(it) {
  const c = it?.payload?.approval_context || {};
  const k = c.method?.access || c.access;
  if (k === 'read_only' || k === 'read') return 'read-only';
  if (k === 'write') return 'write';
  const lab = String(c.why_approval?.label || '');
  if (/not on the read-only allowlist/i.test(lab)) return 'NOT read-only: not on the read-only allowlist, so it may change things';
  return null;
}

/** WHO: "QUOX → SENTINEL (session claude in app) for Adam DEV SERVER". */
export function whoText(it) {
  const c = it?.payload?.approval_context || {}; const rb = c.requested_by || {}; const ob = c.on_behalf_of || {};
  const chain = Array.isArray(rb.delegation_chain) && rb.delegation_chain.length ? rb.delegation_chain.join(' → ') : (rb.agent_label || c.source_label || null);
  const caller = rb.caller?.name || rb.session_label || null;
  const via = [caller && `via ${rb.caller?.kind === 'session' || rb.session_label ? 'session ' : ''}${caller}`, rb.surface_label && `${rb.surface_label}`, rb.profile && `profile ${rb.profile}`].filter(Boolean).join(', ');
  const forWhom = ob.user_name || ob.user_id || null;
  const head = [chain, via && `(${via})`].filter(Boolean).join(' ');
  if (!head && !forWhom) return null;
  return `${head || 'unknown requester'}${forWhom ? ` acting for ${forWhom}` : ''}`;
}

/** WHY: the reason text (marked inferred when the caller did not state it). */
export function whyText(it) {
  const c = it?.payload?.approval_context || {}; const r = c.reason;
  if (r && typeof r === 'object') return r.text ? `${dec(r.text)}${r.source === 'inferred' ? ' (inferred, not stated by the caller)' : ''}` : null;
  return dec(r || it?.payload?.reason || null);
}

/** The user's own words that started this, when the server kept them. */
export const excerptOf = (it) => dec(it?.payload?.approval_context?.on_behalf_of?.request_excerpt) || null;

/** The user's full ask when the server kept it (request_full), else the 300-char excerpt. */
const fullAskOf = (it) => dec(it?.payload?.approval_context?.on_behalf_of?.request_full) || excerptOf(it);

export const ASKED_BUDGET = 300;
const VERBS = [
  [/delet|remov|destroy|drop|purge|wipe/, /\b(delet|remov|destroy|drop|purge|wipe|clean\s?up|tear\s?down|get rid)/i],
  [/creat|build|add|new|make|install|register/, /\b(creat|build|add|make|set\s?up|install|register|new)/i],
  [/run|exec|ssh|shell|start|trigger|invoke/, /\b(run|exec|ssh|start|trigger|invoke|launch|restart)/i],
  [/updat|edit|modif|patch|chang|set|config/, /\b(updat|edit|modif|patch|chang|set|config|rename)/i],
  [/restart|reboot|stop|kill/, /\b(restart|reboot|stop|kill|shut)/i],
  [/send|post|publish|email|notify/, /\b(send|post|publish|email|notify)/i]
];
const STOP = new Set(['tool', 'the', 'and', 'for', 'get', 'list', 'with', 'true', 'false', 'null']);

/** The sentences (and ", then"/"and finally" clauses) of an ask, in order. */
function clausesOf(ask) {
  return ask.split(/(?<=[.!?])\s+|\n+/).flatMap(sn => sn.length > 160 ? sn.split(/,\s+(?=(?:and\s+)?(?:then|finally|after that|lastly)\b)/i) : [sn]).map(x => x.trim()).filter(Boolean);
}

/**
 * Long ask: opening sentence (clipped) plus the clause that best matches the tool's verb and object and any id/name in its
 * input, quoted in full. Null when the ask fits the budget. { text, none }: none = nothing in the ask matches the action.
 */
export function askedFor(it, budget = ASKED_BUDGET) {
  const ask = fullAskOf(it);
  if (!ask || ask.length <= budget) return null;
  const p = it?.payload || {}; const tool = String(p.toolName || p.approval_context?.method?.tool || '').toLowerCase();
  const input = commandOf(it)?.text || '';
  const parts = tool.split(/[^a-z0-9]+/).filter(w => w.length > 2);
  const verbRe = (VERBS.find(([t]) => parts.some(w => t.test(w))) || [])[1] || null;
  const objs = parts.filter(w => !STOP.has(w) && !VERBS.some(([t]) => t.test(w)));
  const ids = [...new Set((input.match(/[A-Za-z0-9][A-Za-z0-9_.:-]{3,}/g) || []).filter(t => /[\d_-]/.test(t) && !STOP.has(t.toLowerCase())))];
  const cl = clausesOf(ask);
  let best = -1; let bi = -1;
  cl.forEach((c, i) => {
    if (!verbRe || !verbRe.test(c)) return; // the action's own verb must be in the clause
    const lc = c.toLowerCase();
    const sc = 2 + objs.filter(o => lc.includes(o)).length + 3 * ids.filter(id => lc.includes(id.toLowerCase())).length;
    if (sc > best) { best = sc; bi = i; }
  });
  const open = `"${cl[0] || ask}"`; // NO-TRUNCATE: the person's own words, whole (the card wraps them)
  if (bi < 0) return { text: open, none: true };
  if (bi === 0) return { text: `"${cl[0]}" (the part that asks for this)`, none: false };
  return { text: `${open} … "${cl[bi]}" (the part that asks for this)`, none: false };
}

/**
 * quox#2263 follow-up: a command text that is itself cut (the collector clips method.command at its budget and ends it with
 * an ellipsis; the transcript and other clippers end with a [truncated] marker). Such a text is never the whole command.
 */
export const isCutText = (s) => typeof s === 'string' && /(?:\u2026|\[truncated(?: \d+ chars)?\])\s*$/.test(s);

/** One bag of the facts, for the card. */
export function approvalFacts(it, { n = null } = {}) {
  const cmd = commandOf(it);
  const af = askedFor(it);
  const when = it?.payload?.approval_context?.created_at || it?.created_at || it?.createdAt || null;
  return {
    // Only a command the server classed read-only may be clipped; anything else (write, or unclassified) is shown whole, so no part of it is hidden from the approver.
    // truncated: the text itself is a cut summary, so the card must never present it as the full command
    command: cmd ? { ...cmd, ...(isCutText(cmd.text) ? { truncated: true } : {}), shown: accessOf(it) === 'read-only' ? clipVisible(cmd.text, CMD_CARD_MAX, n) : cmd.text, ...(cmd.fields && accessOf(it) === 'read-only' ? { clipFields: true } : {}) } : null,
    background: Boolean(cmd && cmd.kind === 'command' && startsBackgroundWork(cmd.text)),
    where: whereText(it, { n }),
    hostList: hostsOf(it).list,
    who: whoText(it),
    why: whyText(it),
    asked: af ? af.text : excerptOf(it),
    askedNone: Boolean(af && af.none),
    askedRich: Boolean(af),
    when: when ? String(when).replace('T', ' ').slice(0, 16) + ' UTC' : null,
    access: accessOf(it)
  };
}
