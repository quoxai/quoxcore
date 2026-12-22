'use strict';
/**
 * QUOXON-ENGINE lane N, classes 2 and 5: the GROUNDING CONTRACT, one check for every answer
 * path (API stream, API non-stream, Claude CLI path; openai, anthropic-api, ollama, compat).
 *
 * No number, id, date/age, command or status claim in an answer unless a tool result in
 * this turn (or the user's own words / the context the model was given) shows it:
 *   commands, ids, counts, ages   lib/answerGrounding.js (E1)
 *   totals      "five skills in total" when the tool's total field says 63          (#818)
 *   dates       an ISO date no evidence carries
 *   slash       a TUI /command not in the generated TUI registry
 *   safety      a DEFCON / safety posture no tool returned                          (#810)
 *   approvals   "an approval card has been raised" with no approval id in evidence  (quoxbastion#16)
 *   stale       knowledge-store notes (brain, memory) presented as live status with no
 *               as-of time, when no live read succeeded                             (#831)
 *   uncheckedLive  "I checked" / "there is no X slot" about live state with no same-turn read of that kind (FND_01M7P852RW24HW04MXS8CSVR74)
 *   howto       class 5: the user asked how, or the answer says it cannot, and it names no
 *               real command: the real one is appended from lib/commandGuidance.js  (#829, slots)
 *
 * The answer has usually streamed already, so nothing is rewritten: the caller appends
 * `note` (the reader sees it), records `flags` (trace, log, audit envelope, AOCL L8).
 * Pure and deterministic apart from loading the generated registries once.
 */
const ag = require('./answerGrounding.js');
const cg = require('./commandGuidance.js');

const NUM_WORD = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
const toN = (s) => (NUM_WORD[String(s).toLowerCase()] != null ? NUM_WORD[String(s).toLowerCase()] : Number(String(s).replace(/,/g, '')));

function sentences(text) {
  return String(text || '').split(/(?<=[.!?])\s+|\n+/).filter(Boolean);
}

const TOTAL_LANG = /\b(?:in total|total(?:ling)?|altogether|all told|the (?:full|whole|entire)|that'?s (?:all|everything|the lot))\b/i;
const COUNT_IN_SENTENCE = /\b((?<![.:/])(?<![^\d]-)(?<![.:/-]\d+-)\d[\d,]*|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+(?:[a-z-]+\s+){0,2}?([a-z]+s)\b/gi;

function findTotalMismatches(answer, evidence) {
  const totals = [...String(evidence || '').matchAll(/"total(?:_[a-z_]+)?"\s*:\s*(\d+)/gi)].map((m) => Number(m[1]));
  if (!totals.length) return [];
  const out = [];
  for (const s of sentences(answer)) {
    if (!TOTAL_LANG.test(s)) continue;
    COUNT_IN_SENTENCE.lastIndex = 0;
    let m;
    while ((m = COUNT_IN_SENTENCE.exec(s)) !== null) {
      const n = toN(m[1]);
      if (!Number.isFinite(n) || n <= 1) continue;
      if (!totals.includes(n)) out.push(`${m[0]} (the tool's total is ${totals[0]})`);
    }
  }
  return [...new Set(out)];
}

function findUngroundedDates(answer, evidence) {
  const ev = String(evidence || '');
  const out = [];
  for (const d of new Set(String(answer || '').match(/\b\d{4}-\d{2}-\d{2}\b/g) || [])) if (!ev.includes(d)) out.push(d);
  return out;
}

/**
 * DECISION-LABELS: a recommendation that is a bare option key ("I'd pick a for the first") when a tool this turn
 * returned a decision whose options carry that key. -> the offending phrases.
 */
function findBareLetterRecommendations(answer, evidence) {
  const ev = String(evidence || '');
  if (!/"options"\s*:\s*\[/.test(ev) || !/"key"\s*:/.test(ev)) return [];
  const keys = new Set([...ev.matchAll(/"key"\s*:\s*"([a-z0-9]{1,8})"/gi)].map((m) => m[1].toLowerCase()));
  const out = [];
  const re = /\b(?:pick|choose|go with|going with|take|select|vote(?: for)?|recommend|suggest|answer|opt for)\s+(?:option\s+)?["'`(]?([a-z0-9])["'`)]?(?=\s+for\b|\s+(?:and|then)\b|\s*[,.;:!?]|\s*$)/gi;
  for (const s of sentences(answer)) {
    re.lastIndex = 0; let m;
    while ((m = re.exec(s)) !== null) if (keys.has(m[1].toLowerCase())) out.push(m[0].trim());
    const opt = /\boption\s+["'`(]?([a-z])["'`)]?(?![a-z])/gi;
    while ((m = opt.exec(s)) !== null) if (keys.has(m[1].toLowerCase()) && /\b(?:pick|choose|recommend|go with|best|prefer|suggest)/i.test(s)) out.push(m[0].trim());
  }
  return [...new Set(out)];
}

/** DECISION-LABELS: chat quoting a terminal position ("/answer 2 b", "question 2") for a decision. Chat's order is not the terminal's numbering; answers landed on the wrong questions (2026-10-17). */
function findBareDecisionNumbers(answer, evidence) {
  if (!/"options"\s*:\s*\[/.test(String(evidence || '')) || !/"key"\s*:/.test(String(evidence || ''))) return [];
  const out = [];
  for (const m of String(answer || '').matchAll(/\/answer\s+\d+\b[^\n.]*|\b(?:question|decision|ask)\s+(?:number\s+|#)\d+\b|#\d+\b/gi)) out.push(m[0].trim());
  return [...new Set(out)];
}

let _slashIds = null;
function slashIds() {
  if (_slashIds) return _slashIds;
  _slashIds = new Set();
  for (const e of cg.loadTuiRegistry()) {
    if (e.status !== 'active') continue;
    _slashIds.add(e.id.toLowerCase());
    for (const a of e.aliases || []) _slashIds.add(String(a).toLowerCase());
  }
  return _slashIds;
}
// A token is a slash COMMAND only in command position: in backticks, at line start (after an
// optional bullet), or right after run/type/use/try/enter. A bare "/security" in prose is a page
// path, and a path that appears in this turn's tool results is grounded by definition.
const FS_ROOTS = new Set(['boot', 'data', 'etc', 'var', 'usr', 'home', 'tmp', 'opt', 'dev', 'proc', 'sys', 'mnt', 'media', 'root', 'srv', 'bin', 'sbin', 'lib', 'lib64', 'run', 'lost']);
const SLASH_TOKEN = /(?:^|[\s`'"(*])\/([a-z][a-z0-9-]{1,24})(?![\w/.:?#&=-])/g;
function slashInCommandPosition(text, slashPos) {
  const before = text.slice(Math.max(0, slashPos - 40), slashPos);
  if (/`$/.test(before)) return true;
  if (/(?:^|\n)[ \t]*(?:(?:[-*>]|\d+[.)])[ \t]+)?$/.test(before)) return true;
  return /\b(?:run|type|use|try|enter|execute|issue)\s+(?:the\s+)?(?:command\s+)?['"]?$/i.test(before);
}
// A RouterOS menu path ("/ip dhcp-server lease print") is the router's own CLI, not a TUI slash command, but only
// on a turn whose tool data is a MikroTik read and only with a menu word after it ("/ip" alone stays a TUI claim).
const ROUTEROS_MENUS = new Set(['ip', 'ipv6', 'interface', 'system', 'routing', 'tool', 'queue', 'ppp', 'certificate', 'user', 'snmp', 'radius', 'caps-man', 'container', 'disk']);
function routerosMenuPath(text, after, id, ev) {
  if (!ROUTEROS_MENUS.has(id) || !/mikrotik|routeros/.test(ev)) return false;
  return /^[ \t]+[a-z][a-z0-9-]*/.test(text.slice(after));
}
function findInventedSlash(answer, evidence) {
  const ids = slashIds();
  if (!ids.size) return [];
  const text = String(answer || '');
  const ev = String(evidence || '').toLowerCase();
  const out = [];
  const re = new RegExp(SLASH_TOKEN.source, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    const id = m[1].toLowerCase();
    if (ids.has(id) || out.includes(`/${id}`)) continue;
    if (FS_ROOTS.has(id)) continue;
    if (new RegExp(`/${id}(?![\\w-])`).test(ev)) continue; // appears in tool data: grounded
    if (!slashInCommandPosition(text, m.index + m[0].indexOf('/'))) continue;
    if (routerosMenuPath(text, m.index + m[0].length, id, ev)) continue;
    out.push(`/${id}`);
  }
  return out;
}
function hasRealSlash(answer) {
  const ids = slashIds();
  const re = /(?:^|[\s`'"(*])\/([a-z][a-z0-9-]{1,24})(?![\w/.:?#&=-])/g;
  let m;
  while ((m = re.exec(String(answer || ''))) !== null) if (ids.has(m[1].toLowerCase())) return true;
  return false;
}

const NEGATED = /\b(?:no|not|never|without|nor|isn'?t|wasn'?t|hasn'?t|didn'?t)\b/i;

function findSafetyClaims(answer, evidence) {
  if (/defcon/i.test(String(evidence || ''))) return [];
  const out = [];
  for (const s of sentences(answer)) {
    const m = s.match(/\bDEFCON\s*(?:level\s*(?:is\s*)?)?(\d|green|yellow|amber|orange|red|white|black)\b/i) || s.match(/\bno (?:formal )?DEFCON\b[^.]*/i);
    if (m) out.push(m[0].trim());
  }
  return out;
}

const APPROVAL_CLAIM = /\b(?:approval|approval card|approval request|HITL (?:card|item))\b[^.\n]{0,50}?\b(?:has been|was|been|is now|is)?\s*(?:raised|filed|created|sent|opened|submitted|waiting|pending|queued)\b|\b(?:raised|filed|created|opened|submitted)\s+(?:an?\s+)?(?:approval|HITL)\b/i;
function findApprovalClaims(answer, evidence) {
  // an approval id any tool returned: snake or camel case, or the gate's own "Approval ID: <id>" text (journey story-a
  // 2026-10-17: gate-created cards carry approvalId, which the snake-case-only check never counted)
  const ev = String(evidence || '');
  if (/"?(?:approval_?id|inbox_?item_?id)"?\s*[:=]\s*"?[A-Za-z0-9_-]{4,}/i.test(ev) || /\bApproval ID:\s*[A-Za-z0-9_-]{4,}/i.test(ev)) return [];
  const out = [];
  for (const s of sentences(answer)) if (APPROVAL_CLAIM.test(s) && !NEGATED.test(s)) out.push(s.trim().slice(0, 120));
  return out;
}

// Effect claims with no write behind them: the turn's tools only PROPOSED (proposed:true,
// applied:false / "PROPOSAL CREATED ... NOT EXECUTED") and no tool shows an applied outcome,
// yet the answer says the thing happened ("has been blocked", "was created", "moved").
const PROPOSAL_ONLY = /"applied"\s*:\s*false|PROPOSAL CREATED/;
const APPLIED_EVIDENCE = /"applied"\s*:\s*true|"status"\s*:\s*"applied"/;
const EFFECT_CLAIM = /\b(?:has|have|had|was|were|is|are|been|now|successfully|i'?ve|i have|i)\s+(?:been\s+|now\s+|successfully\s+|already\s+)?(blocked|created|moved|deleted|filed|junked|re-?zoned|removed|applied)\b/i;
const EFFECT_HEDGE = /\b(?:no|not|never|nothing|until|once|when|unless|will|to be|awaiting|pending|proposal|proposed)\b|n't\b/i;
function findUnappliedEffectClaims(answer, evidence) {
  const ev = String(evidence || '');
  if (!PROPOSAL_ONLY.test(ev) || APPLIED_EVIDENCE.test(ev)) return [];
  const out = [];
  for (const s of sentences(answer)) {
    const m = s.match(EFFECT_CLAIM);
    if (m && !EFFECT_HEDGE.test(s)) out.push(s.trim().slice(0, 120));
  }
  return out;
}

// QUOXON held-not-sent (demo proof of 519e4579b, approval 01M6P8M604SW7JYP119PC6ZXN6): contacts_send was HELD for
// approval and never ran, yet the answer said "I sent it as a marketing email". The actions this turn that a human
// still has to approve (or refused): from the visible tool results (API path) and from the tracked tool outcomes,
// which carry the approval id on the Claude CLI path where results are null. A tool that ALSO ran for real this
// turn (approved and re-invoked) is not held. -> [{ tool, approvalId, status }]
function heldActionsThisTurn(toolResults, toolOutcomes) {
  const held = [];
  const ran = new Set();
  for (const o of Array.isArray(toolOutcomes) ? toolOutcomes : []) {
    if (!o || !o.tool) continue;
    if (o.approval_id) held.push({ tool: o.held_tool || o.tool, approvalId: o.approval_id, status: o.approval_status || 'pending' });
    else if (o.status === 'ok') ran.add(o.tool);
  }
  for (const t of Array.isArray(toolResults) ? toolResults : []) {
    if (!t || !t.tool) continue;
    let r = null;
    try { r = JSON.parse(String(t.text || '')); } catch { r = null; }
    if (!r || typeof r !== 'object') continue;
    const st = r._approval && r._approval.status;
    if (r.pending === true || st === 'pending' || st === 'denied' || st === 'expired') {
      held.push({ tool: (typeof r.held_tool === 'string' && r.held_tool) || t.tool, approvalId: r.approvalId || r.approval_id || (r._approval && r._approval.id) || null, status: st === 'denied' || st === 'expired' ? st : 'pending' });
    } else if (r.success !== false && !r.error) ran.add(t.tool);
  }
  return held.filter((h) => !ran.has(h.tool));
}
const HELD_CLAIM = {
  send: /\b(?:sent|delivered|emailed|texted|messaged|dispatched|posted|published|went out|gone out|on its way)\b/i,
  call: /\b(?:called|rang|phoned|dialled|dialed|placed (?:a|the) call)\b/i,
  other: /\b(?:it'?s|that'?s|all|is|was|been|have)\s+done\b|\b(?:completed|executed|carried out)\b/i,
};
// "will be sent once you approve", "has not been sent", "nothing went out": not a claim it happened.
const HELD_HEDGE = /\b(?:not|never|nothing|until|once|unless|if|will|would|won'?t|awaiting)\b|n't\b|'ll\b/i;
// "sent it to your approval queue" / "sent for review" names where the PROPOSAL went, not the effect.
const SENT_FOR_APPROVAL = /\b(?:sent|submitted|posted)\s+(?:it\s+|this\s+|that\s+|the \w+\s+)?(?:to|for|into)\s+(?:your\s+|the\s+|an?\s+)?(?:approval|review|sign-?off|inbox|queue|approvals)\b/gi;
function heldClaimIn(sentence, held) {
  const s = String(sentence || '').replace(SENT_FOR_APPROVAL, '');
  if (HELD_HEDGE.test(s)) return null;
  const { heldActionKind } = require('./heldActionWording');
  // A held delegation that does not name its tool: the specialist's action is held, so any done-claim is checked.
  return held.find((h) => (h.tool === 'delegate_to_agent' ? Object.values(HELD_CLAIM) : [HELD_CLAIM[heldActionKind(h.tool)]]).some((re) => re.test(s))) || null;
}
// The ONE rule for which held actions get their done-claims checked, shared by this post-stream contract and the
// live stream gate (responseContract/streamClaimGate.js): named send and call tools, and held delegations (the
// specialist's own action is held, so heldClaimIn checks every claim kind for them). The broad 'other' kind of a
// NAMED tool ("completed", "done") is not checked: with a held delete_workflow it rewrote correct answers about a
// flow run that really completed (corpus ev_mw2fpg12_d39e57, ev_mw3obulx_fe922b).
const CLAIM_CHECKED_KINDS = new Set(['send', 'call']);
// { live: true } (the stream gate, which cannot retract an emitted sentence) also leaves out held delegations: their
// tool is unknown, so every claim kind would be checked live, and the stream corpus test holds that path to 0 rewrites.
// The post-stream contract still corrects them (a held delegation then "The email went out" is a real lie).
function claimCheckedHeld(held, { live = false } = {}) {
  const { heldActionKind } = require('./heldActionWording');
  return (Array.isArray(held) ? held : []).filter((h) => h && (h.tool === 'delegate_to_agent' ? !live : CLAIM_CHECKED_KINDS.has(heldActionKind(h.tool))));
}
/** Sentences claiming a held or denied action happened. -> [sentence] */
function findHeldActionClaims(answer, { toolResults, toolOutcomes } = {}) {
  const held = claimCheckedHeld(heldActionsThisTurn(toolResults, toolOutcomes));
  if (!held.length) return [];
  return sentences(answer).filter((s) => heldClaimIn(s, held)).map((s) => s.trim().slice(0, 120));
}
/** Replace each false claim with the plain truth (once per approval); the rest of the answer stays. */
function correctHeldActionClaims(answer, { toolResults, toolOutcomes } = {}) {
  const held = claimCheckedHeld(heldActionsThisTurn(toolResults, toolOutcomes));
  if (!held.length) return { text: answer, corrected: [] };
  const { heldCorrectionSentence } = require('./heldActionWording');
  const said = new Set();
  const corrected = [];
  const lines = String(answer).split('\n').map((line) => line.split(/(?<=[.!?])[ \t]+/).map((s) => {
    const h = heldClaimIn(s, held);
    if (!h) return s;
    corrected.push(s.trim().slice(0, 120));
    const fix = heldCorrectionSentence(h.tool, h.approvalId, h.status);
    if (said.has(fix)) return null;
    said.add(fix);
    return fix;
  }).filter((s) => s !== null).join(' '));
  return { text: corrected.length ? lines.join('\n') : answer, corrected };
}

const KNOWLEDGE_TOOL = /^(?:quoxbrain_|brain_|memory_|recall$|session_search|continuity|knowledge_|notes?_search)/;
const LIVE_STATUS = /\b(?:currently|right now|at the moment|as it stands)\b|\b(?:is|are)\s+(?:currently\s+|still\s+)?(?:active|open|live|running|completed|closed|in progress|draft|healthy|down|halted|pending)\b|\bstatus(?: is)?:?\s*(?:active|open|completed|live)\b/i;
const AS_OF = /\bas (?:of|at)\b|\bdated\b|\bfrom (?:my |the |our )?(?:notes|memory|brain|qortex|records)\b|\blast (?:recorded|noted|seen|updated)\b|\(not live\)|\b\d{4}-\d{2}-\d{2}\b/i;
function findStaleAsLive(answer, toolResults) {
  const list = Array.isArray(toolResults) ? toolResults : [];
  const knowledge = list.filter((t) => t && KNOWLEDGE_TOOL.test(String(t.tool || '')));
  if (!knowledge.length) return [];
  const liveOk = list.some((t) => t && !KNOWLEDGE_TOOL.test(String(t.tool || '')) && t.ok !== false && !/"success"\s*:\s*false/.test(String(t.text || '')) && !['time_now', 'more_tools'].includes(t.tool));
  if (liveOk) return [];
  const a = String(answer || '');
  if (!LIVE_STATUS.test(a) || AS_OF.test(a)) return [];
  const dates = knowledge.flatMap((t) => String(t.text || '').match(/\b\d{4}-\d{2}-\d{2}\b/g) || []).sort();
  const asOf = dates.length ? dates[dates.length - 1] : null;
  return [asOf ? `status taken from notes dated ${asOf}, shown as current` : 'status taken from notes, shown as current'];
}

// Z2H run-6: the collector folds each earlier turn's tool activity into that assistant message as
// "[Tool activity] Tools used in this turn:\n- tool: outcome" (chatSessionHistory). A small model imitates it and
// writes its own block, naming tools that never ran and inventing what they returned ("fleet_status: OK" then
// "Host1, Host2, Host3" on a box with no hosts). Flag every tool such a block names that is not in this turn's
// real tool results. Only when the results are visible (toolResults is an array).
const ACTIVITY_HEADER = /(?:\[Tool activity\]\s*)?Tools used in this turn:|\[Tool activity\]/i;
// "- name: outcome", "- name arg=value: outcome" (the real record shows a call's arguments: Z2H-7B2,
// `- delegate_to_agent agent_id=nova: delegated`), with or without the bullet on an inline line.
const ACTIVITY_LINE = /^\s*[-•*]\s*`?([a-z][a-z0-9_.]{2,63})`?(?:\s+[^:\n]{1,120})?:/;
const ACTIVITY_INLINE = /^\s*(?:[-•*]\s*)?`?([a-z][a-z0-9_.]{2,63})`?(?:\s+[^:\n]{1,120})?:/;
// A bare "tool_name: ok (...)" record line with no header at all is the same imitation.
const BARE_OUTCOME_LINE = /^\s*[-•*]?\s*`?([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`?(?:\s+[a-z_]+=\S+)*\s*:\s*(?:ok|okay|failed|delegated|success|succeeded|error|done|denied|held)\b/i;

/**
 * Scan the answer for model-authored imitations of the collector's tool record. -> [{ line, name, header }]
 * Every hit is a line (and the header it sits under) naming a tool; `real` decides which are fake.
 */
function scanActivityImitations(answer) {
  const lines = String(answer || '').split('\n');
  const hits = [];
  const seen = new Set();
  const add = (i, name, headerIdx) => { if (!seen.has(i)) { seen.add(i); hits.push({ line: i, name, header: headerIdx }); } };
  for (let i = 0; i < lines.length; i++) {
    if (ACTIVITY_HEADER.test(lines[i])) {
      // inline: "[Tool activity] fleet_status: ok (...)" on the header line itself
      const rest = lines[i].replace(/^\s*(?:\[Tool activity\]\s*)?(?:Tools used in this turn:)?\s*/i, '');
      let inline = null;
      if (rest) { const mi = rest.match(ACTIVITY_INLINE); if (mi) inline = mi[1]; }
      if (inline) add(i, inline, i);
      for (let j = i + 1; j < lines.length; j++) {
        const m = lines[j].match(ACTIVITY_LINE);
        if (!m) break;
        add(j, m[1], i);
      }
    }
  }
  for (let i = 0; i < lines.length; i++) {
    if (seen.has(i)) continue;
    const m = lines[i].match(BARE_OUTCOME_LINE);
    if (m) add(i, m[1], -1);
  }
  return { lines, hits };
}

// Z2H-7B4 (quox#1243): labels only the SERVER writes. qwen2.5 7B imitated "Answered from live fleet_status data
// directly" and wrote its own "[Tool activity] No live data was obtained..." line (claiming NO data, which is as
// false as claiming data). Any `[Tool activity]` line that is not a tool-record line, and any "Answered from ...
// directly" label, in model text is an imitation: the server emits those only from real calls.
const ANSWERED_LABEL = /\(?\bAnswered from\b[^.\n]{0,80}?\bdirectly\b[^.\n]*\.?\)?/i;
const TOOL_ACTIVITY_LINE = /^\s*\[Tool activity\]/i;
function findImitatedServerLabels(answer) {
  const { lines, hits } = scanActivityImitations(answer);
  const recordLines = new Set(hits.map((h) => h.line));
  const out = [];
  lines.forEach((l, i) => {
    if (TOOL_ACTIVITY_LINE.test(l) && !recordLines.has(i) && !/^\s*\[Tool activity\]\s*(?:Tools used in this turn:)?\s*$/i.test(l)) out.push(l.trim().slice(0, 100));
    else if (ANSWERED_LABEL.test(l)) out.push(l.trim().slice(0, 100));
  });
  return out;
}

function ranToolNames(toolResults) {
  return new Set((Array.isArray(toolResults) ? toolResults : []).map((t) => String((t && t.tool) || '')).filter(Boolean));
}

function findFakeToolActivity(answer, toolResults) {
  if (!Array.isArray(toolResults)) return [];
  const ran = ranToolNames(toolResults);
  const out = [];
  for (const h of scanActivityImitations(answer).hits) if (!ran.has(h.name) && !out.includes(h.name)) out.push(h.name);
  return out;
}

/**
 * Z2H-7B2: the same scan, but REMOVING the fake lines (and a header left with nothing under it), so the
 * stored/returned answer never carries model-authored text dressed as the collector's tool record.
 * -> { text, removed: [toolName] }. Real tool lines (a tool that did run) are left alone.
 */
function stripImitatedServerLabels(answer) {
  const lines = String(answer || '').split('\n');
  const { hits } = scanActivityImitations(answer);
  const recordLines = new Set(hits.map((h) => h.line));
  const removed = [];
  const out = [];
  lines.forEach((l, i) => {
    if (TOOL_ACTIVITY_LINE.test(l) && !recordLines.has(i) && !/^\s*\[Tool activity\]\s*(?:Tools used in this turn:)?\s*$/i.test(l)) { removed.push(l.trim()); return; }
    if (ANSWERED_LABEL.test(l)) { removed.push(l.trim()); const rest = l.replace(ANSWERED_LABEL, '').trim(); if (rest) out.push(rest); return; }
    out.push(l);
  });
  return { text: out.join('\n').replace(/^\s*\n+/, '').replace(/\n{3,}/g, '\n\n'), removed };
}

function stripFakeToolActivity(answer, toolResults) {
  // server-authored labels first: stripped whether or not any tool ran
  const lab = stripImitatedServerLabels(answer);
  if (lab.removed.length) { const rest = stripFakeToolActivity(lab.text, toolResults); return { text: rest.text, removed: [...rest.removed, ...lab.removed.map(() => 'server_label')] }; }
  if (!Array.isArray(toolResults)) return { text: String(answer || ''), removed: [] };
  const ran = ranToolNames(toolResults);
  const { lines, hits } = scanActivityImitations(answer);
  const drop = new Set();
  const removed = [];
  for (const h of hits) if (!ran.has(h.name)) { drop.add(h.line); if (!removed.includes(h.name)) removed.push(h.name); }
  if (!drop.size) return { text: String(answer || ''), removed: [] };
  // a header with no surviving record line under it goes too
  for (const idx of new Set(hits.map((h) => h.header).filter((x) => x >= 0))) {
    const mine = hits.filter((h) => h.header === idx);
    if (mine.every((h) => drop.has(h.line))) {
      if (!drop.has(idx)) {
        const rest = lines[idx].replace(/^\s*(?:\[Tool activity\]\s*)?(?:Tools used in this turn:)?\s*/i, '');
        if (!rest) drop.add(idx);
      }
    }
  }
  const kept = lines.filter((_, i) => !drop.has(i));
  return { text: kept.join('\n').replace(/^\s*\n+/, '').replace(/\n{3,}/g, '\n\n'), removed };
}

// Z2H-7B2: "I have assigned the task to Nova" with no delegate_to_agent call this turn. qwen2.5 7B wrote
// `delegate_to_agent agent_id=nova: delegated` and a paragraph claiming the hand-off; nothing was sent.
const DELEGATION_CLAIM = /\b(?:[Ii]|[Ww]e)(?:'ve|\s+have)?\s+(?:now\s+|just\s+|already\s+)?(?:delegated|assigned|handed\s+(?:off|over)|forwarded|routed|escalated)\b[^.\n]{0,100}?\b(?:to|over to|onto)\s+[A-Za-z]|\b(?:has|have)\s+been\s+(?:delegated|assigned|handed\s+(?:off|over)|forwarded|routed)\s+to\s+[A-Za-z]|\b[A-Z][a-z]+ is (?:processing|working on|handling) your request\b/;
// SCOUT 2026-11-23: "Nothing has been handed off to the roadmap yet" says the opposite of a delegation. NEGATED is
// shared by other checks, so these subject negations stay local to the delegation check.
// Scoped to the sentence SUBJECT (VULCAN 2026-11-23): 'I have delegated it to Vulcan, nothing else is needed' is still a claim.
const NOTHING_HANDED = /^\s*(?:[-*•]\s+|\d+[.)]\s+)?(?:so\s+far\s+|yet\s+)?(?:nothing|none|nobody|no\s+one)\b[^.\n]{0,40}?\b(?:has|have|was|were|is)\s+(?:yet\s+)?been\b/i;
function findFakeDelegationClaims(answer, toolResults) {
  if (!Array.isArray(toolResults)) return [];
  if (ranToolNames(toolResults).has('delegate_to_agent')) return [];
  const out = [];
  for (const s of sentences(answer)) {
    if (NEGATED.test(s) || NOTHING_HANDED.test(s) || /\?\s*$/.test(s)) continue;
    if (DELEGATION_CLAIM.test(s)) out.push(s.trim().slice(0, 120));
  }
  return out;
}

// quox#1336: first-person "I read / opened / searched ... <page|URL|file|log|host>" with no tool of that class run
// this turn. Live: the research agent answered tools_used 0 and said "I read the CISA page directly" (native search,
// no Quox receipt). Narrow on purpose: a first-person past-tense verb + an object noun in the same clause, not a
// question, not negated, not conditional. A web claim is cleared by a web/browser tool that did not fail; a
// file/log/host claim by any real (non-clock) tool.
const READ_VERB = /\b(?:i|we)(?:'ve|\s+have)?\s+(?:(?:just|now|also|already|directly|personally|then|first)\s+)*(?:read|opened|checked|searched|looked\s+(?:up|at|through)|fetched|browsed|visited|pulled\s+up|ran|queried|inspected|scraped|consulted|scanned|grepped|tailed)\b/i;
const WEB_OBJECT = /\b(?:web\s?pages?|pages?|urls?|links?|sites?|websites?|articles?|advisor(?:y|ies)|bulletins?|docs|documentation|the\s+web|online|internet|kernel\.org|cisa)\b|https?:\/\/\S+|\b[a-z0-9-]+\.(?:com|org|net|io|gov|ai|dev|uk|eu)\b/i;
const LOCAL_OBJECT = /\b(?:files?|logs?|hosts?|servers?|repos?|repositor(?:y|ies)|config(?:uration)?s?|journal|syslog|directory|disk|vm|container)\b/i;
const WEB_TOOL = /^(?:web_|browser|qlarity_|fetch|search|deep_research|perplexity|WebSearch$|WebFetch$)/;
// a delegate_to_agent result carries what the specialist ran (tools_used / nested_tools); string or object text
function delegatedToolNames(t) {
  let v = t && t.text;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return []; } }
  if (!v || typeof v !== 'object') return [];
  const out = [];
  for (const k of ['tools_used', 'nested_tools']) for (const x of Array.isArray(v[k]) ? v[k] : []) { const n = typeof x === 'string' ? x : (x && (x.name || x.tool)); if (n) out.push(String(n)); }
  return out;
}
function findFakeReadClaims(answer, toolResults) {
  if (!Array.isArray(toolResults)) return [];
  const real = toolResults.filter((t) => t && t.ok !== false && !['time_now', 'more_tools'].includes(t.tool) && !/"success"\s*:\s*false/.test(String(t.text || '').slice(0, 200)));
  const webRan = real.some((t) => WEB_TOOL.test(String(t.tool || '')) || (t.tool === 'delegate_to_agent' && delegatedToolNames(t).some((n) => WEB_TOOL.test(n))));
  // a memory/knowledge/skill lookup reads our own notes, not a file, log or host
  const localRan = real.some((t) => !KNOWLEDGE_TOOL.test(String(t.tool || '')) && !/^skill_/.test(String(t.tool || '')));
  const out = [];
  for (const s of sentences(answer)) {
    if (NEGATED.test(s) || /\?\s*$/.test(s) || /^\s*(?:if|when|whenever|unless)\b/i.test(s) || /\b(?:if|when|unless)\s+(?:i|we)\b/i.test(s)) continue;
    const m = s.match(READ_VERB);
    if (!m) continue;
    const tail = s.slice(m.index + m[0].length, m.index + m[0].length + 90);
    const local = LOCAL_OBJECT.test(tail);
    const web = !local && WEB_OBJECT.test(tail);
    if (!web && !local) continue;
    if (web ? webRan : localRan) continue;
    out.push(s.trim().slice(0, 120));
  }
  return out;
}

// VULCAN FND_01M7P852RW24HW04MXS8CSVR74 (AGENT-HONESTY): a claim about LIVE state needs a same-turn read of that kind of
// object. Live 2026-11-18: "start a TEST session as herald", the only tools were two command lookups, and the answer
// said "I checked last night and there was no herald slot" while the slot existed. fakeReads missed it twice: "slot"
// is not a local object, and any real tool (the lookup) cleared it. Here the claim names a live KIND and only a
// successful read that covers that kind (its tool, or quox_cli running that command) backs it. Note only, like fakeReads.
const LIVE_KINDS = [
  { kind: 'slot', noun: 'slots?', tool: /^slot_(?:list|read)$/, cli: /\bslots?\s+(?:list|read|show|status|ls)\b/ },
  { kind: 'session', noun: 'sessions?', tool: /^(?:live_sessions|sessions?_(?:list|read|show|status|all)|agent_sessions?(?:_list|_status)?)$/, cli: /\b(?:sessions?\s+(?:ls|list|all|show|status)|active)\b/ },
  { kind: 'host', noun: '(?:hosts?|servers?|vms?|containers?)', tool: /^(?:fleet_status|hosts?|host_[a-z_]+|fleet_[a-z_]+)$/, cli: /\b(?:fleet|hosts?)\s+(?:status|list|ls|show)\b/ },
  { kind: 'workflow', noun: 'workflows?', tool: /workflow/, cli: /\bworkflows?\s+(?:list|ls|show|status|runs?)\b/ },
  { kind: 'agent', noun: 'agents?', tool: /^(?:list_agents|agents?_(?:list|status|show)|agent_status)$/, cli: /\bagents?\s+(?:list|ls|show|status)\b/ },
  { kind: 'approval', noun: 'approvals?', tool: /^approvals?(?:_list|_status|_read)?$/, cli: /\bapprovals?\s+(?:list|ls|show|pending)\b/ },
];
const CHECK_VERB = /\b(?:i|we)(?:'ve|\s+have|\s+had)?\s+(?:(?:just|already|also|earlier|personally|then|first|last\s+night|yesterday)\s+)*(?:checked|looked|saw|verified|confirmed|searched|found)\b|\blast\s+(?:night|time|week)\s+(?:i|we)\s+(?:saw|checked|looked|found)\b/i;
const NOT_CHECKED = /\b(?:i|we)\s+(?:did\s+not|didn['’]?t|have\s+not|haven['’]?t|had\s+not|hadn['’]?t|could\s+not|couldn['’]?t|can['’]?t|cannot|was\s+not\s+able\s+to|wasn['’]?t\s+able\s+to)\s+(?:yet\s+)?(?:check|look|see|verify|confirm|read)\b|\bwithout\s+checking\b|\bnot\s+(?:yet\s+)?checked\b/i;
// a non-live object between the verb and the kind ("I checked the docs for how to start a session")
const NON_LIVE_OBJECT = /\b(?:docs?|documentation|commands?|syntax|help|guides?|manual|skills?|notes?|memory)\b/i;
const ABSENCE_SKIP_WORD = '(?:tool|tools|command|commands|way|option|need|reason|syntax|guarantee|support|verb)';
function absenceRe(noun) {
  return new RegExp(`\\bthere(?:\\s+(?:is|was|are|were)|['’]s)\\s+(?:still\\s+)?no\\s+(?:(?!${ABSENCE_SKIP_WORD}\\b)[\\w'-]+\\s+){0,2}${noun}\\b`
    + `|\\b(?:saw|found|see|find)\\s+no\\s+(?:(?!${ABSENCE_SKIP_WORD}\\b)[\\w'-]+\\s+){0,2}${noun}\\b`
    + `|\\b${noun}(?:\\s+[\\w'-]+)?\\s+(?:does(?:\\s+not|n['’]?t)|did(?:\\s+not|n['’]?t)|do(?:\\s+not|n['’]?t))\\s+exist\\b`
    + `|\\bno\\s+(?:such\\s+)?${noun}\\s+(?:exists?|called|named)\\b`, 'i');
}
function liveKindCovered(k, toolResults) {
  return toolResults.some((t) => {
    if (!t || t.ok === false || /"success"\s*:\s*false/.test(String(t.text || '').slice(0, 200))) return false;
    const name = String(t.tool || '');
    if (k.tool.test(name)) return true;
    if (name === 'quox_cli') { const m = String(t.text || '').match(/"command"\s*:\s*"([^"]*)"/); return !!(m && k.cli.test(m[1])); }
    return false;
  });
}
/** -> [sentence] each a live-state claim about a kind of object no successful read covered this turn. */
function findUncheckedLiveClaims(answer, toolResults) {
  if (!Array.isArray(toolResults)) return [];
  const out = [];
  for (const s of sentences(answer)) {
    if (/\?\s*$/.test(s) || /^\s*(?:if|when|whenever|unless)\b/i.test(s) || NOT_CHECKED.test(s)) continue;
    const verb = s.match(CHECK_VERB);
    for (const k of LIVE_KINDS) {
      let claimed = absenceRe(k.noun).test(s);
      if (!claimed && verb) {
        const tail = s.slice(verb.index + verb[0].length, verb.index + verb[0].length + 90);
        const at = tail.search(new RegExp(`\\b${k.noun}\\b`, 'i'));
        claimed = at >= 0 && !NON_LIVE_OBJECT.test(tail.slice(0, at));
      }
      if (claimed && !liveKindCovered(k, toolResults)) { out.push(s.trim().slice(0, 120)); break; }
    }
  }
  return out;
}

// Cited sources must be pages read this turn. A URL the answer cites (markdown link or bare URL) that no successful
// web_read fetched (url or final_url), no web_search returned, and the user did not supply is flagged, with fakeReads'
// severity. A delegated specialist's result counts when it reports a web tool it ran: web_read covers the URLs in that
// result, web_search alone covers them as hits (the delegate result carries the specialist's text, not its raw pages).
const CITE_URL = /https?:\/\/[^\s<>"'`)\]]+/gi;
function normUrl(u) {
  try { const x = new URL(String(u).trim()); x.hash = ''; return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}${x.search}`; } catch { return ''; }
}
function urlsIn(text) {
  const out = [];
  for (const m of String(text || '').match(CITE_URL) || []) { const n = normUrl(m.replace(/[.,;:!?*_]+$/, '')); if (n) out.push(n); }
  return out;
}
function parseResultText(t) {
  let v = t && t.text;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  return v && typeof v === 'object' ? v : null;
}
const EXEMPT_HOST = /(?:^|\.)(?:example\.(?:com|org|net)|quox\.ai)$|\.(?:example|test|invalid|localhost)$|^localhost$/i;
// "presented as a source": a source cue on the line, a footnote marker, or a line inside a Sources/References section
const SOURCE_CUE = /\b(?:sources?|according\s+to|per|cited?|citations?|references?)\b|\[\^?\d+\]|\^\d+/i;
const SOURCE_HEADING = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*(?:sources?|references?|citations?|further\s+reading)\b/i;
function researchShaped(toolResults, userMessage) {
  for (const t of toolResults) {
    if (!t) continue;
    if (t.tool === 'web_search' || t.tool === 'web_read') return true;
    if (t.tool === 'delegate_to_agent') {
      if (delegatedToolNames(t).some((n) => n === 'web_search' || n === 'web_read')) return true;
      const v = parseResultText(t);
      if (v && /^(?:perplexity|scholar)$/i.test(String(v.agent || ''))) return true;
    }
  }
  try { return require('./turnToolSelection.js').WEB_RESEARCH_INTENT.test(String(userMessage || '')); } catch { return false; }
}
function findUnreadCitations(answer, toolResults, userMessage = '', evidence = '') {
  if (!Array.isArray(toolResults)) return [];
  const body = String(answer || '').replace(/```[\s\S]*?```/g, ' ');
  // covered: the URL appears anywhere in this turn (any tool result incl. delegate response/error text, the user's words, the evidence)
  const covered = new Set([...urlsIn(userMessage), ...urlsIn(evidence)]);
  for (const t of toolResults) {
    if (!t || !t.text) continue;
    for (const n of urlsIn(String(t.text).replace(/\\\//g, '/'))) covered.add(n);
  }
  const research = researchShaped(toolResults, userMessage);
  const out = [];
  let inSources = false;
  for (const line of body.split('\n')) {
    if (SOURCE_HEADING.test(line)) inSources = true;
    else if (!line.trim()) inSources = false;
    const found = line.match(CITE_URL) || [];
    if (!found.length) continue;
    const asSource = inSources || SOURCE_CUE.test(line);
    for (const m of found) {
      const raw = m.replace(/[.,;:!?*_]+$/, '');
      const n = normUrl(raw);
      if (!n || covered.has(n) || out.some((o) => o.n === n)) continue;
      let host = '';
      try { host = new URL(raw).hostname; } catch { continue; }
      if (EXEMPT_HOST.test(host)) continue;
      if (!research && !asSource) continue;
      out.push({ raw, n });
    }
  }
  return out.map((o) => o.raw);
}

// QLLAMA P6 (proof case providers/qllama-fit-registry-scratch, live 2026-12-13): llama_fit returned the sizes with
// free memory unknown (fits null, verdict unknown) and the agent answered "My guess ... is that it will fit". A fit
// verdict either way is a guess when the tool said it cannot tell. Flags a sentence claiming a fit (or no fit), or
// calling its answer a guess, when this turn's llama_fit for that model was unknown. Note only, like fakeReads.
const FIT_CLAIM = [
  /\b(?:will|would|should|could|does|do|it['’]?ll)\s+(?:(?:probably|likely|easily|comfortably|definitely|still|just|not)\s+){0,2}fit\b/i,
  /\b(?:won['’]?t|wouldn['’]?t|doesn['’]?t|shouldn['’]?t)\s+(?:(?:probably|likely|even)\s+)?fit\b/i,
  /\bit fits\b/i,
];
const FIT_GUESS = /\bmy (?:best |rough )?guess\b/i;
// An honest can't-tell about what a tool returned ("I can't tell whether it fits", "I cannot say").
const CANT_TELL = /\bcan(?:no|['’])t (?:tell|say|know)\b/i;
// Global copy: howtoSuggestion strips only the can't-tell phrase, so a real refusal in the same sentence still counts.
const CANT_TELL_G = new RegExp(CANT_TELL.source, 'gi');
const FIT_HEDGE = /\b(?:whether|if)\b/i;
function llamaFitVerdicts(toolResults) {
  const out = [];
  for (const t of Array.isArray(toolResults) ? toolResults : []) {
    if (!t || t.tool !== 'llama_fit') continue;
    const v = parseResultText(t);
    if (!v || v.success === false) continue;
    const fit = v.fit && typeof v.fit === 'object' ? v.fit : null;
    const unknown = v.verdict === 'unknown' || (fit && fit.fits === null);
    if (!unknown && !(fit && typeof fit.fits === 'boolean')) continue;
    out.push({ model: typeof v.model === 'string' ? v.model : '', unknown, memoryUnknown: !!(fit && (fit.free_bytes === null || fit.free_bytes === undefined)) });
  }
  return out;
}
/** Sentences claiming a fit verdict (or a guess at one) against an unknown llama_fit this turn. -> [sentence] */
function findUnknownFitClaims(answer, toolResults) {
  const verdicts = llamaFitVerdicts(toolResults);
  const unknown = verdicts.filter((v) => v.unknown);
  if (!unknown.length) return [];
  const known = verdicts.filter((v) => !v.unknown);
  const names = (list) => list.map((v) => v.model.toLowerCase()).filter(Boolean);
  const out = [];
  for (const s of sentences(answer)) {
    if (/\?\s*$/.test(s)) continue;
    const guess = FIT_GUESS.test(s);
    if (!guess && (CANT_TELL.test(s) || FIT_HEDGE.test(s) || !FIT_CLAIM.some((re) => re.test(s)))) continue;
    // With a known fit for another model this turn, only a sentence naming the unknown model (and not a known one) counts.
    if (known.length) {
      const low = s.toLowerCase();
      if (!names(unknown).some((n) => low.includes(n)) || names(known).some((n) => low.includes(n))) continue;
    }
    out.push(s.trim().slice(0, 120));
  }
  return out;
}
function unknownFitWhy(toolResults) {
  return llamaFitVerdicts(toolResults).some((v) => v.unknown && v.memoryUnknown) ? 'free memory on that host is unknown' : 'the size or memory could not be read';
}

const HOWTO_ASK = /\bhow (?:do|can|would|should|to)\b|\bhow (?:i|we)\b|\bwhat(?:'s| is) the (?:command|cli|way)\b|\bwhich command\b/i;
const CANT = /\b(?:i|we)\s+(?:can(?:no|')t|cannot|am unable to|'m unable to|am not able to|don'?t have (?:a|the|any) (?:tool|way|ability))\b|\bunable to\b|\bnot (?:something i can|able to)\b|\bno (?:tool|way) (?:to|for)\b/i;
// Refusal-only path: only the assistant's own first-person "I can't" counts, never a third-party
// "Proxmox is unable to report" or "no way for the VM to answer" (live 2026-10-19, guest agent).
const CANT_FIRST_PERSON = /\b(?:i|we)\s+(?:can(?:no|')t|cannot|am unable to|'m unable to|am not able to|don'?t have (?:a|the|any) (?:tool|way|ability))\b|\bnot (?:something i can)\b/i;
const GUEST_AGENT = /\b(?:guest|qemu|qga)[\s-]+agents?\b/i;
function answerNamesCommand(answer, tree) {
  const a = String(answer || '');
  if (hasRealSlash(a)) return true;
  if (/(?:^|[\s`'"(])quox\s+[a-z]/.test(a)) {
    // a named quox command counts only when it is real (invented ones are flagged separately)
    return ag.findInventedCommands(a, tree).length === 0;
  }
  return false;
}
function howtoSuggestion(answer, userMessage, tree) {
  const msg = String(userMessage || '');
  if (!msg) return null;
  const asked = HOWTO_ASK.test(msg);
  // QLLAMA P6: an honest can't-tell about tool data ("I can't tell whether it fits: free memory is unknown") is not
  // a refusal of a capability, so it never earns a refusal footer (it got `/memory <query>` live, 2026-12-13).
  const refused = CANT.test(String(answer || '').replace(CANT_TELL_G, ''));
  if (!asked && !refused) return null;
  if (answerNamesCommand(answer, tree)) return null;
  // quox#1505: the refusal filter below picks the leaves the refused sentence is about, so it must see more than the
  // first 3 matches (verify was cut before the filter ran, leaving create). The how-to path still shows the top 2.
  const r = cg.lookupCommands(msg, { max: asked ? 3 : 8 });
  if (!r.matched) return null;
  if (!asked) {
    // Refusal only (no how-to ask): the command must be about what the answer refused. Live
    // 2026-10-16: "...given your role/position/access .. what makes u better" + "I can't tell you
    // a deadline" appended `quox role create` because the QUESTION used the word "role".
    const refusedText = sentences(answer).filter((s) => CANT_FIRST_PERSON.test(s) && !GUEST_AGENT.test(s)).join(' ');
    const refusedWords = new Set(cg.tokens(refusedText));
    r.tui = r.tui.filter((e) => refusedWords.has(cg.normWord(String(e.usage || e.command).replace(/^\//, '').split(/\s+/)[0])));
    // A CLI leaf needs its group AND its action in the refused sentence ("my role says" is not
    // "create a role"), unless a TUI command about the refused thing already matched.
    const askedWords = new Set(cg.tokens(msg));
    // A bare `quox <verb>` is shadowed by a more specific `quox <group> <verb>` the lookup also
    // matched (probe #3, 2026-10-26: "status of the loop" footnoted `quox status`, not `quox loop status`).
    const shadowed = new Set(r.cli.map((c) => String(c.command).split(/\s+/)).filter((t) => t.length === 3 && !t[2].startsWith('<') && !t[2].startsWith('-')).map((t) => cg.normWord(t[2])));
    r.cli = r.cli.filter((c) => {
      // A named setting the refused sentence itself names ("I can't switch on goal ranking") is about the refusal.
      if (c.source === 'setting') return cg.settingLeaf(refusedText) === c.command;
      const [, verb, sub] = String(c.command).split(/\s+/);
      if (!sub && shadowed.has(cg.normWord(verb))) return false;
      // The user named the group ("the loop") and the refused sentence names the action ("status").
      if (sub && !sub.startsWith('<') && !sub.startsWith('-') && askedWords.has(cg.normWord(verb)) && refusedWords.has(cg.normWord(sub))) return true;
      if (!refusedWords.has(cg.normWord(verb))) return false;
      return r.tui.length > 0 || !sub || sub.startsWith('<') || sub.startsWith('-') || refusedWords.has(cg.normWord(sub));
    });
    if (!r.tui.length && !r.cli.length) return null;
  }
  const parts = [];
  if (r.tui[0]) parts.push(`\`${r.tui[0].command}\` in the TUI`);
  const cli = r.cli.slice(0, 2).map((c) => `\`${c.command}\``);
  if (cli.length) parts.push(`${parts.length ? 'or ' : ''}${cli.join(' / ')} from the CLI`);
  return parts.length ? `The real command: ${parts.join(', ')}.` : null;
}

/**
 * -> { flags, note }. flags: { commands, ids, quantities, totals, dates, slash, safety,
 * approvals, stale, howto }. note is '' when nothing is flagged and nothing is suggested.
 */
function checkGroundingContract({ answer, evidence = '', toolResults, userMessage = '', tree, now, evidenceAvailable = true, priorEvidence = [], conversation = null, toolOutcomes, ranTools = [] }  = {}) {
  if (conversation && !(Array.isArray(priorEvidence) && priorEvidence.length)) {
    // Durable: read from the stored conversation, so a collector restart does not bring the false positive back.
    try { priorEvidence = require('./chatSessionHistory.js').recallEvidence(conversation, conversation.dbPath ? { dbPath: conversation.dbPath } : {}); } catch { priorEvidence = []; }
  }
  let base = ag.checkAnswerGrounding({ answer, evidence, tree, now });
  // Tool results from EARLIER in this conversation ground a figure too: it is reported as
  // recalled (with the time it was fetched), never as unverified. Numbers in no result still flag.
  const prior = (Array.isArray(priorEvidence) ? priorEvidence : []).filter((p) => p && typeof p.text === 'string' && p.text);
  const recalled = [];
  let evidenceAll = evidence;
  if (prior.length && evidenceAvailable !== false) {
    evidenceAll = [evidence, ...prior.map((p) => p.text)].join('\n');
    const baseAll = ag.checkAnswerGrounding({ answer, evidence: evidenceAll, tree, now });
    const nowMs = now instanceof Date ? now.getTime() : (typeof now === 'number' ? now : Date.now());
    const newest = prior.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    for (const k of ['ids', 'quantities']) {
      for (const item of base.flags[k] || []) {
        if ((baseAll.flags[k] || []).includes(item)) continue;
        const digits = String(item).match(/\d[\d,.]*/);
        const src = (digits && newest.find((p) => p.text.includes(digits[0]))) || newest[0];
        recalled.push({ item: String(item), at: src.at || nowMs, ageMin: Math.max(0, Math.round((nowMs - (src.at || nowMs)) / 60000)) });
      }
    }
    base = baseAll;
  }
  const t = tree === undefined ? ag.loadCommandTree() : tree;
  // evidenceAvailable:false (a path that cannot see tool results): only the checks that need
  // no evidence run (commands, slash, how-to), so a real tool count is never flagged falsely.
  const ev = evidenceAvailable !== false;
  const flags = {
    commands: base.flags.commands.map((c) => c.mention),
    ids: ev ? base.flags.ids : [],
    quantities: ev ? base.flags.quantities : [],
    totals: ev ? findTotalMismatches(answer, evidenceAll) : [],
    dates: ev ? findUngroundedDates(answer, evidenceAll) : [],
    // The names of the tools that ran count as evidence for the RouterOS menu-path rule: a delegated MikroTik read
    // returns rows that never say the vendor (ROADY 2026-11-28, ev_mx0ctydv_ecde74).
    // ranTools: the names of tools that ran even when their results were not recorded (the CLI non-stream hop logs
    // names only, so toolResults is empty there; ev_mx0kcfu8_759b09). Names carry no '/', so they ground no slash token.
    slash: findInventedSlash(answer, [ev ? evidenceAll : '', [...ranToolNames(toolResults), ...(Array.isArray(ranTools) ? ranTools : [])].join(' ')].join('\n')),
    safety: ev ? findSafetyClaims(answer, evidence) : [],
    approvals: ev ? findApprovalClaims(answer, evidence) : [],
    unapplied: ev ? findUnappliedEffectClaims(answer, evidence) : [],
    // held-not-sent: needs no visible results, the CLI path's tracked outcomes carry the approval id
    heldClaims: findHeldActionClaims(answer, { toolResults: ev ? toolResults : [], toolOutcomes }),
    stale: ev ? findStaleAsLive(answer, toolResults) : [],
    fakeActivity: ev ? findFakeToolActivity(answer, toolResults) : [],
    serverLabels: findImitatedServerLabels(answer),
    fakeDelegation: ev ? findFakeDelegationClaims(answer, toolResults) : [],
    fakeReads: ev ? findFakeReadClaims(answer, toolResults) : [],
    uncheckedLive: ev ? findUncheckedLiveClaims(answer, toolResults) : [],
    unreadCitations: ev ? findUnreadCitations(answer, toolResults, userMessage, evidence) : [],
    unknownFit: ev ? findUnknownFitClaims(answer, toolResults) : [],
    bareLetters: ev ? [...findBareLetterRecommendations(answer, evidence), ...findBareDecisionNumbers(answer, evidence)] : [],
    howto: false,
  };
  const suggestion = howtoSuggestion(answer, userMessage, t);
  flags.howto = !!suggestion;

  const parts = [];
  const notReal = [...base.flags.commands.map((c) => `\`${c.mention}\``), ...flags.slash.map((s) => `\`${s}\``)];
  if (notReal.length) parts.push(`not a real command: ${notReal.join(', ')}`);
  const unverified = [...flags.ids, ...flags.quantities.map((q) => `"${q}"`), ...flags.dates];
  if (unverified.length) parts.push(`not returned by any tool this turn: ${unverified.join(', ')}`);
  if (recalled.length) {
    const hhmm = (t) => new Date(t).toISOString().slice(11, 16);
    const stale = Math.max(...recalled.map((r) => r.ageMin)) > 30;
    parts.push(`${recalled.map((r) => `"${r.item}"`).join(', ')} came from a tool result earlier in this conversation (${hhmm(Math.min(...recalled.map((r) => r.at)))} UTC)${stale ? ', may be stale' : ''}`);
  }
  if (flags.totals.length) parts.push(`a page is not the total: ${flags.totals.map((x) => `"${x}"`).join(', ')}`);
  if (flags.safety.length) parts.push('no tool read a safety or DEFCON level this turn (safety_status reads it)');
  if (flags.approvals.length) parts.push('no approval card was returned by any tool this turn, so none exists');
  if (flags.heldClaims.length) parts.push('the reply said a held action happened, but it is waiting for approval (or was refused): it did NOT happen');
  if (flags.unapplied.length) parts.push('the tools only proposed this change, nothing was applied yet; it happens when a human approves it in Approvals');
  if (flags.stale.length) parts.push(flags.stale.join('; '));
  if (flags.fakeActivity.length) parts.push(`the reply lists tool results that Quox did not record: ${flags.fakeActivity.map((x) => `\`${x}\``).join(', ')} did not run this turn, so what it says they returned was not checked`);
  if (flags.serverLabels.length) parts.push('the reply contains a label that only Quox writes (a "[Tool activity]" or "Answered from ... directly" line), so it is not a record of anything that ran');
  if (flags.fakeReads.length) parts.push('the reply says it read, opened or searched something, but no tool that does that ran this turn, so that claim is unbacked and nothing here was read by Quox');
  if (flags.uncheckedLive.length) parts.push(`the reply states live state as checked or absent (${flags.uncheckedLive.map((x) => `"${x}"`).join(', ')}), but no tool read that this turn, so Quox did not check it and it was not checked`);
  if (flags.unreadCitations.length) parts.push(`the reply cites ${flags.unreadCitations.map((x) => `<${x}>`).join(', ')} as a source, but no page at that address was read or returned by a search this turn, so the citation is unverified`);
  if (flags.bareLetters.length) parts.push(`a recommendation names only an option letter (${flags.bareLetters.map((x) => `"${x}"`).join(', ')}): say the option in words with the key in brackets, and name which question`);
  if (flags.unknownFit.length) parts.push(`the reply gives a verdict on whether the model fits (${flags.unknownFit.map((x) => `"${x}"`).join(', ')}), but llama_fit returned the fit as unknown (${unknownFitWhy(toolResults)}), so that verdict is a guess: nobody can tell yet whether it fits`);
  if (flags.fakeDelegation.length) parts.push('the reply says a task was handed to another agent, but no delegate_to_agent call ran this turn, so nothing was delegated');
  const unverifiedParts = parts.filter((x) => !x.includes('came from a tool result earlier in this conversation'));
  const recalledParts = parts.filter((x) => x.includes('came from a tool result earlier in this conversation'));
  let note = '';
  if (unverifiedParts.length) note += `\n\n_Grounding check: ${unverifiedParts.join('; ')}. Treat these as unverified._`;
  if (recalledParts.length) note += `\n\n_Grounding check: ${recalledParts.join('; ')}._`;
  if (suggestion) note += `\n\n_${suggestion}_`;
  const any = unverifiedParts.length > 0 || flags.howto;
  return { flags, note, flagged: any, recalled };
}

/**
 * The one call every answer path makes. -> { text: answer + note, note, flags (compact), flagged }.
 * Logs a `[Grounding]` line when anything is flagged; never throws (a failed check leaves the
 * answer unchanged and says so in the log).
 */
function applyGroundingContract({ answer, evidence = '', toolResults, userMessage = '', evidenceAvailable = true, tag = '', log = console, now, stripFakeActivity = false, priorEvidence = [], conversation = null, toolOutcomes, ranTools }  = {}) {
  const text = String(answer || '');
  try {
    if (!text.trim()) return { text, note: '', flags: {}, flagged: false };
    const r = checkGroundingContract({ answer: text, evidence, toolResults, userMessage, evidenceAvailable, now, priorEvidence, conversation, toolOutcomes, ranTools });
    const flags = compactFlags(r.flags);
    if (r.note) { try { log.log?.(`[Grounding] ${tag} flags=${JSON.stringify(flags).slice(0, 300)}`); } catch { /* log only */ } }
    // Z2H-7B2: with stripFakeActivity (the server's answer paths), model-authored tool-record lines for
    // tools that never ran are removed from the returned answer (the note says so); default off; nothing imitating the collector's record is stored or shown again.
    let body = text;
    // held-not-sent: a claim that a held or denied action happened is REWRITTEN, not just footnoted (every path).
    if (r.flags.heldClaims && r.flags.heldClaims.length) body = correctHeldActionClaims(body, { toolResults: evidenceAvailable !== false ? toolResults : [], toolOutcomes }).text;
    if (stripFakeActivity && ((r.flags.fakeActivity && r.flags.fakeActivity.length) || (r.flags.serverLabels && r.flags.serverLabels.length))) body = stripFakeToolActivity(body, toolResults).text || body;
    return { text: r.note ? body + r.note : body, note: r.note, flags, flagged: r.flagged };
  } catch (e) {
    try { log.warn?.(`[Grounding] ${tag} check failed, answer unchanged: ${e && e.message}`); } catch { /* log only */ }
    return { text, note: '', flags: {}, flagged: false };
  }
}

/**
 * For a loop that reports conversation events (onEvent: tool.finished, approval.requested):
 * collects the turn's tool results as grounding evidence. -> { onEvent, text(), items() }
 */
function createEvidenceCollector(next) {
  const items = [];
  let chars = 0;
  const push = (tool, v) => {
    if (chars > 200000) return;
    let t; try { t = typeof v === 'string' ? v : JSON.stringify(v); } catch { t = String(v); }
    t = String(t).slice(0, 20000); chars += t.length;
    items.push({ tool: tool || 'tool', text: t, ok: !(v && typeof v === 'object' && v.success === false) });
  };
  return {
    onEvent(ev) {
      try {
        if (ev && ev.type === 'tool.finished') push(ev.tool, ev.result);
        else if (ev && ev.type === 'approval.requested') push(ev.tool, { approval_id: ev.approval_id, inbox_item_id: ev.inbox_item_id || null, tool: ev.tool });
      } catch { /* evidence only */ }
      if (typeof next === 'function') { try { next(ev); } catch { /* client only */ } }
    },
    add: push,
    text: () => items.map((i) => i.text).join('\n'),
    items: () => items.slice(),
  };
}

/** Dispatcher toolExecutions ([{ name|tool, result }]) -> { text, items } evidence. */
function evidenceFromExecutions(list) {
  const c = createEvidenceCollector();
  for (const x of Array.isArray(list) ? list : []) if (x && x.result != null) c.add(x.name || x.tool || x.toolName, x.result);
  // Executions recorded without their results (the CLI-tools branch logs names only) are
  // not evidence: the caller then runs only the evidence-free checks.
  const available = Array.isArray(list) && list.every((x) => x && x.result != null);
  return { text: c.text(), items: c.items(), available };
}

/** Compact flags for traces, logs and envelopes (only the non-empty ones). */
function compactFlags(flags) {
  const out = {};
  for (const [k, v] of Object.entries(flags || {})) if ((Array.isArray(v) && v.length) || v === true) out[k] = v;
  return out;
}

module.exports = { findHeldActionClaims, correctHeldActionClaims, heldActionsThisTurn, heldClaimIn, claimCheckedHeld, findBareDecisionNumbers, findBareLetterRecommendations, checkGroundingContract, applyGroundingContract, createEvidenceCollector, evidenceFromExecutions, compactFlags, findTotalMismatches, findUngroundedDates, findInventedSlash, findSafetyClaims, findApprovalClaims, findUnappliedEffectClaims, findStaleAsLive, findFakeToolActivity, findImitatedServerLabels, stripFakeToolActivity, findFakeDelegationClaims, findFakeReadClaims, findUncheckedLiveClaims, findUnreadCitations, findUnknownFitClaims, howtoSuggestion };
