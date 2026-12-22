/**
 * QUOXON conversation state reducer. Consumes BOTH the legacy /chat/stream
 * events (connected, thinking, chunk, done, error) and the v1 contract
 * (docs/QUOXON_EVENTS_v1.md): turn.*, text.delta, tool.*, approval.*, trace,
 * steer.accepted. Pure: no I/O, no clocks (time comes in on actions).
 *
 * Shape
 *   history  : settled items, rendered once via <Static>
 *   blocks   : the live turn's ordered blocks; a settled PREFIX is flushed to
 *              history (text followed by something, tools that finished)
 *   turn     : null | { id, status: running|interrupting, startedAt, stage, activity }
 */

import { eventLine } from '../core/announce.js';
import { isDestructive, isDestructiveTool, destructiveObject } from './destructive.js';
import { heldReason } from './bulkRisk.js';
import { approvalSentence } from './approvalSentence.js';
import { dividerStep } from './dividerAocl.js';
import { approvalFacts } from './approvalFacts.js';
import { planLines } from './planSteps.js';
import { isConsentError, consentErrorText } from './consent.js';
import { splitSettled } from './markdownSettle.js'; // not markdown.js: that loads React + Ink (QUOXON-LATENCY)
import { nextActivity, actionActivity } from './activity.js';
import { normUsage, turnTokens, fmtTokens, fmtCost } from './indicator.js';
import { isLayerTrace, normaliseSummary, summaryFromTraces, verdictNote } from './aocl.js';
import { toolResultText } from './toolError.js';
import { stripForeignAnsi } from './foreignText.js';

export const TOOL_STATUSES = ['ok', 'failed', 'denied', 'effect_unknown'];
export const APPROVAL_ARM_MS = 300;
export const KEY_REPEAT_MS = 400;
export const HELD_KEY_MS = 1500;

export const initialState = (over = {}) => ({
  history: [],
  blocks: [],
  asks: [],         // ASK-SETTLE: open y/N/c ask cards (live, never scrollback) until answered/expired/closed
  turn: null,
  ctx: { agent: null, model: null, provider: null, endpoint: null, hat: null, conversationId: null },
  pending: [],      // client-side queue (Tab)
  steering: [],     // steer messages not yet accepted
  lastTurnId: null, // the newest turn begun here: a card from an older turn is stale
  lastAocl: null,  // QUOXON-AOCL: the last turn's normalised aocl.summary (for /aocl)
  waiting: [],      // approvals raised by ANOTHER conversation/session: a notice only, never a focused card (answered via /approvals)
  approvals: [],    // approval cards waiting for a human, first is shown; survive the turn that raised them
  running: [],      // approved from this terminal, result arrives asynchronously (polled)
  inbox: [],        // last /approvals listing
  verbose: 'on',
  doneCalls: {},
  background: 0,
  notify: { approvals: null, error: null },
  seenInbox: {},    // inbox item ids already shown as a card (event or poll), so a poll never re-raises one
  mine: [],         // approvals the signed-in person raised: the server refuses their own yes, so never a y/n card (/withdraw takes one back)
  autoDrain: false,
  seq: 0,
  ...over
});

/**
 * The server mirrors every legacy `chunk` as a `text.delta` (chunk first). Per turn, text comes from
 * text.delta once the stream is known to be v1 (turn.started or any text.delta); legacy-only
 * streams keep using `chunk`. Returns { append, st } where st is { v1, lastChunk }.
 */
export function textGate(st, ev) {
  const g = st || { v1: false, lastChunk: null, acc: '' };
  const acc = g.acc || '';
  const add = (c) => (acc + c).slice(-200000);
  if (ev.type === 'turn.started') return { append: false, st: { ...g, v1: true } };
  if (ev.type === 'chunk') {
    const c = ev.content;
    if (!c) return { append: false, st: g };
    // RESTORE-TUI: on a v1 stream a chunk is skipped only when it mirrors text already shown (the full text so far,
    // or the delta it repeats). A chunk carrying NEW text is still answer text (it was dropped since dae720283).
    if (g.v1 && acc.endsWith(c)) return { append: false, st: g };
    return { append: true, st: { ...g, lastChunk: c, acc: add(c) } };
  }
  if (ev.type === 'text.delta') {
    const c = ev.content;
    const mirrored = g.lastChunk != null && g.lastChunk === c;
    const append = Boolean(c) && !mirrored;
    return { append, st: { v1: true, lastChunk: null, acc: append ? add(c) : acc } };
  }
  return { append: false, st: g };
}

const tms = (v) => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) ? t : null; };

/** A machine source key (`devsuite_pack_install:<host>:<pack>:<ver>`) is never shown as a requester: it names a human-readable origin instead. */
const SOURCE_KEY = /^[A-Za-z][\w.-]*(:[^:\s]+){2,}$/;
const SOURCE_NAMES = [[/^devsuite_/i, 'DevSuite (skill-pack sync)']];
export function humanRequester(v) {
  const t = String(v ?? '').trim(); if (!t || !SOURCE_KEY.test(t)) return t || null;
  const hit = SOURCE_NAMES.find(([re]) => re.test(t)); if (hit) return hit[1];
  const head = t.split(':')[0].replace(/[_-]+/g, ' ').trim();
  return head ? head.charAt(0).toUpperCase() + head.slice(1) : 'plugin or workflow';
}
const short = (v, n = 120) => { const t = typeof v === 'string' ? v : (v == null ? '' : JSON.stringify(v)); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const argText = (a) => a && typeof a === 'object' && !Array.isArray(a) && (a.argv || a.command) ? argText(a.argv ?? a.command) : Array.isArray(a) ? a.join(' ') : (a && typeof a === 'object' ? Object.entries(a).filter(([, v]) => v != null && typeof v !== 'object').slice(0, 4).map(([k, v]) => `${k}=${v}`).join(' ') : (a == null ? '' : String(a)));

/**
 * Describe ANY inbox approval from what the item carries: the tool or leaf, the command or key args, the target
 * (explicit target, else the org it acts on), and who asked and when. Never invents; empty fields are null.
 */
export function describeInboxItem(it) {
  const p = it?.payload || {};
  const c = p.approval_context || {};
  const m = c.method || {};
  const ob = c.on_behalf_of || {};
  const w = p.what && typeof p.what === 'object' ? p.what : {}; // APPROVAL-WHAT: the server's own action/target/summary wins
  const tool = w.action || m.tool || c.tool || c.leaf || p.tool || p.leaf || null;
  const argv = m.argv ?? m.args ?? c.argv ?? c.args ?? p.argv ?? p.args ?? m.command ?? c.command ?? p.command ?? null;
  const cmd = short([m.leaf || c.leaf || p.leaf, argText(argv)].filter(Boolean).join(' ').trim() || null);
  const target = w.target || m.target || c.target || p.target || cmd || w.target_none || c.target_org || c.org_name || p.org_name || c.org_id || p.org_id || null;
  const by = humanRequester(ob.agent || ob.agent_id || ob.session_name || ob.session || c.requested_by?.agent_label || c.source_label || p.source || it?.source || null);
  const what = w.summary ? String(w.summary) : (it?.title ? short(String(it.title), 160) : null);
  return { tool, target: target ? short(target, 200) : null, title: what, by: by ? String(by) : null, at: it?.created_at ?? it?.createdAt ?? null };
}

/**
 * A pending inbox approval found by polling -> approval card, or null when it does not qualify.
 * Qualifies when created after `since` (the turn start, else app start), or raised on behalf of this
 * user, or in this conversation. The inbox list is already scoped to the signed-in user and org.
 */
/** The contact-consent proposal on an inbox item (proposeOptin.js), or null. It has no executor: the TUI records the grant. */
export function consentOf(it) {
  const p = it?.payload || {};
  if (p.kind_detail !== 'contactability_optin' || !p.recipient || !p.channel) return null;
  return { recipient: String(p.recipient), channel: String(p.channel), proposed: p.proposed && typeof p.proposed === 'object' ? p.proposed : {} };
}

/** QUOXON (owner 2026-11-16): the signed-in person raised this inbox item (its created_by). The server refuses their own yes. */
export const raisedByMe = (it, userId) => Boolean(userId && it?.created_by && String(it.created_by) === String(userId));
/** The server's self-approval refusal (services/auth/lib/stepUp.js: 403 self_approval_refused). */
export const isSelfApprovalRefused = (e) => Boolean(e && e.status === 403 && (e.body?.error === 'self_approval_refused' || e.code === 'self_approval_refused'));
export const SELF_RAISED_LINE = 'You raised this one, so someone else has to approve it. Type /withdraw to withdraw it.';

export function cardFromInboxItem(it, { since = 0, userId = null, conversationId = null, now = 0 } = {}) {
  if (!it || !it.id) return null;
  if (it.payload?.type === 'decision') return null; // quox ask: answered with /answer N key from /approvals, never a y/n key card
  const c = it.payload?.approval_context || {};
  const m = c.method || {};
  const created = tms(it.created_at ?? it.createdAt);
  const mine = Boolean(userId && c.on_behalf_of?.user_id && String(c.on_behalf_of.user_id) === String(userId));
  const here = Boolean(conversationId && c.on_behalf_of?.conversation_id === conversationId);
  if (!(created != null && created >= since) && !mine && !here) return null;
  // QUOXON-REVIEW: collector tool approvals mint the inbox item with aee_correlation_id = the approval id;
  // without it the card had no id, polling was skipped and every terminal approve read "timeout".
  const toolApproval = it.payload?.type === 'native_tool_approval';
  const approvalId = it.payload?.approval_id || it.approval_id || it.approvalId
    || (toolApproval ? (it.aee_correlation_id || it.aeeCorrelationId || null) : null) || null;
  const ob = c.on_behalf_of || {};
  const d = describeInboxItem(it);
  const tool = d.tool || String(it.title || it.id);
  return {
    callId: `inbox:${it.id}`, inboxItemId: it.id, approvalId,
    consent: consentOf(it), // a contact-consent proposal: approving records nothing until the person gives the lawful basis
    tool, target: d.target, what: d.title, askedBy: d.by, askedAt: d.at, scope: null, risk: c.risk || null,
    url: it.dashboard_url || null, shownAt: now, undescribable: !d.tool && !d.target && !it._plan,
    plan: it._plan ? { lines: planLines(it._plan.steps), loaded: it._plan.loaded !== false, orgId: it._plan.orgId || null, orgName: it._plan.orgName || null } : null, // the plan's steps + the item's own org
    destructive: isDestructive(it) ? destructiveObject(it) : null, // typed-name confirm before a y approves it
    disruptive: [it, it.payload, c, m, it.payload?.what].some(o => o && o.disruptive === true), // server-marked: never batched
    held: heldReason(it), // a risky ask is never part of a batch card
    facts: approvalFacts(it), // APPROVAL-WWWH: the exact command, hosts, chain, reason, time and read-only class
    // only an item that names THIS conversation is ours; anything else came from another session and must not take the keyboard
    foreign: !here,
    selfRaised: raisedByMe(it, userId), // yours: shown as waiting on someone else, never y/n
    origin: String(ob.agent || ob.agent_id || ob.session_name || ob.session || (ob.conversation_id ? `conversation ${String(ob.conversation_id).slice(0, 8)}` : approvalSourceLabel(it))),
    privileged: isPrivileged({ tool, risk: c.risk, flag: c.privileged === true || c.elevated === true || it.payload?.privileged === true, title: it.title })
  };
}

/** Where an inbox approval came from: its source label, else the payload source, else its type. */
export function approvalSourceLabel(it) {
  const c = it?.payload?.approval_context || {};
  return humanRequester(c.source_label || it?.payload?.source || it?.source || (c.requested_by && c.requested_by.agent_label) || it?.payload?.type || 'plugin or workflow');
}

/**
 * QUOXON-FW7: every open inbox approval, grouped for /approvals. 'this conversation' (names this conversation,
 * or already a card here), 'other sessions' (raised on behalf of another conversation or agent), and
 * 'plugins and workflows' (everything else, labelled by source). Empty groups are dropped.
 */
export function groupApprovals(items, { conversationId = null, cardIds = [] } = {}) {
  const g = { 'decisions asked of you': [], 'this conversation': [], 'other sessions': [], 'plugins and workflows': [] };
  for (const item of items || []) {
    if (item?.payload?.type === 'decision') { g['decisions asked of you'].push({ item, label: String(item.payload.session || 'session') }); continue; } // quox ask
    const ob = item?.payload?.approval_context?.on_behalf_of || {};
    const label = approvalSourceLabel(item);
    // A card that names a conversation belongs here only when it is THIS one (a card shown in this window for another
    // conversation, e.g. a privileged hat.switch, is still "other sessions"). No conversation named: a card here counts.
    const mine = ob.conversation_id ? Boolean(conversationId) && ob.conversation_id === conversationId : cardIds.includes(item.id);
    if (mine) g['this conversation'].push({ item, label });
    else if (ob.conversation_id || ob.agent || ob.agent_id || ob.session_name || ob.session) g['other sessions'].push({ item, label: String(ob.session_name || ob.session || ob.agent || ob.agent_id || `conversation ${String(ob.conversation_id).slice(0, 8)}`) });
    else g['plugins and workflows'].push({ item, label });
  }
  return Object.entries(g).filter(([, v]) => v.length).map(([group, v]) => ({ group, items: v }));
}

/**
 * QLOOP-LIVE: which approval card the keyboard goes to first. Cards about a loop THIS window is watching lead, then the rest of
 * this conversation, then other sessions' items (stable inside each rank). The loop id appears in the card's target / description.
 */
export function orderApprovals(cards, mineIds = []) {
  const ids = (mineIds || []).filter(Boolean).map(String);
  const rank = (c) => (ids.length && ids.some((id) => [c.target, c.what, c.facts?.where].some((t) => t != null && String(t).includes(id))) ? 0 : c.foreign ? 2 : 1);
  return cards.map((c, i) => ({ c, i, r: rank(c) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.c);
}
/** Cards raised by other sessions (the "other sessions: N" tail). */
export const otherSessionsCount = (cards) => (cards || []).filter((c) => c.foreign).length;

/** Privileged/elevated grants (hat switches and anything the server marks privileged or elevated) need an explicit confirm. */
export function isPrivileged({ tool = '', risk = null, flag = false, title = '' } = {}) {
  if (flag === true) return true;
  if (String(tool) === 'hat.switch' || /^hat[ .]switch/i.test(String(title))) return true;
  return /privileged|elevated|critical/i.test(String(risk || ''));
}

let uid = 0;
const nid = () => ++uid;

const settled = (b) => b.kind === 'tool' ? b.status !== 'running' : b.kind !== 'text';

/** Move the settled prefix of live blocks into history. */
function flush(s, force = false) {
  const blocks = [...s.blocks];
  const out = [];
  while (blocks.length) {
    const b = blocks[0];
    const done = force || settled(b) || (b.kind === 'text' && blocks.length > 1);
    if (!done) break;
    blocks.shift();
    if (b.kind === 'text' && !b.text.trim()) continue;
    out.push(b);
  }
  return out.length || blocks.length !== s.blocks.length ? { ...s, history: [...s.history, ...out], blocks } : s;
}

/** Fold the turn's VOLT tool count and list into its AOCL summary (footer count, /aocl list). */
function withTools(sum, turn) {
  const t = turn?.toolsOffer;
  return t && t.offered != null ? { ...sum, toolsOffered: t.offered, toolsTotal: t.total, toolsList: t.list } : sum;
}
// QUOXON (owner 2026-11-12): a notice can carry a colour-painted QuoxGlyph line (a queued gripe filed in a real TTY);
// the render drops ESC and leaves `38;2;...m` fragments. Every note shows the clean text, colour applied the Ink way.
function note(s, text, tone = 'dim') {
  const t = typeof text === 'string' ? stripForeignAnsi(text) : text;
  return { ...s, history: [...s.history, { id: nid(), kind: 'note', text: t, tone }] };
}

function addBlock(s, b) { return flush({ ...s, blocks: [...s.blocks, { id: nid(), ...b }] }); }

// Raw markdown of each answer, kept for /copy (history holds only the split, rendered blocks).
function recordRaw(s, content) {
  const id = s.turn?.id ?? '_';
  const a = s.answers || [];
  const last = a[a.length - 1];
  const next = last && last.id === id ? a.slice(0, -1).concat({ id, text: last.text + content }) : a.concat({ id, text: String(content) }).slice(-20);
  return { ...s, answers: next };
}

function appendText(s00, content) {
  const s0 = recordRaw(s00, content);
  const s = s0.turn && !s0.turn.sawText ? { ...s0, turn: { ...s0.turn, sawText: true } } : s0;
  const last = s.blocks[s.blocks.length - 1];
  if (last && last.kind === 'text') {
    let text = last.text + content;
    let history = s.history;
    // Completed markdown blocks leave the live region (-> <Static>); only the unfinished tail re-renders.
    if (s.blocks.length === 1 && text.length > 1) {
      const { settled, rest } = splitSettled(text);
      if (settled.trim()) { history = [...history, { id: nid(), kind: 'text', text: settled }]; text = rest; }
    }
    return { ...s, history, blocks: s.blocks.slice(0, -1).concat({ ...last, text }) };
  }
  return addBlock(s, { kind: 'text', text: content });
}

/** QUOXON-FW3: who a delegation targets. Server fields first; older servers only put agent_id=<id> in the summary. */
export function delegateInfo(ev) {
  if (ev.tool !== 'delegate_to_agent') return {};
  const id = ev.agent_id || (String(ev.summary || '').match(/\bagent_id=(\S+)/) || [])[1] || null;
  if (!id) return {};
  return { agentId: id, agentName: ev.agent_name || id, ...(ev.task_gist ? { taskGist: ev.task_gist } : {}), ...(ev.dragon === true ? { dragon: true, ...(Number.isFinite(ev.dragonRows) ? { dragonRows: ev.dragonRows } : {}), ...(typeof ev.dragonStage === 'string' ? { stage: ev.dragonStage } : {}) } : {}) };
}

function upsertTool(s, ev, patch) {
  const i = s.blocks.findIndex(b => b.kind === 'tool' && b.callId === ev.call_id);
  if (i >= 0) {
    const cur = s.blocks[i];
    // started after finished (out of order): never downgrade a settled row
    const p = cur.status !== 'running' && patch.status === 'running' ? { summary: cur.summary || patch.summary, tool: cur.tool || patch.tool } : patch;
    const blocks = s.blocks.slice();
    blocks[i] = { ...cur, ...p };
    const done = p.status && p.status !== 'running' ? { ...s.doneCalls, [ev.call_id]: true } : s.doneCalls;
    return flush({ ...s, blocks, doneCalls: done });
  }
  // A row that already settled and left the live region: a late tool.started (out of order) or a duplicate finish is dropped.
  if (s.doneCalls[ev.call_id]) return s;
  let n = patch.status !== 'running' ? { ...s, doneCalls: { ...s.doneCalls, [ev.call_id]: true } } : s;
  if (n.turn) n = { ...n, turn: { ...n.turn, tools: n.turn.tools + 1 } };
  return addBlock(n, { kind: 'tool', callId: ev.call_id, tool: ev.tool, ...patch });
}

function finishRunning(s, status, detail) {
  const blocks = s.blocks.map(b => b.kind === 'tool' && b.status === 'running'
    ? { ...b, status, resultSummary: detail } : b);
  return { ...s, blocks };
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// quox#1301: a count that is not a whole number (an object, a string) prints nothing rather than "[object Object]1 tools".
const count = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);

/** One grey closing line from facts only (durations, counts, receipt ids). */
export function summarizeTurn(s, status, now) {
  const t = s.turn;
  const secs = t && now != null && t.startedAt != null ? Math.max(0, Math.round((now - t.startedAt) / 1000)) : null;
  const finished = count(t?.finishedTools);
  const tools = count(t?.tools), approvals = count(t?.approvals);
  const unknown = s.blocks.filter(b => b.kind === 'tool' && (b.status === 'running' || b.status === 'effect_unknown')).length;
  if (status === 'unconfirmed') return 'Ended without confirmation from the server';
  const head = status === 'interrupted' ? 'Interrupted' : status === 'failed' ? 'Failed' : 'Thought';
  const parts = [secs == null ? head : `${head} ${status === 'completed' ? 'for' : 'after'} ${secs}s`];
  if (t?.model) parts.push(t.model.length > 32 ? t.model.slice(0, 31) + '…' : t.model); // which model answered, as reported
  // Real server usage when it arrived; otherwise the estimate from streamed text; nothing when neither exists.
  const tk = turnTokens(t);
  if (tk > 0) parts.push(`${fmtTokens(tk)} tokens`);
  // A labelled estimate (cost_source, e.g. the claude CLI's own figure) is never shown as this turn's price; /cost explains it.
  const cost = t?.usage?.costSource || t?.viaCli ? null : fmtCost(t?.usage?.cost ?? normUsage(null, t?.doneCost).cost);
  if (cost) parts.push(cost);
  if (status === 'interrupted' || status === 'failed') {
    if (tools) parts.push(`${plural(finished, 'tool')} finished`);
    if (unknown) parts.push(`${unknown} effect unknown`);
  } else if (tools) parts.push(plural(tools, 'tool'));
  if (approvals) parts.push(plural(approvals, 'approval'));
  const r = t?.receipts || [];
  if (r.length === 1) parts.push(`receipt ward:${r[0]}`);
  else if (r.length > 1) parts.push(`${r.length} receipts, last ward:${r[r.length - 1]}`);
  return parts.join(' · ');
}

function endTurn(s, status, now) {
  let n = s;
  if (status === 'interrupted' || status === 'failed' || status === 'unconfirmed') {
    n = finishRunning(n, 'effect_unknown', 'dispatched, no result received; verify before retrying');
  } else {
    n = finishRunning(n, 'effect_unknown', 'no result reported');
  }
  n = flush(n, true);
  const summary = summarizeTurn(s, status, now);
  if (status === 'interrupted') n = note(n, 'Interrupted. Nothing completed was undone.', 'warn');
  // unaccepted steers become queued items, in front
  let pending = n.pending;
  let steering = n.steering;
  if (steering.length) {
    pending = [...steering.map(x => ({ id: x.id, text: x.text })), ...pending];
    steering = [];
    n = note(n, 'Steering was not applied before the turn ended; queued instead.', 'warn');
  }
  n = { ...n, history: [...n.history, { id: nid(), kind: 'summary', text: summary }] };
  return {
    ...n, turn: null, pending, steering,
    // Only a confirmed-completed turn drains the queue; failed, interrupted or unconfirmed turns leave
    // the pending items visible for the human to send.
    autoDrain: status === 'completed' && pending.length > 0 && !pending[0].held // a held item (kept across an org switch) only sends by hand
  };
}

function reduceInner(s, a) {
  switch (a.type) {
    case 'user': // a submitted prompt
      return { ...s, history: [...s.history, { id: nid(), kind: 'user', text: a.text, queued: !!a.queued, ...(a.echo ? { echo: true } : {}) }] };
    case 'turn.begin':
      return { ...s, lastTurnId: a.turnId, turn: { id: a.turnId, status: 'running', startedAt: a.now, stage: null, activity: null, tools: 0, finishedTools: 0, approvals: 0, receipts: [], chars: 0, usage: null }, blocks: [], autoDrain: false };
    case 'note': {
      const n = note(s, a.text, a.tone);
      if (!a.key) return n;
      const h = n.history.slice(); h[h.length - 1] = { ...h[h.length - 1], key: a.key }; // a keyed note can be re-said in place (note.retext)
      return { ...n, history: h };
    }
    case 'note.retext': { // QUOXON: a live line re-said from the waiting tally (the restart "Still waiting for you" line)
      let hit = false;
      const text = typeof a.text === 'string' ? stripForeignAnsi(a.text) : a.text;
      const history = s.history.map(it => { if (it.kind !== 'note' || !a.key || it.key !== a.key || (it.text === text && it.tone === (a.tone || it.tone))) return it; hit = true; return { ...it, text, tone: a.tone || it.tone }; });
      return hit ? { ...s, history } : s;
    }
    // ASK-SETTLE (owner 2026-10-17): an open ask is a live card; settling it removes the card and leaves one line.
    case 'ask.open': { // the same ask shown again (after a chat about it) replaces its card, never a second one
      const text = typeof a.text === 'string' ? stripForeignAnsi(a.text) : a.text; // same rule as notes
      const asks = (s.asks || []).filter(x => x.text !== text);
      return { ...s, asks: [...asks, { id: a.id, text, at: a.at ?? null, ...(a.answering ? { answering: stripForeignAnsi(String(a.answering)) } : {}) }] }; // answering: the ONE-PROMPT header, drawn on the card
    }
    case 'ask.settle': {
      const asks = s.asks || [];
      if (!asks.some(x => x.id === a.id)) return s;
      if (a.silent) return { ...s, asks: asks.filter(x => x.id !== a.id) }; // a walkthrough card that ended normally: no leftover line
      return note({ ...s, asks: asks.filter(x => x.id !== a.id) }, a.text, a.tone);
    }
    case 'slotmsg.settle': { // SLOT-RUN: an answered/expired run request collapses to one line in place
      let hit = false;
      const history = s.history.map(it => {
        if (it.kind !== 'slotmsg' || !it.line?.run || it.line.run.askId !== a.askId || it.line.run.settled) return it;
        hit = true;
        return { ...it, line: { ...it.line, run: { ...it.line.run, settled: a.text, settledTone: a.tone } } };
      });
      return hit ? { ...s, history } : s;
    }
    case 'slotmsg.waiting': { // QUOXON RUN-REQUEST queue: the open run card says who waits behind it
      let hit = false;
      const history = s.history.map(it => {
        if (it.kind !== 'slotmsg' || !it.line?.run || it.line.run.askId !== a.askId || it.line.run.settled) return it;
        hit = true;
        return { ...it, line: { ...it.line, run: { ...it.line.run, waiting: Array.isArray(a.waiting) ? a.waiting : [] } } };
      });
      return hit ? { ...s, history } : s;
    }
    case 'slotmsg.expand': { // QUOXON RUN-REQUEST: ? shows (or folds) the open run card's whole why
      let hit = false;
      const history = s.history.map(it => {
        if (it.kind !== 'slotmsg' || !it.line?.run || it.line.run.askId !== a.askId || it.line.run.settled) return it;
        hit = true;
        return { ...it, line: { ...it.line, run: { ...it.line.run, full: Boolean(a.full) } } };
      });
      return hit ? { ...s, history } : s;
    }
    case 'bang.out': // QUOXON-FW8: command output, shown as is (not note-painted); the transcript records only the action name
      return { ...s, history: [...s.history, { id: nid(), kind: 'bang', text: a.text }] };
    case 'slotmsg': // QUOXON-MESH: a slot chat line (slotChat.js slotLine), incoming or sent
      return { ...s, history: [...s.history, { id: nid(), kind: 'slotmsg', line: a.line }] };
    case 'loopcard': // QLOOP-LIVE: a live loop card; the card object is mutated in place by loopCards.js
      return { ...s, history: [...s.history, { id: nid(), kind: 'loopcard', card: a.card }] };
    case 'tip': // a "did you know" tip (tips.js); text + the command to try
      return { ...s, history: [...s.history, { id: nid(), kind: 'tip', text: a.text, cmd: a.cmd }] };
    case 'bcard': // QUOXON-BROADCAST: the sender's framed delivery card (slash/broadcast.js broadcastCard), pure data
      return { ...s, history: [...s.history, { id: nid(), kind: 'bcard', card: a.card }] };
    case 'whatsnew': // the startup "What's new" box (whatsnew.js): [{ title, cmd }] + how many more
      return { ...s, history: [...s.history, { id: nid(), kind: 'whatsnew', items: a.items, more: a.more, head: a.head, pad: a.pad }] };
    case 'notify':
      return { ...s, notify: { ...s.notify, ...a.patch } };
    case 'welcome':
      return { ...s, history: [...s.history, { id: nid(), kind: 'welcome', version: a.version }] };
    case 'introShow': // /welcome: the first screen again (Q art + the greeting text), settled in history
      return { ...s, history: [...s.history, { id: nid(), kind: 'intro', text: a.text, cols: a.cols }] };
    case 'help':
      return { ...s, history: [...s.history, { id: nid(), kind: 'help', model: a.model }] };
    case 'object': // inline object view (objects/): pure data, rebuilt at render width
      return { ...s, notify: scopeNotify(s.notify, a.obj, a.now), history: [...s.history, { id: nid(), kind: 'object', obj: a.obj }] };
    case 'notify.scope': // a live away digest read by the approvals poll: refreshes the bar's other-open / unseen counts, no card
      return { ...s, notify: scopeNotify(s.notify, { type: 'away', data: a.data }, a.now) };
    case 'error':
      return flush(addBlock(s, { kind: 'error', text: a.text }), false);
    case 'verbose':
      return { ...s, verbose: a.mode };
    case 'aocl.table': // /aocl: the last turn's per-layer table, on demand
      return { ...s, history: [...s.history, { id: nid(), kind: 'aocl', table: true, sum: s.lastAocl || null }] };
    case 'history.add': // restored turns (/resume): ordinary history items, plus their answers for /copy
      return { ...s, history: [...s.history, ...(a.items || []).map(i => ({ id: nid(), ...i }))], answers: [...(s.answers || []), ...(a.answers || [])].slice(-20) };
    case 'history.reset': // /clear: a fresh screen; nothing on the server is touched. keepSlot (org switch, quox#2310):
      // the slot chat is not the old org's conversation, so it stays; only the turns go
      return s.turn ? s : { ...s, history: a.keepSlot ? s.history.filter((it) => it.kind === 'slotmsg') : [], blocks: [], answers: [] };
    case 'ctx':
      return { ...s, ctx: { ...s.ctx, ...a.ctx } };
    case 'resume': { // QUOXON J2: open an existing conversation; its saved turns become the visible history
      const items = [];
      for (const t of a.shown ? [] : a.turns || []) { // shown: already on screen (a restart's replayed snapshot)
        if (t.role === 'user') items.push({ id: nid(), kind: 'user', text: String(t.content ?? ''), queued: false });
        else if (t.role === 'assistant') items.push({ id: nid(), kind: 'text', text: String(t.content ?? '') });
      }
      const n = (a.shown ? (a.turns || []) : items).filter((x) => x.kind === 'user' || x.role === 'user').length;
      const s2 = { ...s, ctx: { ...s.ctx, conversationId: a.conversationId }, history: [...s.history, ...items] };
      return note(s2, `Resumed conversation ${a.conversationId} (${n} earlier turn${n === 1 ? '' : 's'}). New messages continue it.`);
    }
    case 'inbox':
      return { ...s, inbox: a.items };
    case 'queue.add':
      return { ...s, pending: [...s.pending, { id: nid(), text: a.text }] };
    case 'queue.remove':
      return { ...s, pending: s.pending.filter(p => p.id !== a.id) };
    case 'queue.shift':
      return { ...s, pending: s.pending.slice(1), autoDrain: false };
    case 'queue.org': { // Codex review 2026-12-21 (P1): an org switch parks this org's queue and brings back the new org's, never auto-sent
      const byOrg = { ...(s.pendingByOrg || {}) };
      if (!a.from) { // VULCAN 2026-12-22: no current org id, so nothing to park under; keep this window's queue, append any parked one
        const parked = (a.to && byOrg[a.to]) || [];
        if (a.to) delete byOrg[a.to];
        const n = { ...s, pending: [...s.pending.map(p => ({ ...p, held: true })), ...parked], pendingByOrg: byOrg, autoDrain: false };
        const k = s.pending.length;
        return k ? note(n, `${k} queued message${k === 1 ? '' : 's'} stayed in this window's queue, held: ${k === 1 ? 'it will' : 'they will'} not send on ${k === 1 ? 'its' : 'their'} own. Press Enter on an empty composer to send the next one.`, 'warn') : n;
      }
      byOrg[a.from] = s.pending;
      const back = (a.to && byOrg[a.to]) || [];
      if (a.to) delete byOrg[a.to];
      const n = { ...s, pending: back, pendingByOrg: byOrg, autoDrain: false };
      const k = s.pending.length;
      return k ? note(n, `${k} queued message${k === 1 ? '' : 's'} stayed with ${a.fromName || a.from || 'the old org'}; ${k === 1 ? 'it comes' : 'they come'} back, unsent, when you switch back.`, 'warn') : n;
    }
    case 'queue.pop': // Up pulls the last item back to the composer
      return { ...s, pending: s.pending.slice(0, -1) };
    case 'steer.add':
      return { ...s, steering: [...s.steering, { id: a.id, text: a.text }] };
    case 'steer.converted': {
      const item = s.steering.find(x => x.id === a.id);
      if (!item) return s;
      const n = note({ ...s, steering: s.steering.filter(x => x.id !== a.id), pending: [...s.pending, { id: item.id, text: item.text }] },
        a.reason || 'Steering is not available for this turn; queued instead.', 'warn');
      return { ...n, autoDrain: !n.turn && !n.pending[0]?.held };
    }
    case 'steer.failed': { // ambiguous or denied: never auto-queued; the text goes back to the draft (the app does that)
      if (!s.steering.some(x => x.id === a.id)) return s;
      return note({ ...s, steering: s.steering.filter(x => x.id !== a.id) }, a.reason, 'warn');
    }
    case 'interrupt.requested':
      return s.turn ? { ...s, turn: { ...s.turn, status: 'interrupting' } } : s;
    case 'turn.deferred': // QUOXON-FW3: the send never reached the server; end the turn quietly (no failure summary, nothing ran)
      return { ...s, turn: null, blocks: [], autoDrain: false };
    case 'stopped.local': { // SSE aborted by us because the server has no interrupt route
      let n = note(s, 'Stopped locally; work already sent may still finish. Verify before retrying.', 'warn');
      return endTurn(n, 'interrupted', a.now);
    }
    case 'approval.found': { // pending approval seen by polling (covers provider paths that emit no approval.requested)
      const card = cardFromInboxItem(a.item, { since: s.turn?.startedAt ?? a.since ?? 0, userId: a.userId, conversationId: s.ctx.conversationId, now: a.now || 0 });
      if (card && card.approvalId) { // an event card raised without an inbox id learns it from the poll (else y answers a null id: 404)
        const j = s.approvals.findIndex(x => !x.inboxItemId && x.approvalId === card.approvalId);
        if (j >= 0) { const approvals = s.approvals.slice(); approvals[j] = { ...approvals[j], inboxItemId: card.inboxItemId, url: approvals[j].url || card.url, facts: approvals[j].facts || card.facts, destructive: approvals[j].destructive || card.destructive }; return { ...s, approvals, seenInbox: { ...s.seenInbox, [card.inboxItemId]: true } }; }
      }
      if (card && card.approvalId) { // an event stub that could not be described learns its description from the inbox item
        const j = s.approvals.findIndex(x => x.undescribable && (x.inboxItemId === card.inboxItemId || x.approvalId === card.approvalId));
        if (j >= 0 && !card.undescribable) { const approvals = s.approvals.slice(); approvals[j] = { ...approvals[j], tool: card.tool, target: card.target, what: card.what, askedBy: card.askedBy, askedAt: card.askedAt, facts: card.facts, destructive: approvals[j].destructive || card.destructive, undescribable: false }; return { ...s, approvals }; }
      }
      if (card && card.selfRaised) { // yours: the server refuses your own yes, so it is never an approvable card
        const hit = x => x.inboxItemId === card.inboxItemId;
        if ((s.mine || []).some(hit)) return s;
        const n = { ...s, mine: [...(s.mine || []), card], approvals: s.approvals.filter(x => !hit(x)), waiting: s.waiting.filter(x => !hit(x)), seenInbox: { ...s.seenInbox, [card.inboxItemId]: true } };
        return note(n, `"${card.what || card.tool}": ${SELF_RAISED_LINE}`, 'dim');
      }
      if (!card || s.seenInbox[card.inboxItemId] || s.approvals.some(x => x.inboxItemId === card.inboxItemId || (card.approvalId && x.approvalId === card.approvalId))) return s;
      if (card.foreign) { // another conversation's card: a compact notice, never the focused card
        if (s.waiting.some(x => x.inboxItemId === card.inboxItemId)) return s;
        return { ...s, waiting: [...s.waiting, card] };
      }
      return { ...s, approvals: [...s.approvals, { ...card, turnId: s.turn?.id ?? null }], seenInbox: { ...s.seenInbox, [card.inboxItemId]: true }, turn: s.turn ? { ...s.turn, approvals: s.turn.approvals + 1 } : s.turn };
    }
    case 'approval.gone': { // the server says it no longer knows this approval (404): someone already handled it
      const hit = x => x.callId === a.callId || (a.inboxItemId && x.inboxItemId === a.inboxItemId);
      const had = s.approvals.some(hit) || s.waiting.some(hit);
      const n = { ...s, inbox: (s.inbox || []).filter(x => x.id !== a.inboxItemId), approvals: s.approvals.filter(x => !hit(x)), waiting: s.waiting.filter(x => !hit(x)), seenInbox: a.inboxItemId ? { ...s.seenInbox, [a.inboxItemId]: true } : s.seenInbox };
      return had ? note(n, 'approval already handled', 'accent') : n;
    }
    case 'approval.self': { // the server refused this person's own yes (self_approval_refused): retire the card here, one line, no re-prompt
      const hit = x => x.callId === a.callId || (a.inboxItemId && x.inboxItemId === a.inboxItemId);
      const card = s.approvals.find(hit) || s.waiting.find(hit) || { callId: a.callId, inboxItemId: a.inboxItemId || null, what: a.what || null };
      const known = (s.mine || []).some(x => (a.inboxItemId && x.inboxItemId === a.inboxItemId) || x.callId === a.callId);
      const n = { ...s, approvals: s.approvals.filter(x => !hit(x)), waiting: s.waiting.filter(x => !hit(x)), mine: known ? (s.mine || []) : [...(s.mine || []), { ...card, selfRaised: true }], seenInbox: a.inboxItemId ? { ...s.seenInbox, [a.inboxItemId]: true } : s.seenInbox };
      return known ? n : note(n, SELF_RAISED_LINE, 'warn');
    }
    case 'approval.withdrawn': // /withdraw: the requester took it back
      return { ...s, mine: (s.mine || []).filter(x => x.inboxItemId !== a.inboxItemId), approvals: s.approvals.filter(x => x.inboxItemId !== a.inboxItemId), waiting: s.waiting.filter(x => x.inboxItemId !== a.inboxItemId) };
    case 'approval.reopen': { // quox#1494: a "NOT recorded" card still open in the inbox comes back to be answered again, freshly shown
      const c = { ...a.card, shownAt: a.now || 0, displayedAt: undefined };
      const hit = x => x.callId === c.callId || (c.inboxItemId && x.inboxItemId === c.inboxItemId);
      if (s.approvals.some(hit) || s.waiting.some(hit)) return s;
      return c.foreign ? { ...s, waiting: [...s.waiting, c] } : { ...s, approvals: [...s.approvals, c] };
    }
    case 'approval.dismiss':
      return { ...s, approvals: s.approvals.filter(x => x.callId !== a.callId) };
    case 'approval.sent': { // the human answered from this terminal
      const rest = { ...s, inbox: (s.inbox || []).filter(x => x.id !== a.inboxItemId), seenInbox: a.inboxItemId ? { ...s.seenInbox, [a.inboxItemId]: true } : s.seenInbox, approvals: s.approvals.filter(x => x.callId !== a.callId && !(a.inboxItemId && x.inboxItemId === a.inboxItemId)), waiting: s.waiting.filter(x => x.callId !== a.callId && x.inboxItemId !== a.callId) };
      if (a.notRecorded) return note(rest, a.notRecorded, 'warn'); // the server answered 2xx but did not record the yes
      if (a.consent && a.action === 'approve') return note(rest, `approved, but no consent is recorded yet: ${a.consent.recipient} via ${a.consent.channel} needs the lawful basis. Type it now (one line), or n to leave it unrecorded.`, 'warn');
      if (a.batch) return rest; // /approve N prints its own one-line summary
      if (a.quiet && a.action === 'approve') return rest;
      if (a.action !== 'approve') return note(rest, approvalSentence(a, false), 'warn');
      if (a.foreign && a.approvalId) { // tracked: the poll adds one follow-up line with the outcome
        const run = { callId: a.callId, approvalId: a.approvalId, tool: a.tool, target: a.target };
        return note({ ...rest, running: [...rest.running.filter(x => x.callId !== a.callId), run] }, approvalSentence(a, true), 'ok');
      }
      if (a.foreign) return note(rest, approvalSentence(a, true), 'ok');
      if (a.tool === 'hat.switch') { // applied server-side by the inbox approve; nothing to wait for
        const to = String(a.target || '').split('\u2192').pop().replace(/\(privileged\)/, '').trim() || 'the new hat';
        return note(rest, `Hat switched to ${to}. Ask again and I'll carry on.`, 'ok');
      }
      const run = { callId: a.callId, approvalId: a.approvalId || null, tool: a.tool, target: a.target };
      return note({ ...rest, running: [...rest.running.filter(x => x.callId !== a.callId), run] },
        `approved; running (result arrives asynchronously)${a.tool ? `: ${a.tool}${a.target ? ` on ${a.target}` : ''}` : ''}`, 'ok');
    }
    case 'approval.result': { // outcome of polling GET /api/v1/approvals/:id/result
      const run = s.running.find(x => x.callId === a.callId);
      const n = { ...s, running: s.running.filter(x => x.callId !== a.callId) };
      const what = run ? `${run.tool || 'approval'}${run.target ? ` on ${run.target}` : ''}` : 'approval';
      if (a.outcome === 'done') return note(n, `result: ${what}: ${a.text || 'completed'}`, 'ok');
      if (a.outcome === 'failed') return note(n, `${Number.isInteger(a.exit) && a.exit >= 1 ? `ran, exit ${a.exit}` : 'failed'}: ${what}: ${a.text || 'error'}`, 'warn');
      if (a.outcome === 'denied') return note(n, `denied: ${what}`, 'warn');
      // fp 9154b4d77606: the tool could not confirm the outcome (e.g. brain_save on a timeout): never say failed.
      if (a.outcome === 'unconfirmed') return note(n, `unconfirmed: ${what}: ${a.text || 'the tool could not confirm the outcome'}. It may or may not have been applied: check before retrying. Check: quox approvals result ${run && run.approvalId ? run.approvalId : '(no id)'}`, 'warn');
      if (a.outcome === 'unrecorded') return note(n, `not run: ${what}. Your yes was saved in your inbox but never reached the tool runner: the server still shows the approval pending, with nobody recorded as deciding. Nothing ran. Ask the agent again for a fresh approval. Check: quox approvals result ${run && run.approvalId ? run.approvalId : '(no id)'}`, 'warn');
      // FW4: never silent and never a guess. Say what is unknown and where the authoritative answer is.
      const check = run && run.approvalId ? `quox approvals result ${run.approvalId} (or /approvals)` : '/approvals (no approval id was returned, so it cannot be tracked from here)';
      return note(n, `result not known yet: ${what}; approved, but the server has not said whether it ran. It may still be running or may have run. Check: ${check}`, 'warn');
    }
    case 'inbox.sync': { // open approval ids from a successful inbox refresh
      const ids = new Set(a.ids);
      const approvals = s.approvals.filter(x => !x.inboxItemId || ids.has(x.inboxItemId) || (a.now || 0) - x.shownAt < 5000);
      const waiting = s.waiting.filter(x => ids.has(x.inboxItemId));
      return approvals.length === s.approvals.length && waiting.length === s.waiting.length ? s : { ...s, approvals, waiting };
    }
    case 'event':
      return reduceEvent(s, a.ev, a.now || 0);
    default:
      return s;
  }
}

/** The first card is armed from the moment it is actually SHOWN, not from when it was received. */
/** An away/sitrep card that lists older items or a source it cannot see: the approvals bar must not say all-clear next to it.
 *  The counts are stamped (scopeAt) so the bar can expire a stale snapshot (waiting.js SCOPE_TTL_MS); a body without a
 *  blind list is not a digest (an error body is not data) and leaves the earlier counts standing. */
function scopeNotify(n, obj, now) {
  const d = obj?.data;
  if (!d || (obj.type !== 'away' && obj.type !== 'sitrep')) return n;
  if (!Array.isArray(d.blind) && !d.standing && !Array.isArray(d.needs)) return n;
  const outstanding = obj.type === 'away' ? (d.standing?.count || 0) : (d.needs || []).length;
  const blind = Array.isArray(d.blind) ? d.blind.length : 0;
  return { ...n, outstanding, blind, scopeAt: typeof now === 'number' && now > 0 ? now : Date.now() };
}

export function reduce(s, a) {
  let n = reduceInner(s, a);
  // TUI-DIVIDER: the bottom-rule AOCL strip, moved only by real turn events (dividerAocl.js).
  if (a.type === 'turn.begin' || a.type === 'event') {
    const dv = dividerStep(s.divider ?? null, a, a.now || 0);
    if (dv !== (n.divider ?? null)) n = { ...n, divider: dv };
  }
  // A turn that ends WITHOUT a turn.finished event (stopped.local, turn.deferred, a /clear cancel) must not leave the
  // strip open: endedAt stayed null, dividerLive stayed true, and the dot train + scrambled label looped on a dead turn.
  if (n.divider && n.divider.endedAt == null && !n.turn) n = { ...n, divider: null };
  // The honest activity word: only real events move it (see activity.js).
  if (n.turn) {
    const act = a.type === 'event' ? nextActivity(s.turn?.act, a.ev, a.now || 0, { hasText: Boolean(n.turn.chars) })
      : actionActivity(n.turn.act, a, a.now || 0);
    if (act !== n.turn.act) n = { ...n, turn: { ...n.turn, act } };
  }
  const first = n.approvals[0];
  if (first && first.displayedAt == null) {
    return { ...n, approvals: [{ ...first, displayedAt: a.now || 0 }, ...n.approvals.slice(1)] };
  }
  return n;
}

function reduceEvent(s, ev, now) {
  switch (ev.type) {
    case 'connected': return s;
    // background.status is not in events v1 yet; handled so the line works the moment the server sends it (RESTORE-TUI: 4fbd3178c dropped it).
    case 'background.status': return { ...s, background: Math.max(0, Number(ev.pending) || 0) };
    case 'turn.started': {
      const ctx = {
        agent: ev.agent ?? s.ctx.agent, model: ev.model ?? s.ctx.model, provider: ev.provider ?? s.ctx.provider,
        // B3: the host a self-hosted provider ran at; cleared when the server names none.
        endpoint: ev.provider ? (ev.endpoint ?? null) : (s.ctx.endpoint ?? null),
        // QUOXON-PARITY: which Claude path ran (subscription CLI vs API key); cleared like endpoint.
        auth: ev.provider ? (ev.auth ?? null) : (s.ctx.auth ?? null),
        hat: ev.hat ?? s.ctx.hat, conversationId: ev.conversation_id ?? s.ctx.conversationId
      };
      // The model THIS turn actually used, as the server reported it (never the profile's default).
      const used = ev.model || ev.provider || null;
      return { ...s, ctx, turn: s.turn ? { ...s.turn, gate: textGate(s.turn.gate, ev).st, ...(used ? { model: String(used) } : {}) } : s.turn };
    }
    case 'thinking': {
      const stage = ev.stage || '';
      const msg = String(ev.message || '');
      if (!s.turn) return s;
      const turn = { ...s.turn, stage: msg || stage, activity: stage.includes('tool') && !s.blocks.some(b => b.kind === 'tool' && b.status === 'running') ? msg : s.turn.activity };
      let n = { ...s, turn };
      // B3: a provider fact the user should see (e.g. "this model does not support tools"), always, dim.
      if (stage === 'provider_note' && msg) return addBlock(n, { kind: 'note', text: msg, tone: 'dim' });
      // QUOXON: the model's own reasoning text: one dim, collapsed line (size only); verbose full
      // expands it. It is never answer text.
      if (stage === 'model_reasoning') {
        const why = String(ev.reasoning || '').trim();
        const text = s.verbose === 'full' && why ? `thinking: ${why}` : (msg || 'thinking');
        return addBlock(n, { kind: 'note', text, tone: 'dim', collapsed: !(s.verbose === 'full' && why) });
      }
      // Legacy servers report tool use only as a thinking stage: show it honestly, with no result claimed.
      if (stage.includes('tool') && msg) n = addBlock(n, { kind: 'note', text: `working: ${msg}`, tone: 'dim', legacyTool: true });
      if (s.verbose === 'full' && msg && !stage.includes('tool')) n = addBlock(n, { kind: 'note', text: `thinking: ${msg}`, tone: 'dim' });
      return n;
    }
    case 'chunk': case 'text.delta': {
      const g = textGate(s.turn?.gate, ev);
      const n = s.turn ? { ...s, turn: { ...s.turn, gate: g.st } } : s;
      if (!g.append) return n;
      const counted = n.turn ? { ...n, turn: { ...n.turn, chars: (n.turn.chars || 0) + String(ev.content).length } } : n;
      return appendText(counted, ev.content);
    }
    // QUOXON C5 (events v1.1): the client's own reconnect facts around a dropped durable turn.
    case 'reconnecting':
      return ev.attempt === 1 && s.turn ? addBlock(s, { kind: 'note', text: 'Connection to the server dropped; reconnecting. Quox keeps working on the turn meanwhile.', tone: 'warn' }) : s;
    case 'resumed':
      return s.turn ? addBlock(s, { kind: 'note', text: ev.after ? `Reconnected; picking up after event ${ev.after}.` : 'Reattached to the running turn.', tone: 'dim' }) : s;
    case 'replay.gap':
      return addBlock(s, { kind: 'note', text: `Events ${ev.from} to ${ev.to} of this turn were not kept on the server (size cap); the rest follows.`, tone: 'warn' });
    case 'tool.started':
      return upsertTool(s, ev, { status: 'running', summary: ev.summary || ev.tool, startedAt: now, ...delegateInfo(ev) });
    case 'tool.finished': {
      const status = TOOL_STATUSES.includes(ev.status) ? ev.status : 'unknown'; // never green for a status we do not know
      const first = !s.doneCalls[ev.call_id] && ['ok', 'failed', 'denied'].includes(status);
      let withTool = upsertTool(s, ev, {
        status, resultSummary: toolResultText(ev.result_summary, s.verbose), rawSummary: ev.result_summary, durationMs: ev.duration_ms,
        envelopeId: ev.envelope_id, receipt: ev.receipt || null,
        ...(ev.card && typeof ev.card === 'object' && Array.isArray(ev.card.rows) ? { card: ev.card } : {}), // HITL-INBOX-BAR: a list answer's rows (toolCards.js)
        ...(Number.isFinite(ev.tools_used) ? { toolsUsed: ev.tools_used } : {})
      });
      if (first && withTool.turn) withTool = { ...withTool, turn: { ...withTool.turn, finishedTools: withTool.turn.finishedTools + 1 } };
      if (ev.receipt && ev.receipt.verified === true && withTool.turn && ev.receipt.ward_seq != null) {
        return { ...withTool, turn: { ...withTool.turn, receipts: [...withTool.turn.receipts, ev.receipt.ward_seq] } };
      }
      return withTool;
    }
    case 'approval.requested': {
      const card = {
        callId: ev.call_id, inboxItemId: ev.inbox_item_id, approvalId: ev.approval_id, tool: ev.tool,
        target: ev.target, scope: ev.scope, risk: ev.risk, url: ev.dashboard_url, shownAt: now,
        undescribable: ev.describable === false || !ev.target,
        turnId: s.turn?.id ?? ev.turn_id ?? null, // the turn this card arrived in (a stream event is always this conversation)
        privileged: isPrivileged({ tool: ev.tool, risk: ev.risk, flag: ev.privileged === true || ev.elevated === true }),
        destructive: ev.destructive === true || ev.irreversible === true || isDestructiveTool(ev.tool) ? (() => { const v = String(ev.object_name || ev.target || ev.inbox_item_id || ev.tool || 'item').slice(0, 80); return { label: v, name: v }; })() : null
      };
      if (s.approvals.some(x => x.callId === card.callId)) return s;
      const dup = s.approvals.findIndex(x => (card.inboxItemId && x.inboxItemId === card.inboxItemId) || (card.approvalId && x.approvalId === card.approvalId));
      if (dup >= 0) { // already raised by the poll: adopt the event's call id so approval.resolved finds it
        const approvals = s.approvals.slice(); approvals[dup] = { ...approvals[dup], callId: card.callId };
        return { ...s, approvals };
      }
      const wi = card.inboxItemId ? s.waiting.findIndex(x => x.inboxItemId === card.inboxItemId) : -1;
      if (wi >= 0) s = { ...s, waiting: s.waiting.filter((_, i) => i !== wi) }; // the stream says it is ours after all
      if (card.inboxItemId && s.seenInbox[card.inboxItemId]) return s; // already shown and answered
      return { ...s, seenInbox: card.inboxItemId ? { ...s.seenInbox, [card.inboxItemId]: true } : s.seenInbox, approvals: [...s.approvals, card], turn: s.turn ? { ...s.turn, approvals: s.turn.approvals + 1 } : s.turn };
    }
    case 'approval.resolved': {
      const card = s.approvals.find(x => x.callId === ev.call_id);
      const n = { ...s, approvals: s.approvals.filter(x => x.callId !== ev.call_id) };
      return card || ev.decision ? note(n, `${ev.decision === 'approved' ? '✔ approved by you' : `approval ${ev.decision || 'resolved'}`}${card ? `: ${card.tool} on ${card.target}` : ''}`, ev.decision === 'approved' ? 'ok' : 'warn') : n;
    }
    // QUOX-ANNOUNCE A2: a Quox effect of this turn (memory saved, approval held, delegation ...), one line, same renderer as the CLI verbs.
    case 'quox_event': {
      const text = eventLine(ev);
      if (!text) return s;
      if (ev.status === 'fail') return addBlock(s, { kind: 'error', text });
      return addBlock(s, { kind: 'note', text, tone: ev.status === 'ok' ? 'ok' : ev.status === 'busy' ? 'accent' : 'warn' });
    }
    case 'steer.accepted': {
      const i = s.steering.findIndex(x => x.text === ev.text);
      const steering = i >= 0 ? s.steering.filter((_, k) => k !== i) : s.steering.slice(1);
      return addBlock({ ...s, steering }, { kind: 'note', text: `steered: ${ev.text}`, tone: 'accent' });
    }
    case 'trace':
      // QUOXON-AOCL: per-layer AOCL rows fold into ONE line per turn (aocl.summary); /aocl shows the table.
      if (ev.protocol === 'volt' && /tools offered/i.test(ev.label || '')) { // kept for the footer count and /aocl, shown only in verbose
        const m = String(ev.label).match(/(\d+)\s+of\s+(\d+)/);
        const list = String(ev.detail || '');
        const toolsOffered = m ? Number(m[1]) : (list ? list.split(/,\s*/).filter(Boolean).length : null);
        if (s.turn) s = { ...s, turn: { ...s.turn, toolsOffer: { offered: toolsOffered, total: m ? Number(m[2]) : null, list } } };
      }
      if (isLayerTrace(ev)) return s.turn ? { ...s, turn: { ...s.turn, aoclTraces: [...(s.turn.aoclTraces || []), { label: ev.label, detail: ev.detail }] } } : s;
      if (s.verbose === 'off') return s;
      return addBlock(s, { kind: 'trace', protocol: ev.protocol, label: ev.label, ref: ev.ref, detail: ev.detail });
    case 'aocl.summary': {
      const sum = withTools(normaliseSummary(ev), s.turn);
      const n = { ...s, lastAocl: sum, turn: s.turn ? { ...s.turn, aoclSummary: true } : s.turn };
      return addBlock(n, { kind: 'aocl', sum }); // the one-line footer shows at every verbosity
    }
    case 'aocl.verdict': {
      const v = verdictNote(ev);
      return v.tone === 'error' ? addBlock(s, { kind: 'error', text: v.text }) : addBlock(s, { kind: 'note', text: v.text, tone: v.tone });
    }
    case 'error': {
      const n = addBlock(s, { kind: 'error', text: isConsentError(ev) ? consentErrorText(ev) : String(ev.error || 'stream error') });
      return n;
    }
    case 'turn.finished': case 'done': {
      if (!s.turn) return s; // dedupe: done after turn.finished
      let n = s;
      const convo = ev.conversation_id || ev.session_id;
      if (convo) n = { ...n, ctx: { ...n.ctx, conversationId: convo } };
      if (ev.type === 'done' && !n.turn.sawText && ev.full_response) {
        n = appendText(n, ev.full_response);
      }
      // `done` only carries text/session; turn.finished (sent just after it) ends the turn. A legacy
      // server never sends turn.finished: the app synthesises one when the stream closes.
      // usage: `done` may carry cost_usd; turn.finished carries `usage` (input/output tokens, maybe cost_usd).
      // cli_session_id on `done` = the claude CLI path: its cost is that CLI's own estimate even from a server that
      // does not label it yet (cost_source 'claude-cli', R3 D5).
      if (ev.type === 'done') return { ...n, turn: { ...n.turn, doneCost: ev.cost_usd, viaCli: Boolean(ev.cli_session_id) } };
      // An older server sends per-layer AOCL traces and no aocl.summary: fold them into the one line here.
      if (!n.turn.aoclSummary && n.turn.aoclTraces?.length) {
        const sum = withTools(summaryFromTraces(n.turn.aoclTraces), n.turn);
        n = { ...n, lastAocl: sum };
        n = addBlock(n, { kind: 'aocl', sum });
      }
      n = { ...n, turn: { ...n.turn, usage: normUsage(n.turn.viaCli && ev.usage && !ev.usage.cost_source ? { ...ev.usage, cost_source: 'claude-cli' } : ev.usage, n.turn.doneCost) } };
      return endTurn(n, ev.status || 'completed', now);
    }
    default:
      return s;
  }
}

/**
 * Approval key guard: dialog arms after 300 ms, ignores held keys (any key
 * seen within KEY_REPEAT_MS), and the caller must never map Enter to approve.
 */
export function approvalKeyAllowed({ now, shownAt, lastKeyAt, heldKey = null, ch = null }) {
  if (now - shownAt < APPROVAL_ARM_MS) return false;
  // a fresh press needs a release gap: any key within KEY_REPEAT_MS is a held/repeat sequence
  if (lastKeyAt != null && now - lastKeyAt < KEY_REPEAT_MS) return false;
  // the key that was already down when the card appeared stays dead until another key or a long gap
  if (heldKey != null && ch === heldKey && (lastKeyAt == null || now - lastKeyAt < HELD_KEY_MS)) return false;
  return true;
}

/**
 * What an approval is for, without repeating who asked: titles often start "<who> wants to: ..." (the source label
 * already says who), and a generic "Approval required" title falls back to the item's summary or description.
 */
export function approvalWhat(it) {
  const w = it?.payload?.what;
  if (w && typeof w === 'object' && typeof w.summary === 'string' && w.summary.trim()) { // APPROVAL-WHAT: the server says what will happen
    const s = w.summary.trim(); const tg = typeof w.target === 'string' ? w.target.trim() : '';
    return tg && !s.includes(tg) ? `${s} (target: ${tg})` : (!tg && w.target_none ? `${s} (${String(w.target_none).trim()})` : s);
  }
  let t = String(it?.title || it?.id || '').replace(/^[^:]{0,80}\bwants to:\s*/i, '').trim();
  const more = it?.summary || it?.description || it?.detail || '';
  if ((!t || /^approval (?:required|needed)\b/i.test(t)) && more) t = String(more).trim();
  return t || String(it?.id || 'approval');
}

/** The approval.result outcome for a GET /api/v1/approvals/:id/result body that has executed. A stored result marked
 *  outcome_unknown (a timeout, or a tool that could not confirm, fp 9154b4d77606) is 'unconfirmed', never 'failed'. */
export function approvalResultOutcome(r) {
  if (!r || r.status !== 'error') return 'done';
  const rr = r.result && typeof r.result === 'object' ? r.result : null;
  return rr && rr.outcome_unknown === true ? 'unconfirmed' : 'failed';
}
