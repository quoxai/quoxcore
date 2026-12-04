/**
 * Local intent hints. When a message is plainly a client command in words, the turn is NOT intercepted
 * (the model still answers); the client only prints one dim `tip: /command` line above the answer.
 * Exact, anchored patterns on the whole message: anything with extra words is ordinary chat.
 */
const WORD = '([A-Za-z0-9][\\w.-]{0,39})';
// Questions answered by a local panel (/context, /cost, /status): the panel prints above the answer.
const PANELS = [
  [/^(?:how much (?:of (?:the|my|our) )?context (?:have (?:we|i) used|has been used|is (?:used|left)|are we using|am i using|do (?:we|i) have left)|what(?:'s| is) (?:the|my|our) context(?: usage)?|context usage)$/i, '/context'],
  [/^(?:what(?:'s| is) (?:this|it) costing(?: (?:me|us))?|how much (?:has|did) (?:this|it) cost(?: (?:me|us))?(?: so far)?|how much (?:have (?:i|we)|am i|are we) spen(?:t|ding)(?: so far)?|what(?:'s| is| has been) (?:the|my|our) (?:cost|spend|usage)(?: so far)?)$/i, '/cost'],
  [/^(?:what(?:'s| is) my status|what(?:'s| is) the status|show (?:me )?my status|status)$/i, '/status']
];
function PANEL_RULES() { return PANELS.map(([re, cmd]) => [re, () => cmd]); }

// AS-5: words that are not a session or agent name ("what is it doing", "go into detail").
const NOT_A_NAME = new Set(['it', 'this', 'that', 'he', 'she', 'they', 'you', 'everyone', 'everybody', 'everything', 'anyone', 'anybody', 'something', 'detail', 'details', 'more', 'depth']);
const named = (w, fmt) => (NOT_A_NAME.has(w.toLowerCase()) ? null : fmt(w.toLowerCase()));

// QUOXIDENTITY AS-5: "what is Vulcan doing" peeks (read only); "go into Seer" is attach (it asks yes or no first)
const PEEK_RE = new RegExp(`^what(?:'s| is) ${WORD} (?:doing|up to)(?: (?:right )?now)?$`, 'i');
const ATTACH_RE = new RegExp(`^(?:please )?(?:go|get|take me|jump) into(?: the)? ${WORD}(?: session| agent)?(?: please)?$`, 'i');

// QUOXIDENTITY AS-13 (owner 2026-11-18): "connect to VULCAN", "connect to the vulcan session", "open the wazuh one",
// "peek at vulcan"; "... or create one if it's not already running" is ONE intent (connect, else start). Anchored, every
// part bounded (no nested quantifiers), and the name is one WORD.
const CONNECT_VERB = '(?:please )?(?:connect(?: me)? to|open|get me into|take me to|bring up|switch to)';
const CONNECT_BODY = `${CONNECT_VERB}(?: the)? ${WORD}(?: (?:session|one|agent))?`;
const OR_START = "(?:,)? or (?:create|start|make|spin up|fire up|open)(?: (?:one|it|a new one|a session|a new session))?(?: up)?"
  + "(?: if (?:it(?:'s| is)(?:n't| not)|one(?:'s| is)(?:n't| not)|there(?:'s| is) (?:none|no one|not one))(?: already)?(?: (?:running|up|open|there|alive))?)?";
const CONNECT_RE = new RegExp(`^${CONNECT_BODY}(?: please)?$`, 'i');
const CONNECT_OR_START_RE = new RegExp(`^${CONNECT_BODY}${OR_START}(?: please)?$`, 'i');
const PEEK_AT_RE = new RegExp(`^(?:please )?(?:peek|(?:have|take) a (?:peek|look)) (?:at|in|into)(?: the)? ${WORD}(?: (?:session|one|agent))?(?: please)?$`, 'i');
// Words a connect or peek never names: the things "open" and "connect to" usually mean in chat.
const NOT_A_TARGET = new Set(['dashboard', 'approvals', 'inbox', 'settings', 'file', 'files', 'link', 'url', 'browser', 'terminal', 'window', 'tab', 'door', 'page', 'my', 'your', 'our', 'up', 'server', 'docker', 'internet', 'network', 'vpn', 'wifi', 'database', 'db']);

const RULES = [
  [PEEK_RE, (m) => named(m[1], (n) => `/sessions peek ${n}`)],
  [ATTACH_RE, (m) => named(m[1], (n) => `/sessions attach ${n}`)],
  // owner 2026-10-15: "attach to TRIAGE-Q agent" / "reattach to ..." took four turns; the tip must catch them
  [new RegExp(`^(?:please )?(?:re)?attach(?: me)?(?: to)?(?: the)? ${WORD}(?: agent)?(?: please)?$`, 'i'), (m) => `/attach ${m[1].toLowerCase()}`],
  [/^rename (?:this|the|my) (?:session|conversation|chat) (?:to|as) ([\w.-]+(?: [\w.-]+){0,2})$/i, (m) => m[1].split(' ').some(w => /^(and|then|but|so|please)$/i.test(w)) ? null : `/rename ${m[1]}`],
  [/^(?:what(?:'s| is) running|what is running now)$/i, () => '/roster'],
  [/^(?:show|list|open) (?:my |the )?(?:pending )?approvals$/i, () => '/approvals'],
  [/^(?:what(?:'s| is)|show me what(?:'s| is)) (?:waiting|pending) (?:for )?(?:my )?approval$/i, () => '/approvals'],
  [/^(?:so )?(?:what (?:did i miss|have i missed)(?: (?:while|when) i was (?:away|out|gone|offline))?|what (?:happened|changed) (?:while|when) i was (?:away|out|gone|offline)|(?:did )?anything happen(?:ed)? while i was (?:away|out|gone|offline)|catch me up)$/i, () => '/away'],
  [/^(?:(?:give me |show me |can i get )?(?:a |the )?sit ?rep(?: please)?|what(?:'s| is) the situation(?: now)?|situation report(?: please)?)$/i, () => '/sitrep'],
  [/^(?:how(?:'s| is) (?:the |my |our )?fleet(?: doing)?|(?:show|list) (?:me )?(?:the |my |our )?fleet|fleet (?:status|health)|what(?:'s| is) (?:the )?(?:state|health) of (?:the |my |our )?(?:fleet|computers|servers))$/i, () => '/fleet'],
  [/^(?:open|show|take me to|go to) (?:me )?(?:to )?(?:the |my )?(?:quox )?(?:web )?dashboard$/i, () => '/dashboard'],
  [/^detach(?: from (?:the )?agent)?$/i, () => '/detach'],
  [/^(?:clear|cls|clear (?:the )?screen)$/i, () => '/clear'], // owner typed bare "clear" (2026-10-15)
  [/^(?:start )?(?:a )?new conversation$/i, () => '/new'],
  [/^(?:please )?(?:compact|summari[sz]e and compact|compress) (?:this|the|our|my) (?:conversation|chat|session|context)(?: please)?$/i, () => '/compact'],
  [/^(?:please )?(?:update|upgrade) (?:the |my |this )?(?:quox )?(?:server|install|instance|quox)(?: (?:to (?:the )?latest|please))?$/i, () => 'quox server update --dry-run (in a terminal; shows the plan first)'],
  [/^(?:please )?roll ?back (?:the |my |this )?(?:quox )?(?:server|install|instance|update)$/i, () => 'quox server rollback --dry-run (in a terminal)'],
  [/^(?:please )?uninstall (?:the |my |this )?(?:quox )?(?:server|install|instance|quox)$/i, () => 'quox server uninstall --dry-run (in a terminal; lists what goes first)'],
  [/^(?:what version is (?:the |my )?(?:quox )?server(?: on| running)?|is (?:the |my )?(?:quox )?server (?:up to date|healthy)|server status)$/i, () => '/server'],
  [/^(?:make|create|write) (?:a )?(?:support|diag(?:nostic)?s?) bundle$/i, () => 'quox server diag (in a terminal; written locally, never uploaded)'],
  ...PANEL_RULES(),
  [CONNECT_RE, (m) => (targetName(m[1]) ? `/sessions connect ${m[1].toLowerCase()}` : null)],
  [PEEK_AT_RE, (m) => (targetName(m[1]) ? `/sessions peek ${m[1].toLowerCase()}` : null)]
];

/** -> `tip: /attach seer` or null. */
export function intentHint(text) {
  const t = String(text || '').trim().replace(/[.?!]+$/, '').trim();
  if (!t || t.includes('\n') || t.startsWith('/')) return null;
  for (const [re, fmt] of RULES) { const m = re.exec(t); const r = m && fmt(m); if (r) return `tip: ${r}`; }
  return null;
}

/** -> '/context' | '/cost' | '/status' when the message asks a question a local panel answers, else null. */
export function intentPanel(text) {
  const t = String(text || '').trim().replace(/[.?!]+$/, '').trim();
  if (!t || t.includes('\n') || t.startsWith('/')) return null;
  for (const [re, cmd] of PANELS) if (re.test(t)) return cmd;
  return null;
}

// Owner order 2026-11-17 ("fire up the tmux session for HERALD ... for me"): start and restart, answered in Quoxon.
const START_VERB = '(?:please )?(?:start|fire up|spin up|launch|bring up|open up|create)(?: me)?(?: (?:a|an|the))?(?: new)?';
const AS_AGENT = `(?: as(?: (?:the )?agent)? ${WORD})?(?: please)?`;
const START_FOR_RE = new RegExp(`^${START_VERB}(?: tmux)? session (?:for|called|named) ${WORD}${AS_AGENT}$`, 'i');
const START_RE = new RegExp(`^${START_VERB} ${WORD}(?: tmux)?(?: session)?${AS_AGENT}$`, 'i');
const RESTART_RE = new RegExp(`^(?:please )?restart(?: the)? ${WORD}(?: session)?(?: please)?$`, 'i');
// Words that read as the thing being started, never a session name ("start a new conversation", "start it").
const NOT_A_SESSION = new Set(['conversation', 'chat', 'thread', 'session', 'sessions', 'tmux', 'new', 'one', 'another', 'over', 'again', 'quox', 'quoxon']);
const sessionName = (w) => Boolean(w) && !NOT_A_NAME.has(w.toLowerCase()) && !NOT_A_SESSION.has(w.toLowerCase());
function targetName(w) { return sessionName(w) && !NOT_A_TARGET.has(String(w).toLowerCase()); }
// QUOXIDENTITY AS-18 (owner 2026-11-18): "bring everyone back after the reboot" / "restore the sessions" -> an offer of
// /restore. Anchored and bounded: the whole message, no free words.
const AFTER_BOOT = '(?: after (?:the |a |that )?(?:reboot|restart|shutdown|power cut|outage))?';
const RESTORE_INTENT_RE = new RegExp(`^(?:please )?(?:(?:restore|bring back) (?:the |my |all (?:the |my )?|our )?(?:sessions|agents|terminals|everyone|everybody)|bring (?:everyone|everybody|(?:the |my |all (?:the |my )?)?(?:sessions|agents|terminals)) back|restore everyone|restore everybody)${AFTER_BOOT}(?: please)?$`, 'i');

/**
 * QUOXIDENTITY AS-6: "what is X doing" -> { verb: 'peek', name } ; "go into X" -> { verb: 'attach', name } ; else null.
 * The caller decides whether X names something here (core/sessionResolve.js); only then is the line answered locally.
 */
export function sessionsIntent(text) {
  const t = String(text || '').trim().replace(/[.?!]+$/, '').trim();
  if (!t || t.includes('\n') || t.startsWith('/') || t.length > 200) return null;
  // AS-13 (owner 2026-11-18): connect, connect-or-start and peek at, read before start ("bring up vulcan" goes in).
  const cs = CONNECT_OR_START_RE.exec(t);
  if (cs && targetName(cs[1])) return { verb: 'connect', name: cs[1], orStart: true };
  const cn = CONNECT_RE.exec(t);
  if (cn && targetName(cn[1])) return { verb: 'connect', name: cn[1], ...(/^(?:please )?bring up /i.test(t) ? { orStart: true } : {}), ...(/ (?:session|one)(?: please)?$/i.test(t) ? { saidSession: true } : {}) }; // bring up: start it if it is not running; saidSession: the words name a session (SDK-TEAM regression: 'connect to GitHub' is an account)
  const pa = PEEK_AT_RE.exec(t);
  if (pa && targetName(pa[1])) return { verb: 'peek', name: pa[1], direct: true };
  // Owner live proof 2026-11-18: "start a TEST session as herald" went to the model, which handed him commands to paste.
  for (const re of [START_FOR_RE, START_RE]) {
    const m = re.exec(t);
    if (m && sessionName(m[1])) return { verb: 'start', name: m[1], as: m[2] && sessionName(m[2]) ? m[2].toLowerCase() : null };
  }
  if (RESTORE_INTENT_RE.test(t)) return { verb: 'restore' };
  const rm = RESTART_RE.exec(t);
  if (rm && sessionName(rm[1])) return { verb: 'restart', name: rm[1] };
  for (const [re, verb] of [[PEEK_RE, 'peek'], [ATTACH_RE, 'attach']]) {
    const m = re.exec(t);
    const name = m && named(m[1], (n) => n);
    if (name) return { verb, name };
  }
  return null;
}

// QUOXIDENTITY AS-20 (owner 2026-11-19): "what is everyone doing" / "progress report" / "how is everyone doing" run
// /progress-report at once (read only, nothing to say yes to). Anchored and bounded; "what is X doing" stays the peek.
const PROGRESS_RES = [
  /^(?:so )?what(?:'s| is| are) (?:every(?:one|body)|all (?:the |my )?sessions) (?:doing|up to|working on)(?: (?:right )?now)?(?: please)?$/i,
  /^(?:so )?how(?:'s| is| are) (?:every(?:one|body)|all (?:the |my )?sessions|the sessions) (?:doing|getting on)(?: (?:right )?now)?(?: please)?$/i,
  /^(?:(?:give me|show me|can i (?:get|have)|i want) )?(?:a |the )?progress report(?: please)?$/i,
];

/** -> true when the message asks how every session is doing (answered locally by /progress-report), else false. */
export function progressIntent(text) {
  const t = String(text || '').trim().replace(/[.?!]+$/, '').trim();
  if (!t || t.includes('\n') || t.startsWith('/') || t.length > 120) return false;
  return PROGRESS_RES.some((re) => re.test(t));
}

// QUOXIDENTITY AS-19 (owner OK 2026-11-18): "wake everyone" in chat. Anchored and bounded: the whole line, nothing more.
const RALLY_RE = /^(?:please )?(?:get everyone moving|wake (?:them all|everyone) up|rally the sessions)(?: please)?$/i;

/** -> true when the line asks to nudge every session here (the caller offers /rally's own y/N), else false. */
export function rallyIntent(text) {
  const raw = String(text || '');
  if (raw.length > 80) return false;
  const t = raw.trim().replace(/[.?!]+$/, '').trim();
  if (!t || t.includes('\n') || t.startsWith('/')) return false;
  return RALLY_RE.test(t);
}

// QUOXIDENTITY AS-21 (owner 2026-11-19): "remind me at 9 to <thing>" / "remind me in 30 minutes to <thing>" -> an offer of
// `/slot say <your slot> --at <time> "<thing>"`. Anchored, every part bounded: the time is a clock time (H, H:MM, with
// am/pm) or a count of minutes/hours; the thing is one line of up to 80 characters with no double quote.
const REMIND_HEAD = '^(?:please )?(?:can you |could you )?remind me ';
const REMIND_THING = ' (?:to|that|about) ([^"\\n]{1,80})$';
const REMIND_AT_RE = new RegExp(`${REMIND_HEAD}(?:at|by) (\\d{1,2})(?::([0-5]\\d))? ?(am|pm)?${REMIND_THING}`, 'i');
const REMIND_IN_RE = new RegExp(`${REMIND_HEAD}in (\\d{1,3}|an?) (minutes?|mins?|hours?|hrs?)(?: time)?${REMIND_THING}`, 'i');
const pad2 = (n) => String(n).padStart(2, '0');
// "... to x and also deploy": a second ask in the same line goes to the model, never into a reminder.
const COMPOUND_RE = /\b(?:and|then) (?:also|then|after that)\b|\balso (?:deploy|run|do|send|start)\b/i;

/** -> { at: 'HH:MM' | '+Nm' | '+Nh', thing } or null. */
export function remindIntent(text) {
  const t = String(text || '').trim().replace(/[.!]+$/, '').trim();
  if (!t || t.includes('\n') || t.startsWith('/') || t.length > 160 || COMPOUND_RE.test(t)) return null;
  let m = REMIND_AT_RE.exec(t);
  if (m) {
    let hh = Number(m[1]);
    const mm = m[2] ? Number(m[2]) : 0;
    const ap = m[3] ? m[3].toLowerCase() : null;
    if (ap) { if (hh < 1 || hh > 12) return null; hh = (hh % 12) + (ap === 'pm' ? 12 : 0); } else if (hh > 23) return null;
    const thing = m[4].trim();
    return thing ? { at: `${pad2(hh)}:${pad2(mm)}`, thing } : null;
  }
  m = REMIND_IN_RE.exec(t);
  if (m) {
    const n = /^an?$/i.test(m[1]) ? 1 : Number(m[1]);
    const unit = /^h/i.test(m[2]) ? 'h' : 'm';
    const minutes = unit === 'h' ? n * 60 : n;
    if (n < 1 || minutes > 30 * 24 * 60) return null;
    const thing = m[3].trim();
    return thing ? { at: `+${n}${unit}`, thing } : null;
  }
  return null;
}
