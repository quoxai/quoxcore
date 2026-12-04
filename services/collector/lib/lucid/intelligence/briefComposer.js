'use strict';

/**
 * LUCID-INTELLIGENCE LI-3 brief composer. Pure and deterministic: no model, no I/O.
 *
 * The owner's rule: "Lucid is supposed to know what's going on RIGHT NOW, what's important RIGHT
 * NOW, or just say nothing needs me." So a brief is one conclusion and at most three items, in
 * this order:
 *   1. what touches a goal the person set (LI-2 insights), grouped ONE item per goal;
 *   2. what is waiting on the person (approvals, questions), grouped by kind;
 *   3. what went wrong TODAY (raised in the last 24 hours), grouped by kind.
 * Everything else (the backlog: old findings, old failures) is one "there's more" line, never
 * read out item by item. Then what LUCID cannot see, in plain names.
 *
 * Words only: counts become words, durations become "about three days", and ids, refs, codes,
 * ports, hashes and addresses are stripped from anything said. Refs are kept on each item for
 * drill-down and only shown at detail 3. The output is held to briefQuality's gate (<=120 words,
 * <=30 seconds spoken) by tests over the LI-0 reference scenarios.
 */

const { CONTRACT_VERSION } = require('./contracts.js');
const Value = require('./valueScorer.js');

const DAY = 24 * 3600 * 1000;
const TODAY_MS = DAY;
const WAITING_MAX_MS = 14 * DAY; // an approval older than this is backlog, not "waiting on you today"
const MAX_ITEMS = 3;
const NUM = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

// Feed ids as a person would name them. Unknown feeds fall back to their id, made readable.
const SOURCE_NAMES = {
  inboxq: 'your inbox', voice: 'the phone line', runs: 'agent runs', contacts: 'your contacts', hitl: 'approvals',
  sessions: 'your sessions', units: 'server services', sites: 'your websites', containers: 'containers', sentry: 'the dev box watchdog',
  vital: 'server health', build: 'builds', quoxplan: 'your plans', security: 'security findings', calendarq: 'your calendar',
  telegram: 'Telegram', discord: 'Discord', spend: 'AI spend', proof: 'the proof board', kuma: 'uptime monitors',
  herald: 'my own alerts', 'lucid-tail': 'the live activity feed', 'lucid-gatherer': 'the dev box checks',
  'session-hooks': 'session activity', metron: 'AI usage', mission: 'mission control', gripes: 'feedback reports',
  plandocs: 'plan documents', qluster: 'the fleet', repos: 'your code repositories',
  ladon: 'your office chief of staff', // AQ-9H LADON Phase 2: the office area's feed
};

// System error codes as a person would say them; anything else in that family is dropped.
const ERRNO_WORDS = {
  ECONNRESET: 'the connection dropped', EPIPE: 'the connection dropped', ECONNABORTED: 'the connection dropped',
  ECONNREFUSED: 'nothing answered', ETIMEDOUT: 'it timed out', ESOCKETTIMEDOUT: 'it timed out',
  ENOTFOUND: 'the address was not found', EAI_AGAIN: 'the address was not found',
  EHOSTUNREACH: 'the server was unreachable', ENETUNREACH: 'the server was unreachable',
};
// A file path: dir/name.ext (relative, ~/ or /), or an absolute path. "and/or" is not one.
const PATH_SRC = String.raw`(?<=^|[\s(:,])(?:~?\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6}\b|(?<=^|[\s(:,])~?\/(?:[\w.-]+\/)*[\w.-]+`;
const PATH_LIST_AFTER_COLON = new RegExp(String.raw`:\s*(?:${PATH_SRC})(?:(?:\s*(?:,|and)\s*|\s+)(?:${PATH_SRC}))*(?=\s*[.;,)]|\s*$)`, 'g');
const PATH_RE = new RegExp(PATH_SRC, 'g');
const ERRNO_RE = /\b(?:(?:read|write|connect|getaddrinfo|socket|request)\s+)?(E(?:CONN[A-Z]+|TIMEDOUT|SOCKETTIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH|ACCES|NOENT|ADDRINUSE|PERM))\b/g;

function countWords(n) {
  if (n <= 12) return NUM[n];
  if (n < 20) return 'more than a dozen';
  if (n < 50) return 'a few dozen';
  return 'lots of';
}
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function durationWords(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '';
  const h = ms / 3600000;
  if (h < 1) return 'under an hour';
  if (h < 1.5) return 'about an hour';
  if (h < 36) return `about ${countWords(Math.round(h))} hours`;
  const d = h / 24;
  if (d < 13) return `about ${countWords(Math.round(d))} days`;
  const w = d / 7;
  if (w < 8) return `about ${countWords(Math.round(w))} weeks`;
  return 'months';
}

/** Strip everything a person should not hear or read by default. */
function clean(text) {
  let t = String(text || '');
  t = t.replace(/\S*…\S*/g, ' ').replace(/\s*\.\.\.(?=\s|$)/g, ' ');                     // cut-off fragments
  t = t.replace(/\b(?:approval|unit|host|container|site|service|sentry|stream|session|security|run|build|call|caller|note|message|provider|mission|gripe):[A-Za-z0-9_.@-]+/g, ' ');
  t = t.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, ' ');                                      // ULIDs
  t = t.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, ' ');            // hashes
  t = t.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, 'someone');        // emails
  t = t.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, 'a server');                               // IPs
  t = t.replace(/\bCVE-\d{4}-\d{3,}\b/gi, 'a known vulnerability');
  t = t.replace(/\s*\(?\bport \d+\b\)?/gi, '');
  t = t.replace(/\s*\(?\b\d+[dhm](?:\d+[hms])?\b\)?/g, '');                                // 72d1h
  t = t.replace(/\b[A-Z][A-Z0-9]{1,}(?:-[A-Z0-9]+)+\b/g, ' ');                             // CODES-LIKE-THIS
  t = t.replace(/\b\d{5,}\b/g, ' ');
  t = t.replace(/\s*\([^()]*\b\d{4}-\d{2}-\d{2}\b[^()]*\)/g, '');                                // (who, 2026-11-08)
  t = t.replace(/\s*\([\w.@-]+\.(?:service|timer|socket|mount|target)\)/g, '');                     // (x.service)
  t = t.replace(/\s*\b(?:on|since|from)?\s*\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+Z?)?\b/g, '');            // bare dates
  t = t.replace(PATH_LIST_AFTER_COLON, '').replace(PATH_RE, 'a file');                      // file paths
  t = t.replace(ERRNO_RE, (_m, code) => ERRNO_WORDS[code] || ' ');                             // ECONNRESET and kin
  t = t.replace(/\s*\(?\b(?:with )?(?:an? )?(?:exit |status |error )?code \d+\)?/gi, '');                             // exit codes (keep the verb)
  t = t.replace(/\b(?:(returns?|returned|with) )?(?:an? )?HTTP \d{3}\b/gi, (_m, verb) => (verb ? `${verb} an error` : 'an error'));
  t = t.replace(/^(?:critical|high|medium|low) finding:\s*/i, '');                         // severity prefix
  t = t.replace(/\b(?:sk-|ghp_|Bearer\s+)\S+|\b(?:password|secret|token)\s*[=:]\s*\S+/gi, ' ');
  t = t.replace(/(\S+)\s*\(\1\)/g, '$1');                                                  // name (name)
  t = t.replace(/\s+(?:using|with|to|from|for|at|by|of|and|via)\s*([,.;]|$)/gi, '$1');      // dangling word left by a strip
  t = t.replace(/\(\s*\)/g, ' ').replace(/\s+([,.;:])/g, '$1').replace(/\s{2,}/g, ' ').replace(/^[\s,.;:-]+|[\s,;:-]+$/g, '');
  return t;
}

/** Keep a spoken line short: the first clause if it fits, else whole words; never an ellipsis. */
function trimWords(text, max = 16) {
  const first = String(text || '').split(/(?<=[.;])\s|,\s(?=the |and |but |which |so )/)[0].replace(/[.;]$/, '');
  if (first.split(/\s+/).filter(Boolean).length <= max) return first.trim();
  const w = first.split(/\s+/).filter(Boolean);
  if (w.length <= max) return w.join(' ');
  // Over the limit: end at the last clause boundary inside it ("... stopped" not "... stopped and
  // has not come"), and only cut on a bare word count when there is no boundary to use.
  const BOUNDARY = /^(?:and|but|which|so|because|while|although|though|after|before|since|until|then)$/i;
  for (let i = max; i >= Math.ceil(max / 2); i -= 1) if (BOUNDARY.test(w[i] || '')) return w.slice(0, i).join(' ').replace(/[,;:]$/, '');
  return w.slice(0, max).join(' ').replace(/[,;:]$/, '');
}

// Only an explicit ask of the person is "waiting on you"; a broken monitor is a problem, not a question.
const isDecision = (n) => n.kind === 'stream' && n.status === 'DECISION_NEEDED';
const isWaitingOnPerson = (n) => n.kind === 'approval' || n.kind === 'question' || isDecision(n);
const ageOf = (n, now) => (n.since ? now - n.since : (n.waited_ms != null ? n.waited_ms : null));

function groupKey(n) { return `${n.kind || 'item'}|${n.area || ''}`; }

/** Plain words for a group of situation items. */
function sayGroup(items, now, { waiting }) {
  const first = items[0];
  const what = clean((first.L1 && first.L1.what) || first.L0 || first.summary || 'something');
  const oldest = Math.max(...items.map((n) => ageOf(n, now) || 0));
  if (items.length === 1) {
    const age = durationWords(ageOf(first, now));
    const one = { run: 'An agent run failed', unit: 'A service is down', container: 'A container stopped', site: 'A site is down', kuma: 'A monitor is down', security: 'A new security finding', stream: 'A plan decision is waiting on you' }[first.kind];
    const reps = Number(first.repeats) || 0;
    const again = first.kind === 'stream' ? (age ? `, for ${age}` : '') : reps > 3 ? ', repeatedly' : reps > 1 ? `, ${countWords(reps)} times` : '';
    let detailText = trimWords(what.replace(/^It (?:stopped|failed) with:?\s*/i, ''), 12);
    if (/^(?:it )?needs? a decision\.?$/i.test(detailText.trim())) detailText = '';
    const say = one
      ? `${one}${again}${detailText ? `: ${detailText}` : ''}`
      : waiting
        ? `Waiting for your approval: ${trimWords(what).replace(/^[A-Z]/, (c) => c.toLowerCase())}${age ? `, for ${age}` : ''}`
        : cap(trimWords(what));
    return { say: `${say.replace(/[.\s]+$/, '')}.`, why: waiting ? 'It is waiting on you.' : 'It went wrong today.' };
  }
  const n = countWords(items.length);
  const noun = { approval: 'approvals', question: 'questions for you', stream: 'plan decisions are waiting on you', run: 'agent runs failed', security: 'new security findings', unit: 'services failed', container: 'containers stopped', site: 'sites are down', kuma: 'monitors are down' }[first.kind];
  const head = noun ? `${cap(n)} ${noun}` : `${cap(n)} similar things`;
  // The id scrub can take a name off the front ("WEB-FOLD was marked complete" -> "was marked complete"), which read
  // aloud as "including was marked complete" on the 2026-11-21 phone brief: a bare predicate gets a subject back.
  const sample = trimWords(what, 12);
  const subjectless = /^(?:was|were|is|are|has|have|had|did|does|do|will|would|can|could|should|may|might|must|failed|stopped|needs?|went|got)\b/i.test(sample);
  const tail = waiting ? `, the oldest waiting ${durationWords(oldest)}` : `, including ${subjectless ? 'one that ' : ''}${sample}`;
  return { say: `${head}${tail}.`, why: waiting ? 'They are waiting on you.' : 'They went wrong today.' };
}

/**
 * One item per goal from its live insights. `value` (LI-4, optional): {goals, feedback} turns on
 * the goal-aware Value scorer; without it the order is exactly the LI-3 order.
 */
function goalItems(insights, value) {
  const byGoal = new Map();
  for (const i of insights) {
    if (!i || i.status === 'retracted') continue;
    const g = (i.goal_ids && i.goal_ids[0]) || i.id;
    if (!byGoal.has(g)) byGoal.set(g, []);
    byGoal.get(g).push(i);
  }
  const bandRank = { critical: 0, high: 1, normal: 2, low: 3 };
  const perGoal = [...byGoal.entries()].map(([goalId, list]) => {
    list.sort((a, b) => (a.status === 'supported' ? 0 : 1) - (b.status === 'supported' ? 0 : 1));
    // LI-4: with the scorer on, the item speaks for its most valuable insight (a safety one first).
    let scored = null;
    if (value) {
      const fb = value.feedback || {};
      scored = list.map((i) => ({ i, ...Value.scoreInsight(i, { goals: value.goals || [], feedback: fb instanceof Map ? fb.get(i.id) : fb[i.id] }) }));
      scored.sort(Value.compareValue);
      list.splice(0, list.length, ...scored.map((x) => x.i));
    }
    const top = list[0];
    const goalName = clean(String(top.headline || '').replace(/^"|" may be at risk$|^I can't currently see something "|" depends on$/g, '').replace(/"/g, ''));
    return { goalId, list, scored, top, goalName, guess: top.status !== 'supported', unknown: top.type === 'unknown' };
  });
  // One finding guessed or linked against several goals is ONE item naming every goal it touches,
  // never the same problem said once per goal (owner, scratch-org brief 2026-11-18).
  const merged = [];
  const bySubject = new Map();
  for (const e of perGoal) {
    const k = e.top.subject ? `${e.top.subject}|${e.unknown}|${e.guess}` : null;
    if (k && bySubject.has(k)) { bySubject.get(k).push(e); continue; }
    const grp = [e];
    if (k) bySubject.set(k, grp);
    merged.push(grp);
  }
  const items = merged.map((grp) => {
    const { goalId, list, scored, top, guess, unknown } = grp[0];
    const names = grp.map((e) => `"${trimWords(e.goalName, 10)}"`);
    const subjects = [...new Set(grp.flatMap((e) => e.list.map((i) => i.subject)))];
    const problem = clean((top.observations && top.observations[0] && top.observations[0].text) || '');
    const related = grp.length > 1 ? subjects.length : list.length;
    const many = related > 1 ? ` (${countWords(related)} related problems)` : '';
    let say;
    if (grp.length === 1) {
      say = unknown
        ? `I can't see something your goal ${names[0]} depends on.`
        : `Your goal ${names[0]} may be at risk: ${trimWords(problem, 12)}${many}.`;
    } else {
      say = unknown
        ? `I can't see something your goals ${andWords(names)} depend on.`
        : `${cap(trimWords(problem, 12))} may put your goals ${andWords(names)} at risk${many}.`;
    }
    // A guessed link may relate to the goal; it never "affects your goal, which you marked high".
    const goalWords = grp.length === 1 ? `your goal ${names[0]}` : `your goals ${andWords(names)}`;
    let why;
    if (guess) why = `It may relate to ${goalWords}, but ${grp.length > 1 ? 'those links are' : 'that link is'} my guess, not something you recorded.`;
    else if (grp.length > 1) why = `It affects ${goalWords}.`;
    else why = top.priority && top.priority.why ? clean(top.priority.why) : 'It touches a goal you set.';
    const best = value ? grp.map((e) => e.scored[0]).sort(Value.compareValue)[0] : null;
    return {
      say: guess ? `${say.replace(/\.$/, '')}, though ${grp.length > 1 ? 'those links are' : 'that link is'} my guess.` : say,
      why,
      ref: top.id,
      rank: Math.min(...grp.map((e) => (bandRank[e.top.priority && e.top.priority.band] ?? 2) * 2 + (guess ? 1 : 0))),
      goal_id: goalId,
      subjects,
      ...(best ? { value: { score: best.score, safety: best.safety, reasons: best.reasons } } : {}),
    };
  });
  if (value) return items.sort((a, b) => Value.compareValue(a.value, b.value) || a.rank - b.rank);
  return items.sort((a, b) => a.rank - b.rank);
}

function cannotSeeOf(sit) {
  const cs = sit.cannot_see || {};
  const ids = [...new Set([...(cs.unwired || []), ...((cs.silent || []).map((x) => x.feed)), ...((cs.failing || []).map((x) => x.feed))])].filter(Boolean).sort();
  // Name the sources a person would miss most first: their inbox and approvals before a watchdog.
  const ORDER = ['inboxq', 'hitl', 'voice', 'calendarq', 'contacts', 'sites', 'units', 'security', 'quoxplan', 'sessions', 'runs', 'build'];
  const rank = (f) => { const i = ORDER.indexOf(f); return i < 0 ? ORDER.length : i; };
  const ordered = [...ids].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const names = ordered.map((f) => SOURCE_NAMES[f] || String(f).replace(/[-_]+/g, ' '));
  let sentence = '';
  if (names.length === 1) sentence = `I can't see ${names[0]} right now.`;
  else if (names.length === 2) sentence = `I can't see ${names[0]} or ${names[1]} right now.`;
  else if (names.length > 2) sentence = `I can't see ${names[0]}, ${names[1]} and ${countWords(names.length - 2)} other ${names.length - 2 === 1 ? 'source' : 'sources'} right now.`;
  return { sources: ids, names, sentence };
}

// AQ-9H LADON Phase 3 (plan v6.2 3.1.3): the OFFICE profile. Same contract and the same word rules;
// what feeds the items is the person's own office (decisions waiting, promises due, tasks due,
// hand-offs gone late), ranked deterministically, and coverage is said BEFORE the headline.
const OFFICE_SOURCES = ['approvals', 'commitments', 'actions', 'delegations', 'goals', 'mail', 'calendar', 'contacts'];
const OFFICE_NAMES = {
  approvals: 'your approvals', commitments: 'your promises', actions: 'your tasks', delegations: 'your hand-offs',
  goals: 'your goals', mail: 'your inbox', calendar: 'your calendar', contacts: 'your contacts',
};
const OFFICE_RANK = ['approvals', 'commitments', 'actions', 'delegations'];

function listWords(names) {
  if (names.length <= 1) return names[0] || '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}
function andWords(names) {
  if (names.length <= 1) return names[0] || '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
const whenWords = (at, now) => {
  if (!Number.isFinite(at)) return '';
  const d = at - now;
  return d >= 0 ? `in ${durationWords(d)}` : `${durationWords(-d)} ago`;
};

const isExpiredApproval = (r, now) => Number.isFinite(r.expires_at) && r.expires_at <= now;

/** One item per office source, from its rows (already scoped to the person by the adapter). */
function officeItem(kind, rows, now) {
  const by = (f) => (a, b) => (Number.isFinite(f(a)) ? f(a) : Infinity) - (Number.isFinite(f(b)) ? f(b) : Infinity);
  if (kind === 'approvals') {
    // AQ-9H LADON Phase 5 (A2): a card that ran out before the person decided is said as "expired, ask again",
    // never hidden and never worded "it expires ... ago". Live cards lead (soonest expiry first); expired follow.
    const gone = rows.filter((r) => isExpiredApproval(r, now)).sort(by((r) => r.expires_at));
    const live = rows.filter((r) => !isExpiredApproval(r, now)).sort(by((r) => r.expires_at));
    const first = live[0] || gone[0];
    let what = trimWords(clean(first.what), 12).replace(/^[A-Z]/, (c) => c.toLowerCase());
    // Never read a card's machinery aloud: if the words still fail the quality gate, say it plainly; the ref keeps the card.
    if (!what || require('./briefQuality.js').lintBrief(what, { surface: 'cli' }).findings.length) what = 'an action an agent asked to take';
    if (!live.length) {
      const say = gone.length === 1
        ? `Expired, ask again: ${what}.`
        : `${cap(countWords(gone.length))} approvals expired before you decided, ask again.`;
      return { say, why: 'It ran out before you decided; ask for it again to bring it back.', at: first.expires_at };
    }
    const exp = Number.isFinite(first.expires_at) ? `, it expires ${whenWords(first.expires_at, now)}` : '';
    const tail = gone.length ? `; ${countWords(gone.length)} expired, ask again` : '';
    const say = live.length === 1
      ? `Waiting for your approval: ${what}${exp}${tail}.`
      : `${cap(countWords(live.length))} approvals are waiting on you${Number.isFinite(first.expires_at) ? `, the first expires ${whenWords(first.expires_at, now)}` : ''}${tail}.`;
    return { say, why: 'It is waiting on your decision.', at: first.expires_at };
  }
  if (kind === 'commitments') {
    rows.sort(by((r) => r.due_at));
    const first = rows[0];
    const who = first.counterparty ? clean(first.counterparty) : '';
    const what = trimWords(clean(first.what), 10);
    const due = Number.isFinite(first.due_at) ? `, due ${whenWords(first.due_at, now)}` : '';
    const lead = first.direction === 'owed_to_me'
      ? `${who || 'Someone'} owes you: ${what}${due}`
      : `You promised${who ? ` ${who}` : ''}: ${what}${due}`;
    const firstOf = first.direction === 'owed_to_me' ? `the first from ${who || 'someone'}: ${what}${due}` : `the first${who ? ` to ${who}` : ''}: ${what}${due}`;
    const say = rows.length === 1 ? `${lead}.` : `${cap(countWords(rows.length))} promises are due soon, ${firstOf}.`;
    return { say, why: first.status === 'at_risk' ? 'It is at risk of slipping.' : 'It is due soon.', at: first.due_at };
  }
  if (kind === 'actions') {
    rows.sort(by((r) => r.due_at));
    const first = rows[0];
    const title = trimWords(clean(first.title), 10);
    const late = Number.isFinite(first.due_at) && first.due_at < now;
    const say = rows.length === 1
      ? `${late ? 'Task past its date' : 'Task due today'}: ${title}.`
      : `${cap(countWords(rows.length))} tasks are due or past their date, the oldest: ${title}.`;
    return { say, why: late ? 'It is past its due date.' : 'It is due today.', at: first.due_at };
  }
  // delegations (AQ-9H LADON Phase 6 slice 4, plan 3.1.4): a hand-off that did not come back by its deadline.
  // The task text was never stored, so a hand-off is named by the assistant it went to and when, never by what it was.
  rows.sort(by((r) => r.deadline_at));
  const first = rows[0];
  const to = assistantWords(first.to);
  const again = rows.filter((r) => r.state === 'reraised').length;
  const ago = Number.isFinite(first.deadline_at) && first.deadline_at <= now ? `, ${durationWords(now - first.deadline_at)} ago` : '';
  let say;
  if (rows.length === 1) {
    say = first.state === 'reraised'
      ? `A hand-off to ${to} did not come back by its deadline${ago}; it was raised again and is still out.`
      : `A hand-off to ${to} did not come back by its deadline${ago}.`;
  } else {
    const tail = again ? `; ${countWords(again)} ${again === 1 ? 'was' : 'were'} raised again and ${again === 1 ? 'is' : 'are'} still out` : '';
    say = `${cap(countWords(rows.length))} hand-offs did not come back by their deadline, the oldest to ${to}${tail}.`;
  }
  const why = again ? 'It was raised again once and has still not come back.' : 'Work you handed on has not come back.';
  return { say, why, at: first.deadline_at };
}

// The office specialists by what they do, never their machine ids (a code read aloud is noise).
const ASSISTANT_WORDS = {
  inboxq: 'the inbox assistant', 'calendar-q': 'the calendar assistant', 'action-q': 'the task assistant',
  notesq: 'the notes assistant', contactsq: 'the contacts assistant', 'fixture-stall': 'the test stall assistant',
};
function assistantWords(id) {
  const k = String(id || '').trim().toLowerCase();
  if (!k) return 'a specialist';
  if (ASSISTANT_WORDS[k]) return ASSISTANT_WORDS[k];
  const plain = clean(k.replace(/[-_]+/g, ' ')).trim();
  return plain ? `the ${plain} assistant` : 'a specialist';
}

function composeOffice({ orgId, scope, insights = [], surface = 'cli', detail = 2, now, office }) {
  const src = (office && office.sources) || {};
  // Hand-offs are a source only when the durable table feeds them (3.1.4, Phase 6 slice 4: briefService's
  // delegations adapter, while lucid-world is open). With no feed they are not a source at all, as before.
  const expected = OFFICE_SOURCES.filter((k) => k !== 'delegations' || src[k]);
  const coverage = {};
  for (const k of expected) coverage[k] = (src[k] && src[k].coverage && src[k].coverage.state) || 'not_connected';
  const unseen = expected.filter((k) => coverage[k] !== 'ok');
  const failing = unseen.filter((k) => coverage[k] === 'down' || coverage[k] === 'stale');

  // Cite or omit: a row without its source id is never said.
  const rowsOf = (k) => (coverage[k] === 'ok' && src[k] && Array.isArray(src[k].items) ? src[k].items : [])
    .filter((r) => r && typeof r.id === 'string' && r.id);
  const candidates = [];
  if (coverage.goals === 'ok') {
    for (const g of goalItems(insights)) candidates.push({ kind: 'goals', say: g.say, why: g.why, refs: [g.ref] });
  }
  const KEY = { approvals: 'expires_at', commitments: 'due_at', actions: 'due_at', delegations: 'deadline_at' };
  const office_items = [];
  for (const k of OFFICE_RANK) {
    const rows = rowsOf(k);
    if (!rows.length) continue;
    const it = officeItem(k, rows.slice(), now);
    const t = (r) => (Number.isFinite(r[KEY[k]]) ? r[KEY[k]] : Infinity);
    // Approvals: live cards first, then the expired ones (Phase 5), each by expiry.
    if (k === 'approvals') {
      const live = rows.filter((r) => !isExpiredApproval(r, now)).sort((a, b) => t(a) - t(b));
      const gone = rows.filter((r) => isExpiredApproval(r, now)).sort((a, b) => t(a) - t(b));
      office_items.push({ kind: k, say: it.say, why: it.why, refs: [...live, ...gone].map((r) => r.id) });
      continue;
    }
    office_items.push({ kind: k, say: it.say, why: it.why, refs: rows.slice().sort((a, b) => t(a) - t(b)).map((r) => r.id) });
  }
  const all = [...office_items, ...candidates];
  const items = all.slice(0, MAX_ITEMS).map((x) => ({ kind: x.kind, say: x.say, why: x.why, ref: x.refs[0], refs: x.refs }));
  const more = all.length - items.length;

  const checked = expected.filter((k) => coverage[k] === 'ok').map((k) => OFFICE_NAMES[k]);
  const headline = items.length
    ? (items.length === 1 ? 'One thing needs you.' : `${cap(countWords(items.length))} things need you.`)
    : unseen.length ? 'Nothing I can see needs you today.' : `Nothing needs you today; I checked ${andWords(checked)}.`;
  const coverageLine = unseen.length
    ? `I can't see ${listWords(unseen.map((k) => OFFICE_NAMES[k]))} ${failing.length ? 'right now' : 'yet'}.`
    : '';

  const render = (surf, det) => {
    const lines = [];
    if (coverageLine) lines.push(coverageLine);
    lines.push(headline);
    if (det >= 2) for (const it of items) lines.push(det >= 3 ? `${it.say} ${it.why} [${it.refs.join(', ')}]` : it.say);
    if (det >= 2 && more > 0) lines.push("There's more if you want it.");
    return lines.join(surf === 'voice' ? ' ' : '\n');
  };

  return {
    v: CONTRACT_VERSION,
    org_id: orgId,
    scope,
    profile: 'office',
    surface,
    detail,
    as_of: new Date(now).toISOString(),
    state: failing.length ? 'partial' : 'issued',
    headline,
    items,
    more_available: more,
    coverage,
    cannot_see: { sources: unseen, names: unseen.map((k) => OFFICE_NAMES[k]) },
    text: render(surface, detail),
    spoken: render('voice', Math.min(detail, 2)),
  };
}

/**
 * @param {object} p
 * @param {string} p.orgId authenticated org
 * @param {{type: 'user'|'org', user_id?: string}} p.scope
 * @param {object} p.situation a LUCID situation (situationFor(...).situation)
 * @param {object[]} [p.insights] LI-2 insights visible to this person
 * @param {'voice'|'cli'|'chat'|'dashboard'} [p.surface]
 * @param {1|2|3} [p.detail] 1 headline only, 2 headline + items (default), 3 + why and refs (never spoken)
 * @param {'platform'|'office'} [p.profile] office (AQ-9H Phase 3): the person's own office sources, coverage first
 * @param {{sources: object}} [p.office] per-source {coverage: {state, as_of}, items[]} from briefService's office adapters
 * @param {{goals: object[], feedback: object|Map}} [p.value] LI-4 goal-aware Value scorer (org setting value_scorer).
 *   Absent = today's order, unchanged. Present = safety/incident items first (goal-linked or not), then goal items by
 *   value; the brief carries `ranking: 'value'` and each item its `value` {score?, safety, reasons}. Platform profile only.
 */
function composeBrief({ orgId, scope, situation, insights = [], surface = 'cli', detail = 2, now = Date.now(), profile, office, value }) {
  if (profile === 'office') return composeOffice({ orgId, scope, insights, surface, detail, now, office });
  const sit = situation || {};
  const needs = Array.isArray(sit.needs_you) ? sit.needs_you : [];
  const fromGoals = goalItems(insights, value || null);
  const covered = new Set(fromGoals.flatMap((g) => g.subjects));
  const rest = needs.filter((n) => !covered.has(n.subject || n.ref));

  // A plan decision waits on you however old it is; an approval older than two weeks is backlog.
  const waiting = rest.filter((n) => isWaitingOnPerson(n) && (isDecision(n) || ageOf(n, now) == null || ageOf(n, now) <= WAITING_MAX_MS));
  const today = rest.filter((n) => !isWaitingOnPerson(n) && ageOf(n, now) != null && ageOf(n, now) <= TODAY_MS && n.urgency !== 'fyi');
  const backlog = rest.length - waiting.length - today.length;

  const grouped = (list, opts) => {
    const m = new Map();
    for (const n of list) { const k = groupKey(n); if (!m.has(k)) m.set(k, []); m.get(k).push(n); }
    return [...m.values()].map((g) => ({ ...sayGroup(g, now, opts), ref: g[0].ref || g[0].subject, size: g.length,
      ...(value ? { value: g.some((n) => Value.isIncident(n))
        ? { safety: true, reasons: ['It is a safety or incident item, so it stays at the top whatever the goals or feedback say.'] }
        : { safety: false, reasons: [] } } : {}) }));
  };
  let candidates = [...fromGoals, ...grouped(waiting, { waiting: true }), ...grouped(today, { waiting: false })];
  // LI-4 HARD SAFETY INVARIANT: with the scorer on, every safety/incident item leads (stable within each half).
  if (value) candidates = [...candidates.filter((c) => c.value.safety), ...candidates.filter((c) => !c.value.safety)];
  const items = candidates.slice(0, MAX_ITEMS).map(({ say, why, ref, value: v }) => (value ? { say, why, ref, value: v } : { say, why, ref }));
  const more = (candidates.length - items.length) + backlog;

  const cs = cannotSeeOf(sit);
  // "Nothing needs you" only when nothing at all is open; a backlog alone is "nothing new".
  const headline = !items.length
    ? (more > 0 ? 'Nothing new needs you.' : 'Nothing needs you right now.')
    : items.length === 1 ? 'One thing needs you.' : `${cap(countWords(items.length))} things need you.`;
  const backlogItems = rest.filter((n) => !waiting.includes(n) && !today.includes(n));
  const kindCount = new Map();
  for (const n of backlogItems) kindCount.set(n.kind, (kindCount.get(n.kind) || 0) + 1);
  const top = [...kindCount.entries()].sort((a, b) => b[1] - a[1])[0];
  const KIND_PLURAL = { security: 'security findings', run: 'failed agent runs', unit: 'failed services', kuma: 'monitor alerts', container: 'stopped containers', site: 'site alerts', approval: 'old approvals' };
  const mostly = top && backlogItems.length >= 3 && top[1] / backlogItems.length >= 0.5 && KIND_PLURAL[top[0]] ? `, mostly ${KIND_PLURAL[top[0]]},` : '';
  const moreLine = more > 0 ? (items.length ? "There's more if you want it." : `There's an older backlog${mostly} if you want it.`) : '';
  // What is in motion, in one line, only when little needs the person (it answers "what are my sessions up to?").
  const sessions = (sit.in_motion || []).filter((x) => x.kind === 'session').length;
  const motion = items.length < 2 && sessions ? `${cap(countWords(sessions))} ${sessions === 1 ? 'session is' : 'sessions are'} working.` : '';
  const question = surface === 'voice' && waiting.length && items.length ? 'Want me to go through what is waiting on you?' : '';

  const lines = [headline];
  if (detail >= 2) for (const it of items) lines.push(detail >= 3 ? `${it.say} ${it.why} [${it.ref}]` : it.say);
  if (moreLine && detail >= 2) lines.push(moreLine);
  if (motion && detail >= 2) lines.push(motion);
  if (cs.sentence) lines.push(cs.sentence);
  if (question && detail >= 2) lines.push(question);
  const text = lines.join(surface === 'voice' ? ' ' : '\n');

  return {
    v: CONTRACT_VERSION,
    org_id: orgId,
    scope,
    surface,
    detail,
    as_of: new Date(now).toISOString(),
    headline,
    items,
    more_available: more,
    cannot_see: { sources: cs.sources, names: cs.names },
    text,
    counts: { goal_linked: fromGoals.length, waiting: waiting.length, today: today.length, backlog, legacy_needs_you: needs.length },
    ...(value ? { ranking: 'value' } : {}),
  };
}

module.exports = { composeBrief, OFFICE_SOURCES, OFFICE_NAMES, clean, trimWords, countWords, durationWords, SOURCE_NAMES, MAX_ITEMS, sayGroup };
