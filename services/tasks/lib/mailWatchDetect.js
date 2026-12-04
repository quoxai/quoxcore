/**
 * mailWatchDetect.js: "wait for an email from X" recognised server-side (QLOOP, 2026-10-26).
 *
 * A port of collector/lib/loopPlan.js detectMailWatch (the tasks service ships in its own container and cannot import the
 * collector). test/loopMailWatchDerive.test.js pins the two to the same answers. The tasks create is the single choke point
 * every loop passes through (CLI offer, chat tool, any client), so a mail watch that arrives without its done_check, its mail
 * tools or a real time box is completed here and can never silently fall back to model-turn polling.
 */

const MAIL_WAIT_CUE_RE = /\b(?:wait(?:ing)?\s+for|watch(?:ing)?\b(?:[^.;!?]|\.(?=\w)){0,80}?\bfor|keep\s+(?:an\s+eye\s+out|watching|checking)\s+for|look\s+out\s+for|check(?:ing)?\b(?:[^.;!?]|\.(?=\w)){0,80}?\b(?:inbox|mail(?:box)?|e-?mails?)|monitor(?:ing)?\b(?:[^.;!?]|\.(?=\w)){0,80}?\b(?:inbox|mail(?:box)?|e-?mails?)|(?:let\s+me\s+know|tell\s+me|notify\s+me|ping\s+me|alert\s+me|message\s+me)\s+(?:when|once)|(?:send|raise|file)\s+(?:me\s+)?an?\s+(?:alert|notice|notification)|sit\s+and\s+(?:watch|wait))\b/i;
const MAIL_FROM_RE = /\b(?:an?\s+|the\s+|any\s+|my\s+)?(?:e-?mails?|mails?|messages?|repl(?:y|ies)|responses?)\s+(?:from|by)\s+(.+)$/i;
const MAIL_FROM_END_RE = /^(.+?)(?=\s+(?:that|which|who|should|will|to|in|into|on|and|or|then|arrives?|arrived|arriving|comes?|coming|lands?|has|have|gets?|is|so|because|for|when|once|if|please|before|after)\b|\s+at\s+(?:my|your|our|the|this)\b|[,;!?]|\.(?:\s|$)|$)/i;
const EMAIL_ADDR_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const DURATION_RE = /\b(?:for|over|within)\s+(?:the\s+)?(?:next|another|about|around|roughly)?\s*(\d+)\s*(second|sec|minute|min|hour|hr)s?\b/i;

/** Further senders named after the first ("Also, watch out for any from examplesender@me.com", "or from Sam at Acme"). */
function extraSenders(text, primary) {
  const out = [];
  const seen = new Set([primary.toLowerCase()]);
  const add = (v) => { const f = String(v || '').replace(/^(?:the|a|an|my)\s+/i, '').replace(/[\s.,;!?]+$/, '').trim().slice(0, 120); if (f.length >= 2 && !seen.has(f.toLowerCase())) { seen.add(f.toLowerCase()); out.push(f); } };
  // an address that follows the word "from" is a sender, not the mailbox
  for (const m of text.matchAll(new RegExp(`\\bfrom\\s+(${EMAIL_ADDR_RE.source})`, 'gi'))) add(m[1]);
  // "also / or / as well as ... from <name>"
  for (const m of text.matchAll(/\b(?:also|or|as well as|plus)\b[^;!?]*?\bfrom\s+(\S.*)$/gi)) {
    const end = MAIL_FROM_END_RE.exec(m[1]);
    add(end ? end[1] : m[1]);
  }
  return out.slice(0, 4);
}

/** -> null | { from, account, also? }  (from: the first sender as the user said it; also: further senders; account: a mailbox address they named, else null) */
export function detectMailWatch(message) {
  const text = String(message || '').replace(/\s+/g, ' ').trim();
  if (!text || !MAIL_WAIT_CUE_RE.test(text)) return null;
  const m = MAIL_FROM_RE.exec(text);
  if (!m) return null;
  const end = MAIL_FROM_END_RE.exec(m[1]);
  const from = (end ? end[1] : m[1]).replace(/^(?:the|a|an|my)\s+/i, '').replace(/[\s.]+$/, '').trim().slice(0, 120);
  if (from.length < 2) return null;
  const also = extraSenders(text, from);
  const senders = new Set([from.toLowerCase(), ...also.map((a) => a.toLowerCase())]);
  const addrs = (text.match(new RegExp(EMAIL_ADDR_RE.source, 'g')) || []).filter((a) => !senders.has(a.toLowerCase()));
  return { from, account: addrs.length ? addrs[0] : null, ...(also.length ? { also } : {}) };
}


const MAIL_TOOLS = ['mail_search', 'send_notification']
const FILE_READ_ONLY = new Set(['Read', 'Grep', 'Glob'])
const MAX_MS = 7200000
const MAIL_TURNS = 6
const unitS = (u) => { const x = u.toLowerCase(); return x.startsWith('sec') ? 1 : x.startsWith('min') ? 60 : 3600 }

/**
 * Mutates a loop-create body. A loop whose goal text (goal_condition, description, title or until) is mail-watch-shaped gets:
 * the mail_arrived done_check (all senders), a 60s cadence when none, mail_search + send_notification in scope (a scope of only
 * file-read tools the model guessed is replaced), a time box of the stated time or 2 hours (the 600s default is not a box
 * anyone asked for) and a turn cap sized for the notices. A done_check the client sent is left alone. Returns true if it changed anything.
 */
export function deriveMailWatchFallback(body) {
  if (!body || body.execution_mode !== 'loop') return false
  if (body.done_check !== undefined && body.done_check !== null) return false
  const texts = [body.goal_condition, body.description, body.title, body.until].filter(t => typeof t === 'string' && t.trim())
  // the text that names the MOST senders wins (the owner's words say both; a model rewrite may say one)
  const found = texts.map(t => ({ t, m: detectMailWatch(t) })).filter(x => x.m)
  if (!found.length) return false
  const best = found.reduce((a, b) => ((b.m.also || []).length > (a.m.also || []).length ? b : a))
  const goal = best.t
  // only a scope that reads mail already, or one the model filled with nothing but file-read tools, is a mail watch's to complete;
  // a scope deliberately holding other tools (WebFetch, Bash...) is left as the client wrote it
  const given = Array.isArray(body.capability_scope) ? body.capability_scope.map(t => String(t).trim()).filter(Boolean) : []
  if (!given.includes('mail_search') && !(given.length && given.every(t => FILE_READ_ONLY.has(t)))) return false
  const mail = best.m
  body.done_check = [{ kind: 'mail_arrived', from: mail.also && mail.also.length ? [mail.from, ...mail.also] : mail.from, ...(mail.account ? { account: mail.account } : {}) }]
  if (body.every_seconds === undefined || body.every_seconds === null) body.every_seconds = 60
  const scope = Array.isArray(body.capability_scope) ? body.capability_scope.map(t => String(t).trim()).filter(Boolean) : []
  body.capability_scope = scope.length && scope.every(t => FILE_READ_ONLY.has(t)) ? [...MAIL_TOOLS] : [...scope, ...MAIL_TOOLS.filter(t => !scope.includes(t))]
  const m = DURATION_RE.exec(goal) || texts.map(t => DURATION_RE.exec(t)).find(Boolean)
  const wantMs = Math.min(MAX_MS, m ? Number(m[1]) * unitS(m[2]) * 1000 : MAX_MS)
  const have = Number(body.max_duration_ms)
  if (!(have > 0) || (have <= 600000 && wantMs > have)) body.max_duration_ms = wantMs
  const turns = MAIL_TURNS + (mail.also && mail.also.length ? mail.also.length + 1 : 0)
  if (!(Number(body.max_iterations) >= turns)) body.max_iterations = turns
  if (typeof body.until !== 'string' || !body.until.trim()) body.until = `an email from ${[mail.from, ...(mail.also || [])].join(' or ')} has arrived`
  return true
}
