/**
 * QINTEL (owner hitl 2026-11-27, after /proposals: "what am i supposed to do with that... numbering.. actions.. sub
 * commands"): the pure half of the TUI's /proposals. app.js reads and runs; this file parses what was typed, says the
 * help in plain words, builds the numbered action menu for one proposal, and turns a choice into the quox proposals
 * command it runs (a write still asks y/N in app.js, and a high or critical approve still asks the PIN in the CLI).
 *
 * A number is a row of the list THIS window showed (kept with its full id, revision and round), for LIST_MAX_AGE_MS and
 * in the same org; anything else says "list again". Decide runs on the full id, bound to the listed revision and round,
 * so a proposal that changed since refuses as stale in the CLI and is never retargeted.
 */
export const LIST_MAX_AGE_MS = 15 * 60000;
const NUM = /^[1-9][0-9]{0,2}$/;

const ACTION_ALIASES = {
  approve: 'approve', yes: 'approve', ok: 'approve',
  reject: 'reject', no: 'reject', deny: 'reject',
  defer: 'defer', later: 'defer', snooze: 'defer',
  link: 'link', page: 'link', browser: 'link', url: 'link',
  open: 'read', read: 'read', show: 'read', all: 'read',
};
const CLI_VERBS = ['show', 'decide', 'link', 'receipts'];

/**
 * -> { kind: 'list' } | { kind: 'help' } | { kind: 'new' } | { kind: 'item', n } | { kind: 'act', n, action, rest }
 *  | { kind: 'cli', verb, n, rest } (a quox proposals command naming a list number) | { kind: 'other' }
 */
export function parseProposalsArg(restArg) {
  const s = String(restArg || '').trim();
  if (!s) return { kind: 'list' };
  if (/^(help|-h|--help|\?)$/i.test(s)) return { kind: 'help' };
  // QINTEL R5: 'report' is a subcommand word, read before any number, so it is never a proposal number.
  if (/^report$/i.test(s)) return { kind: 'report' };
  if (/^(new|draft)$/i.test(s)) return { kind: 'new' }; // QINTEL piece 2: the guided draft (draft with flags is the CLI leaf)
  const w = s.split(/\s+/);
  if (NUM.test(w[0])) {
    const n = Number(w[0]);
    if (w.length === 1) return { kind: 'item', n };
    const action = ACTION_ALIASES[w[1].toLowerCase()];
    if (!action) return { kind: 'bad-action', n, word: w[1] };
    return { kind: 'act', n, action, rest: w.slice(2).join(' ') };
  }
  if (CLI_VERBS.includes(w[0].toLowerCase()) && w[1] && NUM.test(w[1])) return { kind: 'cli', verb: w[0].toLowerCase(), n: Number(w[1]), rest: w.slice(2).join(' ') };
  return { kind: 'other' };
}

/** The list this window showed: { items: [{ n, id, rev, round, handle, row }], at, orgId }. */
export function pickShown(shown, n, { now = Date.now(), orgId = null } = {}) {
  const again = 'List again: /proposals, then use a number from it (a handle always works: /proposals show <handle>).';
  if (!shown || !Array.isArray(shown.items)) return { ok: false, line: `No numbered proposals list in this window yet. ${again}` };
  const age = now - shown.at;
  if (!(age >= 0 && age <= LIST_MAX_AGE_MS)) return { ok: false, line: `That list is ${Math.max(0, Math.round(age / 60000))} minutes old, so number ${n} may not be the proposal you saw. Nothing was done. ${again}` };
  if ((shown.orgId || null) !== (orgId || null)) return { ok: false, line: `That list was read in another org. Nothing was done. ${again}` };
  const item = shown.items.find((x) => x.n === n);
  if (!item) return { ok: false, line: `There is no number ${n} in that list (it had ${shown.items.length}). Nothing was done. ${again}` };
  return { ok: true, item };
}

/** Tomorrow at 09:00 UTC, the defer time a menu pick uses (the command shown before y/N says it in full). */
export function deferDefault(now = Date.now()) {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 9, 0, 0)).toISOString().replace('.000Z', 'Z');
}

/** The numbered menu for one proposal: [{ key, action, label, note }]. Only what the CLI can do for it right now. */
export function itemMenu({ decidable, risk, changed = false, now = Date.now(), dayWords = (ms) => new Date(ms).toISOString() }) {
  const out = [];
  const pin = risk === 'high' || risk === 'critical';
  if (decidable && !changed) {
    out.push({ action: 'approve', label: 'approve', note: pin ? 'asks you to confirm, then your step-up PIN' : 'asks you to confirm first' });
    out.push({ action: 'reject', label: 'reject', note: 'asks you to confirm first' });
    out.push({ action: 'defer', label: 'defer', note: `until ${dayWords(Date.parse(deferDefault(now)))}; asks you to confirm first` });
  }
  out.push({ action: 'link', label: 'link', note: 'the decision page link, to open in a browser' });
  out.push({ action: 'read', label: 'open', note: 'read everything: the exact action and its hash' });
  return out.map((m, i) => ({ ...m, key: i + 1 }));
}

/** The menu as lines, under the item's detail. */
export function menuLines(n, menu) {
  const lines = ['', `What do you want to do with proposal ${n}? Type a number:`];
  for (const m of menu) lines.push(`  ${m.key}  ${m.label.padEnd(8)} ${m.note}`);
  const words = menu.map((m) => (m.action === 'defer' ? 'defer <time>' : m.label));
  lines.push(`Or type it: /proposals ${n} ${words.join(' | ')}`);
  return lines;
}

/** The quox proposals command for one choice on one listed proposal. -> { cls, args, display } | { error } */
export function actionHit(item, action, { until } = {}) {
  const id = item.id;
  const bound = ['--rev', String(item.rev), '--round', String(item.round)];
  let args;
  if (action === 'approve') args = ['proposals', 'decide', id, '--approve', ...bound];
  else if (action === 'reject') args = ['proposals', 'decide', id, '--reject', ...bound];
  else if (action === 'defer') {
    const t = String(until || '').trim();
    if (!t || !Number.isFinite(Date.parse(t))) return { error: `Defer needs a time, e.g. /proposals ${item.n} defer ${deferDefault()}. Nothing was done.` };
    args = ['proposals', 'decide', id, '--defer', '--until', t, ...bound];
  } else if (action === 'link') args = ['proposals', 'link', id];
  else if (action === 'read') args = ['proposals', 'show', id];
  else return { error: `Unknown action "${action}". Use approve, reject, defer <time>, link or open.` };
  const cls = action === 'link' || action === 'read' ? 'read' : 'write';
  return { path: `proposals ${args[1]}`, cls, args, display: `quox ${args.join(' ')}` };
}

/**
 * `/proposals decide 2 --approve` and friends: the number becomes the full id, and decide gets the listed --rev and
 * --round (a --rev or --round that differs from the list is refused). -> { rest } | { error }
 */
export function rewriteCliNumber(parsed, item) {
  let rest = parsed.rest || '';
  if (parsed.verb === 'decide') {
    const rev = /--rev(?:\s+|=)(\S+)/.exec(rest);
    const round = /--round(?:\s+|=)(\S+)/.exec(rest);
    if ((rev && rev[1] !== String(item.rev)) || (round && round[1] !== String(item.round))) {
      return { error: `Number ${item.n} was revision ${item.rev} round ${item.round} in the list you were shown, not the --rev/--round you gave. Nothing was decided. List again: /proposals` };
    }
    if (!rev) rest += ` --rev ${item.rev}`;
    if (!round) rest += ` --round ${item.round}`;
  }
  return { rest: `${parsed.verb} ${item.id}${rest ? ` ${rest.trim()}` : ''}` };
}

/** /proposals help, in plain words. */
export function helpLines() {
  return [
    'Proposals: what is waiting for your decision.',
    '  /proposals                 the numbered list',
    '  /proposals 2               open number 2: what it says, and what you can do',
    '  /proposals 2 approve       approve it (asks you to confirm; high risk asks your PIN)',
    '  /proposals 2 reject        reject it (asks you to confirm)',
    '  /proposals 2 defer <time>  come back to it later, e.g. 2026-12-01T09:00Z',
    '  /proposals 2 link          the decision page link, to open in a browser',
    '  /proposals 2 open          read everything: the exact action and its hash',
    '  /proposals report          a new proposals report: waiting, decided, expiring soon',
    '  /proposals new             propose a new stream for a person to decide (5 short questions, then asks you to confirm)',
    'Right after the list or a menu, typing just a number picks from it.',
    `Numbers mean this window's last list, for ${LIST_MAX_AGE_MS / 60000} minutes, in this org.`,
    'A handle always works: /proposals show <handle>, decide <handle> ...',
  ];
}

/** Word-wrap lines to width (a continuation is indented under the text), so nothing overflows a narrow pane. */
export function fitLines(lines, width) {
  const w = Math.max(30, Number(width) || 80);
  const out = [];
  for (const line of lines) {
    if ([...line].length <= w) { out.push(line); continue; }
    const lead = /^\s*/.exec(line)[0];
    const cont = `${lead}    `;
    let cur = '';
    for (const word of line.trim().split(/\s+/)) {
      const pre = cur ? cur : lead;
      if (cur && (`${cur} ${word}`).length > w) { out.push(cur); cur = cont + word; }
      else cur = cur ? `${cur} ${word}` : pre + word;
    }
    if (cur) out.push(cur);
  }
  return out;
}

// ── QINTEL piece 2 (owner 2026-11-27, "the ability to actually propose"): /proposals new ──────────────────────────
// Five short questions (title, why, roadmap, stream name, risk), then the quox proposals draft leaf behind y/N. The
// answers go to the CLI as an args array, never through a shell, so quotes and apostrophes arrive exactly as typed.
export const DRAFT_STEPS = ['title', 'why', 'roadmap', 'stream', 'risk'];
export const DRAFT_MAX_AGE_MS = 10 * 60000;
const DRAFT_RISK_WORDS = ['low', 'medium', 'high'];
const TITLE_MAX = 200;
const WHY_MAX = 2000;

/** A fresh flow. roadmaps: [{ id, name }] from QuoxPlan, or null when they could not be read (then the id is typed). */
export function draftStart({ roadmaps = null, now = Date.now() } = {}) {
  return { step: 0, answers: {}, roadmaps: Array.isArray(roadmaps) ? roadmaps.filter((r) => r && typeof r.id === 'string' && r.id) : null, at: now };
}

/** The question for the current step, as lines. */
export function draftPrompt(st) {
  const n = st.step + 1;
  const of = `step ${n} of ${DRAFT_STEPS.length}`;
  const step = DRAFT_STEPS[st.step];
  if (step === 'title') return [`New proposal, ${of}: the title. What should a person decide? One line. (Enter alone or /cancel stops; nothing is filed until you say y.)`];
  if (step === 'why') return [`New proposal, ${of}: why. The reason, in a sentence or two.`];
  if (step === 'roadmap') {
    const rms = st.roadmaps || [];
    if (!rms.length) return [`New proposal, ${of}: which roadmap? Type its id (quox plan roadmaps lists them).`];
    const lines = [`New proposal, ${of}: which roadmap? Type a number, or a roadmap id:`];
    rms.slice(0, 20).forEach((r, i) => lines.push(`  ${String(i + 1).padStart(2)}  ${r.id}${r.name && r.name !== r.id ? `  ${r.name}` : ''}`));
    return lines;
  }
  if (step === 'stream') return [`New proposal, ${of}: the stream it would create. Its name:`];
  return [`New proposal, ${of}: risk. low, medium or high (Enter alone is medium).`];
}

/** Quote one argument for display only, so the command shown can be pasted into a shell as is. */
export function shellQuote(a) {
  const v = String(a);
  return /^[A-Za-z0-9_\-.,:/=@+]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/** The quox proposals draft leaf for finished answers. -> { path, cls: 'write', args, display } */
export function draftHit(a) {
  const args = ['proposals', 'draft', '--title', a.title, '--summary', a.why, '--roadmap', a.roadmap, '--stream-name', a.stream, '--risk', a.risk];
  return { path: 'proposals draft', cls: 'write', args, display: `quox ${args.map(shellQuote).join(' ')}` };
}

/**
 * One typed line for the current step.
 * -> { cancel: line } | { error: line } (same step, ask again) | { st, prompt } (the next question) | { hit, lines }
 */
export function draftAnswer(st, text, { now = Date.now() } = {}) {
  const raw = String(text ?? '');
  const t = raw.trim();
  const step = DRAFT_STEPS[st.step];
  if (/^\/?cancel$/i.test(t) || (!t && step !== 'risk')) return { cancel: 'Stopped. No proposal was drafted.' };
  if (now - st.at > DRAFT_MAX_AGE_MS) return { cancel: 'That draft was started more than 10 minutes ago, so it was dropped. Nothing was filed. Start again: /proposals new' };
  const answers = { ...st.answers };
  if (step === 'title') {
    if (/[\r\n]/.test(t)) return { error: 'The title is one line. Type it again.' };
    if (t.length > TITLE_MAX) return { error: `That title is ${t.length} characters; at most ${TITLE_MAX}. Type a shorter one.` };
    answers.title = t;
  } else if (step === 'why') {
    if (t.length > WHY_MAX) return { error: `That is ${t.length} characters; at most ${WHY_MAX}. Type a shorter why.` };
    answers.why = t;
  } else if (step === 'roadmap') {
    const rms = st.roadmaps || [];
    if (/^[1-9][0-9]?$/.test(t) && rms.length) {
      const r = rms.slice(0, 20)[Number(t) - 1];
      if (!r) return { error: `No roadmap ${t}: the list has 1 to ${Math.min(rms.length, 20)}. Type a number or an id.` };
      answers.roadmap = r.id;
    } else {
      if (!/^\S{1,200}$/.test(t)) return { error: 'A roadmap id is one word. Type a number or an id.' };
      answers.roadmap = t;
    }
  } else if (step === 'stream') {
    if (!/[A-Za-z0-9]/.test(t)) return { error: 'The stream name needs a letter or a digit. Type it again.' };
    if (t.length > 200) return { error: 'That name is too long (at most 200 characters).' };
    answers.stream = t;
  } else {
    const r = t ? t.toLowerCase() : 'medium';
    if (!DRAFT_RISK_WORDS.includes(r)) return { error: 'Type low, medium or high (Enter alone is medium).' };
    answers.risk = r;
    const hit = draftHit(answers);
    return {
      hit,
      lines: [
        `Ready to draft: "${answers.title}"`,
        `  Approving it would add stream ${answers.stream} on roadmap ${answers.roadmap}. ${r[0].toUpperCase()}${r.slice(1)} risk.`,
        '  A person who may decide it (an org owner or admin, not you) approves or rejects it; this only files it.',
      ],
    };
  }
  const next = { ...st, step: st.step + 1, answers, at: st.at };
  return { st: next, prompt: draftPrompt(next) };
}
