'use strict';
/**
 * quox#1044: pass a specialist's list or table answer through to the user verbatim.
 *
 * A delegated "list every container" hop spent ~75 s writing a 115-row table, then the outer
 * turn spent as long again re-writing the same table. Ruling: when a delegate_to_agent answer is
 * a table or a list, the outer turn passes it through verbatim with at most one framing line and
 * never regenerates it.
 *
 * How (the same for every provider):
 *  1. A live streaming turn registers here (org + conversation + the outer agent) with a show()
 *     callback into its own stream. The registry is process-local: delegate_to_agent runs in this
 *     collector both on the API loops (in process) and on the Claude CLI path (via
 *     POST /api/v1/tools/execute, whose turn token pins the same conversation id).
 *  2. delegate_to_agent, on a successful list/table answer at depth 0, publishes the text: the
 *     turn streams it to the user the moment the specialist returns. Only when that succeeded is
 *     the tool result marked shown_to_user:'verbatim' with an answer_guidance telling the outer
 *     model to add at most one framing line. No live turn = nothing marked = the old behaviour.
 *  3. Enforcement is server-side, not trust in the model: the turn's passthrough gate lets ONE
 *     framing line of outer model text through after a passthrough and cuts the rest (a frame
 *     line that is itself a table row or list item is cut too). A later tool call re-opens the
 *     model's text, since that is new work, not the table again. The stored answer and the
 *     done frame are composed from exactly what the user was shown.
 *
 * Why cut rather than skip the outer generation: the Claude CLI path cannot be stopped mid-turn
 * without killing the process (an interrupt, with effect-unknown semantics), and the API loops
 * may still have later tool rounds to run. Cutting is identical on every provider and never
 * loses a later tool's result; the guidance keeps the model from spending the time at all.
 */

const FRAME_MAX = 240;
// A capped frame line ends cleanly (live 2026-11-06: a 240-char slice stored "...CVE-2024-53150). The signed"):
// at the last sentence end within the cap, else at the last word with an ellipsis, never mid-word.
function capFrame(line) {
  if (line.length <= FRAME_MAX) return line;
  const head = line.slice(0, FRAME_MAX);
  let end = -1; const re = /[.!?](?=\s|$)/g; let m;
  while ((m = re.exec(head))) end = m.index;
  if (end >= 40) return head.slice(0, end + 1);
  const sp = head.lastIndexOf(' ', FRAME_MAX - 1);
  return (sp >= 40 ? head.slice(0, sp) : head.slice(0, FRAME_MAX - 1)).trimEnd() + '\u2026';
}
const LIST_MIN_LINES = 5;
// A GFM separator row: cells of dashes with optional alignment colons, at least one pipe.
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$|^\s*\|\s*:?-+:?\s*\|\s*$/;
const LIST_LINE_RE = /^\s*(?:[-*+]|\d{1,4}[.)])\s+\S/;
const FRAME_REJECT_RE = /^\s*(?:\||[-*+]\s|\d{1,4}[.)]\s)/;
// QUOXON 2026-10-17: a frame line that only points back at the answer just shown ("HYPERION's
// read is above.", "See above.") repeats it; it is dropped like a re-written table row.
const FRAME_BACKREF_RE = /\b(?:is|are|see|shown|listed|as)\s+above\b|\babove\s*[.!\u2026]*\s*$/i;
// Live 2026-10-17 21:40: a frame line re-citing two or more figures from the answer just shown is a
// recap of it ("dev at 97%, siem at 97% and pool at 96%"), not framing: dropped.
const FIGURE_RE = /\d+(?:\.\d+)?%|\d+\.\d+/g;
function recapsShown(line, shown) {
  if (!shown) return false;
  // By value at the frame's own precision: "97%" re-cites a shown "96.7%".
  const have = (String(shown).match(FIGURE_RE) || []).map((x) => parseFloat(x));
  let hits = 0;
  for (const f of String(line).match(FIGURE_RE) || []) {
    const d = (f.replace('%', '').split('.')[1] || '').length;
    const v = parseFloat(f);
    if (have.some((h) => Number(h.toFixed(d)) === v)) hits += 1;
  }
  return hits >= 2;
}
// Live 2026-11-12 (lucid/chatgen-lucid-brief, receipt ev_mwcuozg1_f6622d): LUCID's answer opened with its verdict,
// "Nothing new needs you" (brief.items = 0), and the frame line added "There are three items in the brief, all older
// failed runs": the three were lucid_situation's open items, also in the answer, re-attributed to the brief. Matching
// a count to "the same thing" across wordings is not decidable here, so the rule is structural: when the shown answer
// OPENS with a counted verdict (the first sentence of its first prose line states a count, digits or words, including
// no / nothing / none / zero), a frame that states a count is dropped, since it can only repeat that verdict or
// re-attribute a count. Frames with no count, and any frame after an answer that opens with a table, a list or a
// lead-in ("Here are the 5 containers:"), are untouched, so a legitimate "4 VMs, 2 nodes." under a table still shows.
const COUNT_WORDS = 'zero|none|nothing|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|'
  + 'sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred';
// A whole number (not a percentage, decimal, clock time or part of an identifier like hyp-02), a count word ("one"
// not after "the/this/that/which/each/any/every/no", where it is a pronoun), or "no <noun>".
const COUNT_RE = new RegExp(`(?<![\\w.:%-])\\d+(?:,\\d{3})*(?![\\w%-]|[.:]\\d)|(?<!\\b(?:the|this|that|which|each|any|every|no)\\s+)\\b(?:${COUNT_WORDS})\\b|\\bno\\s+(?!longer\\b|doubt\\b)[a-z]`, 'i');
const statesCount = (text) => COUNT_RE.test(String(text || '').replace(/[*_`]/g, ''));
function opensWithCountedVerdict(shown) {
  const first = String(shown || '').split('\n').map((l) => l.trim()).find(Boolean);
  if (!first || FRAME_REJECT_RE.test(first) || /^#/.test(first)) return false;
  const m = /[.!?](?=\s|$)/.exec(first);
  const sentence = (m ? first.slice(0, m.index + 1) : first).trim();
  if (/:\s*$/.test(sentence)) return false; // a lead-in to a list or table, not a verdict
  return statesCount(sentence);
}
const restatesVerdictCount = (line, shown) => statesCount(line) && opensWithCountedVerdict(shown);
const rejectFrame = (line, shown = '') => FRAME_REJECT_RE.test(line) || FRAME_BACKREF_RE.test(line) || recapsShown(line, shown)
  || restatesVerdictCount(line, shown);

// Tool calls that are routing or governance plumbing, not part of the answer: a turn that only made
// these before delegating still has the specialist's answer as its whole answer.
const NOT_OWN_WORK_RE = /^(?:delegate_to_agent|more_tools|hat_[a-z_]+|quox_command_lookup)$/;

const ANSWER_GUIDANCE = 'This specialist answer has already been shown to the user verbatim, in full. '
  + 'Reply with at most ONE short framing line (for example what it is, or a count). '
  + 'Do not repeat, reformat, summarise or re-list it, and do not point back at it ("see above"); anything past one line is cut. '
  + 'If other parts of the request are still not done, do them now with your tools before you answer: a new tool call re-opens your reply. '
  + 'After that work, report only what that work added (for example the items you created); never restate or re-summarise the specialist answer.';

// ev_mw82xgh3_4d26e1 (2026-11-08): the user saw a delegated answer three times: quox's handoff narration ("I'll
// hand the note to our notes specialist first, ..."), the specialist's answer, then a second quox summary of it.
// (1) Narration before delegate_to_agent: a turn's opening text that starts like a plan ("I'll ...", "Let me ...")
//     is held until the next event decides it. A delegate_to_agent call drops it (droppedNarration() keeps it for
//     the trace); any other tool call, a second line, NARRATION_MAX chars or the end of text releases it unchanged.
//     Any other opening streams at once, so a normal answer gains no latency.
// (2) A second summary after a passthrough is steered by ANSWER_GUIDANCE only: no model line is ever cut by
//     similarity, since a line reusing the answer's words can still carry a new fact (QUOXON review 2026-11-08).
const NARRATION_MAX = 600;
const NARRATION_STARTS = ["i'll ", 'i will ', "i'm going to ", 'i am going to ', 'let me ', "first, i'll ", "first i'll ",
  "i'm handing ", "i'm passing ", "i'm asking ", "i'm delegating ", 'handing ', 'passing '];
const leadKey = (t) => t.trimStart().toLowerCase().replace(/\u2019/g, "'");
const isNarrationStart = (t) => { const k = leadKey(t); return NARRATION_STARTS.some((s) => k.startsWith(s)); };
const mayBeNarrationStart = (t) => { const k = leadKey(t); return !k || NARRATION_STARTS.some((s) => s.startsWith(k)); };

// quox#1044 honesty: in a PARTIAL turn (a delegation breached), the outer text must not claim
// completeness. The rule rides on the breach tool result; rewriteCompleteness enforces it.
const PARTIAL_WORDING_RULE = 'Do not call it complete, full, entire or whole, and do not say all, every or total: '
  + "say 'N found so far, of an unknown total'.";
const KEEP_LINE_RE = /^\s*\||still (coming|working|running|in progress)|will (be posted|arrive|follow)|\bpending\b/i;

/** Rewrite completeness claims in one line of a partial turn's text (table rows untouched). */
function rewriteLine(line) {
  if (!line || KEEP_LINE_RE.test(line)) return line;
  let out = line;
  // "all 90 containers" / "all of the 90 hosts" -> "90 containers found so far (partial)"
  out = out.replace(/\b(all)\s+(?:of\s+(?:the\s+)?)?(\d[\d,]*)\s+([A-Za-z][\w-]*)/gi, '$2 $3 found so far (partial)');
  // "a total of 90 containers" / "total of 90" -> "90 ... found so far"
  out = out.replace(/\b(?:a\s+)?total\s+of\s+(\d[\d,]*)(\s+[A-Za-z][\w-]*)?/gi, (m, n, noun) => `${n}${noun || ''} found so far`);
  // "Total: 90" -> "Found so far: 90"; "in total" -> "so far"
  out = out.replace(/\b(T|t)otal(\s*:)/g, (m, t, c) => `${t === 'T' ? 'F' : 'f'}ound so far${c}`);
  out = out.replace(/\bin total\b/gi, 'so far');
  // "every container" -> "each container found so far"
  out = out.replace(/\b(E|e)very\s+([A-Za-z][\w-]*)/g, (m, e, noun) => `${e === 'E' ? 'Each' : 'each'} ${noun} found so far`);
  // "the complete / full / entire / whole / comprehensive X" -> "the partial X" (not after "not")
  out = out.replace(/(?<!\bnot\s)(?<!\bnot yet\s)\b(C|c)omplete\b|\b(F|f)ull\b(?=\s+(?:inventory|list|fleet|set|picture|view|count|table|result|report))|\b(E|e)ntire\b|\b(W|w)hole\b|\b(C|c)omprehensive\b/g,
    (m) => (m[0] === m[0].toUpperCase() ? 'Partial' : 'partial'));
  // A leading lowercase result of "All 90 ..." at the start of a sentence stays readable as is.
  return out;
}

function rewriteCompleteness(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.split('\n').map(rewriteLine).join('\n');
}

/** A markdown table (a row followed by a separator row), or LIST_MIN_LINES+ list lines. */
function isListOrTable(text) {
  if (typeof text !== 'string' || !text) return false;
  const lines = text.split(/\r?\n/);
  let listLines = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && TABLE_SEP_RE.test(lines[i]) && lines[i - 1].includes('|')) return true;
    if (LIST_LINE_RE.test(lines[i])) listLines++;
  }
  return listLines >= LIST_MIN_LINES;
}

// ---------------------------------------------------------------------------
// Display blocks (NQ-KUMA-11)
// ---------------------------------------------------------------------------
// Owner 2026-12-16: "how are my sites doing?" went CommanderQ -> VIGIL -> kuma_board, and the plain-text board
// (heartbeat bars, ping sparklines) was lost in CommanderQ's prose re-summary. A tool opts in by returning
// `display_block` (plain text). executeTool hands it here (forwardDisplayBlock): when a live turn owns the
// conversation (the outer turn itself, or the turn a delegate runs under) the turn shows it ONCE, fenced, and the
// stored answer STARTS with it, whatever the models choose to copy. The field never reaches a model; the result
// carries display_shown + display_guidance instead. A model that echoes the block anyway is de-duplicated: an
// echoed fence (half or more of its lines are block lines) and exact long block lines are dropped from its text.
const DISPLAY_MAX = 20000;
const ECHO_LINE_MIN = 12; // an unfenced line is dropped as an echo only if it is this long and is a block line
const ECHO_FENCE_MAX_LINES = 400;
const DISPLAY_GUIDANCE = 'This result\'s display block has already been shown to the user verbatim, in a code block at the top of the reply. '
  + 'Do not copy it into your reply and do not restate its figures one by one. Add only what it shows in a few short lines: '
  + 'patterns (flapping, a slow ping trend, repeat outages), anything down or stale, and what to do next. If all is well, say so in one line.';
const DELEGATE_DISPLAY_GUIDANCE = 'The specialist\'s display block (for example the uptime board) has already been shown to the user verbatim at the top of your reply. '
  + 'Do not copy it and do not restate its numbers. Pass on only the specialist\'s observations (patterns, anything down, what to do next) in a few short lines.';
const ECHO_MARKER = '(display block already shown to the user verbatim above; not repeated here)';

// VULCAN 2026-12-16: opt-in is an explicit allowlist, never a convention a result can claim. A tool not listed here
// (MCP, connector, plugin, http, quox_cli: remote content) has its display_block stripped and nothing shown.
const DISPLAY_TOOLS = new Set(['kuma_board']);
// VULCAN 2026-12-16: the block carries remote strings (Kuma monitor names, a server's last message). C0/C1 control
// characters (ESC sequences into the TUI) are stripped, newline and tab kept; the fence is longer than any backtick
// run inside, so a ``` line in a monitor name cannot close it and render the rest as markdown in the reply.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
function sanitizeBlock(text) { return String(text).replace(/\r\n?/g, '\n').replace(CONTROL_RE, '').replace(/\s+$/, ''); }
function fenceBlock(text) {
  const body = sanitizeBlock(text);
  const longest = (body.match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body}\n${fence}`;
}
function blockLineSet(blocks) {
  const set = new Set();
  for (const b of blocks || []) for (const l of String(b).split(/\r?\n/)) { const t = l.trim(); if (t.length >= 3) set.add(t); }
  return set;
}
const FENCE_LINE_RE = /^\s*```/;
const GLUED_FENCE_RE = /^(.*[^\s`])(`{3,}[\w-]*)(\s*)$/;
function isEchoFence(inner, set) {
  const lines = inner.map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  const hits = lines.filter((l) => set.has(l)).length;
  return hits > 0 && hits * 2 >= lines.length;
}

/**
 * A streaming echo filter: push(delta) -> text to pass on, flush() -> the held tail. Works a line at a time;
 * a fence is held until it closes, then dropped whole when it echoes a shown block (marker in its place, if set).
 */
function createEchoFilter(getSet, { marker = '', onSuppressed = () => {} } = {}) {
  let acc = '';
  let fence = null;
  function decideFence() {
    const lines = fence; fence = null;
    const closed = lines.length > 1 && FENCE_LINE_RE.test(lines[lines.length - 1]);
    const inner = lines.slice(1, closed ? -1 : undefined);
    if (isEchoFence(inner, getSet())) {
      onSuppressed(lines.join('').length);
      return marker ? `${marker}${/\n$/.test(lines[lines.length - 1]) ? '\n' : ''}` : '';
    }
    return lines.join('');
  }
  function line(l) {
    const t = l.trim();
    // Live 2026-12-17: "...right now.```text" then the board. A fence opener at the END of a prose line opens a fence:
    // the prose keeps its own line and the fence starts on the next, so an echo is still caught and real code still
    // renders as code. Backticks mid-sentence (text after them) are left alone. VULCAN 2026-12-17: only on a turn that
    // showed a display block (otherwise byte-identical to before), and never when the prose already holds ```: then
    // the run closes an inline span ("Run ```npm ci```"), it does not open a fence.
    if (!fence && getSet().size) {
      const glued = l.match(GLUED_FENCE_RE);
      if (glued && !glued[1].includes('```')) return line(`${glued[1]}\n`) + line(`${glued[2]}${glued[3]}`);
    }
    if (fence) {
      fence.push(l);
      if (FENCE_LINE_RE.test(t) && /^```\s*$/.test(t)) return decideFence();
      if (fence.length > ECHO_FENCE_MAX_LINES) return decideFence();
      return '';
    }
    if (FENCE_LINE_RE.test(t)) { fence = [l]; return ''; }
    if (t.length >= ECHO_LINE_MIN && getSet().has(t)) { onSuppressed(l.length); return ''; }
    return l;
  }
  function push(delta) {
    if (typeof delta !== 'string' || !delta) return '';
    acc += delta;
    let out = '';
    let i;
    while ((i = acc.indexOf('\n')) !== -1) { out += line(acc.slice(0, i + 1)); acc = acc.slice(i + 1); }
    return out;
  }
  function flush() {
    let out = '';
    if (acc) { const l = acc; acc = ''; out += line(l); }
    if (fence) out += decideFence();
    return out;
  }
  return { push, flush };
}

/** Remove echoes of shown blocks from a whole text (a delegate's answer), a marker where a fence was. */
function stripEchoes(text, blocks, marker = ECHO_MARKER) {
  if (typeof text !== 'string' || !text || !blocks || !blocks.length) return text;
  const set = blockLineSet(blocks);
  const f = createEchoFilter(() => set, { marker });
  return f.push(text) + f.flush();
}

/**
 * executeTool hook: a result with `display_block` is shown by the live turn that owns the conversation (any agent
 * on it, so a delegate's tool reaches the outer turn). Returns the result the model sees: never the raw block;
 * display_shown + display_guidance only when a live turn really showed it.
 */
function forwardDisplayBlock(toolName, ctx = {}, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Object.prototype.hasOwnProperty.call(result, 'display_block')) return result;
  const { display_block: raw, ...rest } = result;
  if (!DISPLAY_TOOLS.has(toolName)) return rest;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > DISPLAY_MAX || result.success === false || result.error) return rest;
  const orgId = ctx && ctx.orgId;
  const conv = ctx && (ctx.session_id || ctx.conversationId);
  const entry = orgId && conv ? live.get(keyOf(orgId, conv)) : null;
  if (!entry || !entry.block) return rest;
  let shown = false;
  try { shown = entry.block(raw) === true; } catch { shown = false; }
  return shown ? { ...rest, display_shown: 'verbatim', display_guidance: DISPLAY_GUIDANCE } : rest;
}

// ---------------------------------------------------------------------------
// Live-turn registry
// ---------------------------------------------------------------------------
const live = new Map(); // `${org}\0${conv}` -> { agentId, show }
const keyOf = (orgId, conv) => `${orgId}\u0000${conv}`;
const norm = (s) => String(s || '').trim().toLowerCase();

/** @returns {() => void} unregister */
function registerLiveTurn({ orgId, agentId, conversationIds = [], show, breach = null, progress = null, block = null, blocks = null } = {}) {
  if (!orgId || !agentId || typeof show !== 'function') return () => {};
  const entry = { agentId: norm(agentId), show, breach: typeof breach === 'function' ? breach : null, progress: typeof progress === 'function' ? progress : null,
    block: typeof block === 'function' ? block : null, blocks: typeof blocks === 'function' ? blocks : null };
  // NQ-KUMA-11 (live 22:16Z): delegate_to_agent runs the specialist as an internal chat turn on the SAME
  // conversation, and that turn binds too. It must not take the key from the outer turn of another agent,
  // or the delegate's display block / progress lands in the inner answer and never reaches the user.
  // A new turn of the same agent (the next message) still replaces a stale binding.
  const keys = [...new Set((conversationIds || []).filter((c) => typeof c === 'string' && c))].map((c) => keyOf(orgId, c))
    .filter((k) => { const held = live.get(k); return !held || held.agentId === entry.agentId; });
  for (const k of keys) live.set(k, entry);
  return () => { for (const k of keys) if (live.get(k) === entry) live.delete(k); };
}

/** Stream text to the live outer turn. True only when the turn accepted it. */
function publish({ orgId, conversationId, agentId, depth = 0, text } = {}) {
  if (!orgId || !conversationId || !agentId || (Number(depth) || 0) > 0) return false;
  if (typeof text !== 'string' || !text.trim()) return false;
  const entry = live.get(keyOf(orgId, conversationId));
  if (!entry || entry.agentId !== norm(agentId)) return false;
  try { return entry.show(text) === true; } catch { return false; }
}

/**
 * A delegation at depth 0 breached its wait: tell the live outer turn, so its answer is flagged
 * partial when it does not say so, and (late:true) the late specialist answer is held for it.
 * True only when a live turn took it.
 */
function notifyBreach({ orgId, conversationId, agentId, depth = 0, breach } = {}) {
  if (!orgId || !conversationId || !agentId || (Number(depth) || 0) > 0 || !breach) return false;
  const entry = live.get(keyOf(orgId, conversationId));
  if (!entry || !entry.breach || entry.agentId !== norm(agentId)) return false;
  try { return entry.breach(breach) === true; } catch { return false; }
}

// QUOXON 2026-10-17: a specialist runs in a nested loopback turn, so the live outer turn saw nothing
// for the whole delegation (70 s of silence on a 3-call proxmox read). Each REAL tool call made on the
// live turn's conversation by an agent other than the turn's own is forwarded as progress. The outer
// agent's own calls already stream as tool.started, so they are not forwarded.
const PROGRESS_DETAIL_RE = /^[A-Za-z0-9][\w.:-]{0,23}$/;
function agentDisplayName(id) {
  try {
    const a = require('./entityAssistantLoader').getAssistant(id);
    if (a && a.identity && typeof a.identity.name === 'string' && a.identity.name) return a.identity.name.slice(0, 40);
  } catch { /* display name is best-effort; the id is always true */ }
  return id;
}
/** executeTool hook. True only when a live outer turn took the progress event. */
function forwardDelegateProgress(toolName, input, ctx = {}, result) {
  const orgId = ctx && ctx.orgId;
  const conv = ctx && (ctx.session_id || ctx.conversationId);
  const agent = norm(ctx && ctx.agentId);
  if (!orgId || !conv || !agent || typeof toolName !== 'string' || !toolName) return false;
  const entry = live.get(keyOf(orgId, conv));
  if (!entry || !entry.progress || entry.agentId === agent) return false;
  const i = input && typeof input === 'object' ? input : {};
  const raw = [i.view, i.action, i.host, i.node, i.name].find((v) => typeof v === 'string' && v);
  const ev = { agent_id: agent, agent_name: agentDisplayName(agent), tool: toolName.slice(0, 64) };
  if (raw && PROGRESS_DETAIL_RE.test(raw)) ev.detail = raw;
  // on completion (a result was passed): the outcome rides the event, a failure never blank
  if (arguments.length >= 4) {
    const cte = require('./conversationToolEvents.js');
    const failed = cte.classifyToolStatus(result) !== 'ok' || !!cte.approvalFromResult(result);
    ev.status = failed ? 'failed' : 'ok';
    if (failed) ev.error = cte.failureReason(result);
  }
  try { return entry.progress(ev) === true; } catch { return false; }
}

// "only becomes available on your next message", "from your next message", "on the next turn", "send me the rest / say go ahead".
const DEFERS_RE = /\b(?:on|from|in|until|with) (?:your|the) next (?:message|turn|reply)\b|\bonly becomes available\b|\bavailable from the next\b|\bsay [\u201c"']?go ahead\b/i;
function defersToLaterMessage(text) {
  return typeof text === 'string' && DEFERS_RE.test(text);
}

/** delegate_to_agent hook: publish a list/table answer; mark the result only if it was shown. */
function passthroughDelegateResult(result, ctx = {}) {
  if (!result || typeof result !== 'object' || result.success !== true || result.error) return result;
  // A held approval rides on this result: leave it exactly as the approval path expects.
  if (result.pending || result.needs_approval || result.approvalId || result.approval_id || result._approval) return result;
  // NQ-KUMA-11: a display block the specialist's tools produced is already at the top of the reply; the outer
  // model gets the answer without it (a marker in its place) and is told not to copy or restate it.
  const entry = ctx.orgId && (ctx.session_id || ctx.conversationId) ? live.get(keyOf(ctx.orgId, ctx.session_id || ctx.conversationId)) : null;
  let shownBlocks = [];
  try { shownBlocks = entry && entry.blocks ? (entry.blocks() || []) : []; } catch { shownBlocks = []; }
  if (shownBlocks.length) {
    const response = typeof result.response === 'string' ? stripEchoes(result.response, shownBlocks) : result.response;
    result = { ...result, response, display_shown: 'verbatim', display_guidance: DELEGATE_DISPLAY_GUIDANCE };
  }
  if (!isListOrTable(result.response)) return result;
  // SEER ev_mwldz1on_16c907: auditus's table answer said the seal check "only becomes available on your next message";
  // shown verbatim, it contradicted the outer turn's own ward_verify runs below it. An answer that defers part of the ask
  // to a later message is not a final answer: the outer model gets it as a normal result and finishes the ask.
  if (defersToLaterMessage(result.response)) return result;
  const shown = publish({
    orgId: ctx.orgId, conversationId: ctx.session_id || ctx.conversationId, agentId: ctx.agentId,
    depth: ctx._delegationDepth || 0, text: result.response,
  });
  if (!shown) return result;
  return { ...result, shown_to_user: 'verbatim', answer_guidance: ANSWER_GUIDANCE };
}

// ---------------------------------------------------------------------------
// Per-turn gate
// ---------------------------------------------------------------------------
/**
 * One per streaming turn. attach(emit) wires it to the bridge's raw text.delta writer.
 * filter(delta) -> the part of a model delta the user may see. show(text) -> the passthrough.
 */
function createPassthroughGate() {
  let emitRaw = null;
  let closed = false;
  let used = false;
  let phase = 'open'; // open | lead | frame | done
  let frame = '';
  let shown = '';
  let suppressed = 0;
  // QUOXON 2026-11-04: the turn's own tool calls (not delegation or governance meta). A specialist's
  // answer is the WHOLE answer only when the turn did no work of its own; otherwise passing it
  // through and cutting the outer text dropped the parent's own parts (SEO ev_mw2os8x8_329e8d).
  let ownWork = false;
  // ev_mw82xgh3_4d26e1: the opening narration hold (a dropped handoff line goes to the trace, never the answer).
  let leadState = 'pending'; // pending | holding | done
  let lead = '';
  let narrationDropped = '';
  const narrationListeners = [];
  function onNarrationDropped(fn) { if (typeof fn === 'function') narrationListeners.push(fn); }
  function dropLead() {
    const t = lead;
    lead = ''; leadState = 'done';
    if (!t) return;
    narrationDropped += t; suppressed += t.length;
    for (const fn of narrationListeners) { try { fn(t); } catch { /* trace only */ } }
  }
  // The held opening is ordinary model text after all: it takes the normal open-phase path.
  function releaseLead() { const t = lead; lead = ''; leadState = 'done'; return t ? openText(t) : ''; }

  const record = (s) => { if (s) shown += s; return s; };
  // NQ-KUMA-11: display blocks shown this turn (raw text) and their fenced form; the answer starts with them.
  const blocks = [];
  let blocksText = '';
  let blockSet = new Set();
  const echo = createEchoFilter(() => blockSet, { onSuppressed: (n) => { suppressed += n; } });
  const withBlocks = (text) => {
    if (!blocks.length) return text;
    const rest = String(text || '').replace(/^\s+/, '');
    return rest ? `${blocksText}\n\n${rest}` : blocksText;
  };
  const sep = () => {
    const tail = shown || (blocks.length ? '\n\n' : '');
    return tail && !/\n\n$/.test(tail) ? (tail.endsWith('\n') ? '\n' : '\n\n') : '';
  };

  function attach(fn) { emitRaw = typeof fn === 'function' ? fn : null; }

  function show(text) {
    if (closed || !emitRaw || typeof text !== 'string' || !text) return false;
    if (ownWork) return false;
    // Opening text still held while a delegation answers is its handoff narration: dropped.
    if (leadState !== 'done') dropLead();
    // A line or frame line still buffered is released first.
    const pending = releaseLine() + releaseFrame();
    if (pending) emitRaw(pending);
    const out = sep() + text;
    try { emitRaw(out); } catch { return false; }
    record(out);
    used = true;
    phase = 'lead';
    frame = '';
    return true;
  }

  /**
   * NQ-KUMA-11: show a tool's display block once, fenced, without closing the model's text (its notes follow).
   * Works with no stream attached too (non-streamed clients get it from composeBatch). True when shown or already shown.
   */
  function showBlock(text) {
    if (closed || typeof text !== 'string' || !text.trim()) return false;
    const body = sanitizeBlock(text);
    if (!body.trim()) return false;
    if (blocks.includes(body)) return true;
    // Opening text still held when a block lands is handoff narration ("Let me check..."): dropped, as for show().
    if (leadState !== 'done' && lead.trim()) dropLead();
    else if (leadState !== 'done') leadState = 'done';
    const fenced = fenceBlock(body);
    blocks.push(body);
    blocksText += (blocksText ? '\n\n' : '') + fenced;
    blockSet = blockLineSet(blocks);
    if (emitRaw) {
      const pending = releaseLine();
      const out = `${pending}${shown || pending ? sep() : ''}${fenced}\n\n`;
      try { emitRaw(out); } catch { /* client write only */ }
    }
    return true;
  }

  function releaseFrame() {
    if (phase !== 'frame' || !frame) return '';
    const line = frame.trim();
    frame = '';
    phase = 'done';
    if (!line || rejectFrame(line, shown)) { suppressed += line.length; return ''; }
    return record(`\n\n${partial() ? rewriteLine(capFrame(line)) : capFrame(line)}`);
  }

  // Partial turn: model text is released a line at a time, with completeness claims rewritten.
  let lineBuf = '';
  let rewrote = false;
  const partial = () => breaches.length > 0;
  function releaseLine() {
    if (!lineBuf) return '';
    const t = rewriteCompleteness(lineBuf);
    lineBuf = '';
    return record(t);
  }
  function openText(delta) {
    if (blocks.length) { delta = echo.push(delta); if (!delta) return ''; }
    return openPlain(delta);
  }
  function openPlain(delta) {
    if (partial()) {
      rewrote = true;
      lineBuf += delta;
      const cut = lineBuf.lastIndexOf('\n');
      if (cut === -1) return '';
      const done = lineBuf.slice(0, cut + 1);
      lineBuf = lineBuf.slice(cut + 1);
      return record(rewriteCompleteness(done));
    }
    return record(delta);
  }
  function filter(delta) {
    if (typeof delta !== 'string' || !delta) return '';
    // The late specialist answer was shown and the turn asked to stop: nothing the outer model
    // writes after that (a re-derivation of the same answer) reaches the user.
    if (lateEnded) { suppressed += delta.length; return ''; }
    if (phase === 'open') {
      if (leadState !== 'done') {
        lead += delta;
        if (leadState === 'pending') {
          if (isNarrationStart(lead)) leadState = 'holding';
          else if (!mayBeNarrationStart(lead)) return releaseLead();
          else return '';
        }
        // A second line of content, or a long opening, is an answer, not a handoff line.
        if (/\n\s*\S/.test(lead.trimStart()) || lead.length > NARRATION_MAX) return releaseLead();
        return '';
      }
      return openText(delta);
    }
    if (phase === 'done') { suppressed += delta.length; return ''; }
    let out = '';
    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i];
      if (phase === 'done') { suppressed += delta.length - i; break; }
      if (phase === 'lead') {
        if (/\s/.test(ch)) continue;
        phase = 'frame';
      }
      if (ch === '\n') {
        const line = frame.trim();
        frame = '';
        phase = 'done';
        if (line && !rejectFrame(line, shown)) out += record(`\n\n${partial() ? rewriteLine(capFrame(line)) : capFrame(line)}\n`);
        else suppressed += line.length;
        continue;
      }
      frame += ch;
      if (frame.length > FRAME_MAX) out += releaseFrame(); // one past the cap, so capFrame sees the overflow and cuts cleanly
    }
    return out;
  }

  /** End of model text: release a buffered line or an unterminated frame line. */
  function flush() {
    if (lateEnded) { suppressed += lineBuf.length + frame.length; lineBuf = ''; frame = ''; return ''; }
    return (leadState !== 'done' ? releaseLead() : '') + releaseEcho() + releaseLine() + releaseFrame();
  }
  // A line the echo filter still holds is ordinary model text once the model stops or calls a tool.
  function releaseEcho() { const t = echo.flush(); return t ? openPlain(t) : ''; }

  /** A new tool call after a passthrough is new work: its later text is not cut. */
  function onToolStarted(toolName) {
    if (typeof toolName === 'string' && !NOT_OWN_WORK_RE.test(toolName)) ownWork = true;
    if (leadState !== 'done') {
      if (toolName === 'delegate_to_agent' && lead.trim()) dropLead();
      else {
        const held = releaseLead() + releaseLine();
        if (held && emitRaw) { try { emitRaw(held); } catch { /* client write only */ } }
      }
    }
    if (lateEnded) return;
    if (phase === 'open') {
      const held = releaseEcho() + releaseLine();
      if (held && emitRaw) { try { emitRaw(held); } catch { /* client write only */ } }
      return;
    }
    const pending = releaseFrame();
    if (pending && emitRaw) { try { emitRaw(pending); } catch { /* client write only */ } }
    phase = 'open';
    frame = '';
  }

  /** The answer to store: what the user was shown, when a passthrough happened. */
  function composeFinal(modelText) { return withBlocks(used || rewrote || narrationDropped || blocks.length ? shown : modelText); }

  /** Non-streamed clients: run the whole final model text through the same one-frame-line rule. */
  function composeBatch(modelText) {
    if (!used && !blocks.length) return partial() ? rewriteCompleteness(modelText) : modelText;
    filter(String(modelText || ''));
    flush();
    return withBlocks(shown);
  }

  // ---- breach (quox#1044 follow-up) --------------------------------------------------------
  const breaches = []; // { agent, waited_ms, handle, late }
  const lates = new Map(); // handle -> { agent, waited_ms, state: 'waiting'|'held'|'shown'|'released', s, fallback }
  let awaiting = null; // { wake } while awaitLate runs
  let lateEnded = false; // a late answer was shown mid-turn and the outer turn asked to stop
  const stopListeners = [];
  const lateListeners = [];
  function onLate(fn) { if (typeof fn === 'function') lateListeners.push(fn); }
  // The specialist's own tool calls ride on a delegation.late event when its late answer is shown,
  // built by the same rules as an on-time delegation's nested_tools (conversationToolEvents).
  function announceLate(l) {
    if (!lateListeners.length) return;
    let ev;
    try {
      const s = l.s || {};
      const nested = require('./conversationToolEvents.js').delegationResultFields('delegate_to_agent', { tool_outcomes: (s.result || {}).tool_outcomes });
      ev = { call_id: l.call_id || null, agent: l.agent, status: s.ok === true ? 'ok' : 'failed', nested_tools: nested.nested_tools || [] };
    } catch { return; }
    for (const fn of lateListeners) { try { fn(ev); } catch { /* a listener never breaks delivery */ } }
  }
  function onStop(fn) { if (typeof fn === 'function') stopListeners.push(fn); }
  function requestStop(why) {
    if (lateEnded) return;
    lateEnded = true;
    for (const fn of stopListeners) { try { fn(why); } catch { /* a listener never breaks delivery */ } }
  }

  function noteBreach(b) {
    if (closed || !b || !b.agent) return false;
    const rec = { agent: String(b.agent), waited_ms: Number(b.waited_ms) || 0, handle: b.handle || null, late: b.late === true, call_id: b.call_id || null };
    breaches.push(rec);
    if (rec.late && rec.handle && b.rec && typeof b.rec === 'object') {
      lates.set(rec.handle, { agent: rec.agent, waited_ms: rec.waited_ms, call_id: rec.call_id, state: 'waiting', s: null, fallback: null });
      b.rec.inlineDeliver = (settledValue, fallback) => deliverLate(rec.handle, settledValue, fallback);
    }
    return true;
  }

  // Called by lib/delegationLate.js when the specialist finishes. True = this turn owns showing it.
  function deliverLate(handle, settledValue, fallback) {
    const l = lates.get(handle);
    if (closed || !l || l.state !== 'waiting') return false;
    l.state = 'held';
    l.s = settledValue || null;
    l.fallback = typeof fallback === 'function' ? fallback : null;
    if (awaiting) { awaiting.wake(); return true; }
    // quox#1044 (WORKER1 CLI_1792137143765_3szs6r): landed while the outer model is still working.
    // Holding it until the turn's end let QUOX re-derive the same answer into the 285 s CLI kill.
    // Show it now, verbatim, and ask the outer turn to stop.
    if (emitRaw) {
      const pending = releaseLine() + releaseFrame();
      if (pending) { try { emitRaw(pending); } catch { /* client write only */ } }
      const t = lateText(handle, l);
      l.state = 'shown';
      used = true;
      announceLate(l);
      record(t);
      try { emitRaw(t); } catch { /* client write only */ }
      phase = 'done';
      requestStop('late_answer');
    }
    return true;
  }

  const secs = (ms) => `${Math.round((Number(ms) || 0) / 1000)} s`;
  const DISCLOSED_RE = /\b(partial|incomplete|not (yet )?(complete|finished|all|covered)|still (coming|working|running|in progress)|missing|\d+\s+of\s+\d+)\b/i;

  /** '' or a note that the answer is partial, when a delegation breached and the text does not say so. */
  function partialFlag(text) {
    if (!breaches.length || DISCLOSED_RE.test(String(text || ''))) return '';
    // Every breached specialist's full answer was shown in this turn: the answer is not partial.
    if (breaches.every((b) => b.late && b.handle && lates.get(b.handle) && lates.get(b.handle).state === 'shown')) return '';
    const b = breaches[0];
    const who = breaches.length > 1 ? `${b.agent} and ${breaches.length - 1} other specialist${breaches.length > 2 ? 's' : ''}` : b.agent;
    const coming = breaches.some((x) => x.late) ? ` Its full answer is still coming.` : ' Its full answer did not arrive.';
    return `\n\nPartial answer: ${who} did not answer within ${secs(b.waited_ms)}, so the answer above is not its full result and may be missing items (for example hosts it did not cover).${coming}`;
  }

  function lateText(handle, l) {
    const s = l.s || {};
    const r = s.result || {};
    if (s.ok && typeof r.response === 'string' && r.response.trim()) {
      return `\n\n${l.agent}'s full answer (it finished after the ${secs(l.waited_ms)} wait):\n\n${r.response}`;
    }
    const err = (s && (s.error || r.error)) || 'no result';
    return `\n\n${l.agent} finished but did NOT confirm success: ${String(err).slice(0, 300)}`;
  }

  /**
   * After the model's answer: wait (bounded) for late specialist answers and show them verbatim.
   * emit(text) writes to the user's stream. Returns all text appended (for the stored answer).
   */
  async function awaitLate({ ms = 60000, conversationId = null, emit = () => {}, signal = null } = {}) {
    if (closed) return '';
    const pendingOf = () => [...lates.entries()].filter(([, l]) => l.state === 'waiting' || l.state === 'held');
    if (!pendingOf().length) return '';
    let appended = '';
    const out = (t) => { if (!t) return; appended += t; shown += t; try { emit(t); } catch { /* client write only */ } };
    const showHeld = () => {
      for (const [h, l] of lates) if (l.state === 'held') { l.state = 'shown'; used = true; announceLate(l); out(lateText(h, l)); }
    };
    showHeld();
    if (lates.size && [...lates.values()].some((l) => l.state === 'waiting')) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); awaiting = null; if (signal) signal.removeEventListener?.('abort', onAbort); resolve(); };
        const onAbort = () => finish();
        const timer = setTimeout(finish, Math.max(0, Number(ms) || 0));
        awaiting = { wake: () => { showHeld(); if (![...lates.values()].some((l) => l.state === 'waiting')) finish(); } };
        if (signal) { if (signal.aborted) finish(); else signal.addEventListener?.('abort', onAbort, { once: true }); }
      });
    }
    if (signal && signal.aborted) return appended;
    for (const [h, l] of lates) {
      if (l.state !== 'waiting') continue;
      l.state = 'released';
      out(`\n\n${l.agent} is still working. Its full answer will be posted to this conversation when it finishes${conversationId ? `: read it with \`quox conversation get ${conversationId}\`` : ''} (handle ${h}).`);
    }
    return appended;
  }

  // The turn stored its final answer (which includes every shown late answer): no follow-up post needed.
  let committed = false;
  function commit() { committed = true; }

  function close() {
    closed = true;
    for (const l of lates.values()) {
      // Held, or shown but never stored with the turn (aborted): the conversation post still happens.
      if (l.state === 'held' || (l.state === 'shown' && !committed)) {
        l.state = 'released';
        if (l.fallback) { try { l.fallback(); } catch { /* best-effort */ } }
      } else if (l.state === 'waiting') l.state = 'released';
    }
    if (awaiting) awaiting.wake();
  }

  return {
    attach, show, showBlock, displayBlocks: () => blocks.slice(), blockShown: () => blocks.length > 0, filter, flush, onToolStarted, composeFinal, composeBatch, close,
    noteBreach, partialFlag, awaitLate, commit, onStop, onLate, stopRequested: () => lateEnded, breached: () => breaches.length > 0, lateWaiting: () => [...lates.values()].some((l) => l.state === 'waiting' || l.state === 'held'),
    used: () => used, shownText: () => withBlocks(shown), suppressedChars: () => suppressed, droppedNarration: () => narrationDropped, onNarrationDropped,
  };
}

module.exports = {
  isListOrTable, defersToLaterMessage, rewriteCompleteness, PARTIAL_WORDING_RULE, registerLiveTurn, publish, notifyBreach, forwardDelegateProgress, passthroughDelegateResult, createPassthroughGate,
  ANSWER_GUIDANCE, FRAME_MAX, forwardDisplayBlock, stripEchoes, createEchoFilter, DISPLAY_TOOLS, fenceBlock, DISPLAY_GUIDANCE, DELEGATE_DISPLAY_GUIDANCE,
};
