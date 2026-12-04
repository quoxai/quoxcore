/**
 * The assistant can hand the TUI a slash command for things only the terminal can do (attach a slot, join a room,
 * open a view). The TUI is the authority: only an active registry command, never a `!` shell, never the commands the
 * human must type (approvals, grants, session end, sign-in). The offer is "Run /slot hitl? y/N"; y runs it through the
 * normal command path so every existing guard applies. A read-only view may run without asking when the user's
 * ask was explicit.
 */
import { findCommandEntry } from './commands.js';

// Commands that need the human's own typing: never offered, never run from a model suggestion.
export const HUMAN_TYPED = new Set(['approve', 'yestoall', 'deny', 'authorise', 'authorize', 'authenticate', 'override', 'verify-email', 'restart', 'quit', 'exit', 'login']);
// Pure views, no effect: may run without asking when explicit, and only with no arguments.
export const READ_ONLY_VIEWS = new Set(['approvals', 'mind', 'which', 'context', 'rooms', 'active', 'slots']);

/** -> { ok: true, line, id, readOnly } | { ok: false, reason } */
export function vetSuggestion(raw) {
  const line = typeof raw === 'string' ? raw.trim() : '';
  if (!line) return { ok: false, reason: 'empty' };
  if (/[\r\n]/.test(line) || line.length > 120) return { ok: false, reason: 'not a single short line' };
  if (!line.startsWith('/') || line.startsWith('//')) return { ok: false, reason: 'only slash commands can be suggested' };
  const word = line.slice(1).split(/\s+/)[0];
  const entry = findCommandEntry(word);
  if (!entry || entry.kind !== 'command' || entry.status !== 'active') return { ok: false, reason: `/${word} is not a command here` };
  if (HUMAN_TYPED.has(entry.id) || HUMAN_TYPED.has(word.toLowerCase())) return { ok: false, reason: `/${word} must be typed by you` };
  const bare = line.slice(1 + word.length).trim() === '';
  return { ok: true, line, id: entry.id, readOnly: (READ_ONLY_VIEWS.has(entry.id) && bare) || readOnlyLine(entry.id, line) };
}

// QUOXIDENTITY AS-5: `/sessions peek <name>` only reads a screen (capture-pane): read-only with exactly one name.
// attach, connect, kill, stop, start and restart are never read-only and never offered from a mention (the person at this terminal always answers y/N; agent logins are refused).
const SESSION_ACTS = new Set(['attach', 'connect', 'kill', 'stop', 'start', 'restart', 'rally']); // AS-19: rally posts to every slot holder here
const sessionsWords = (line) => line.trim().split(/\s+/).slice(1);
function readOnlyLine(id, line) {
  if (id !== 'sessions') return false;
  const w = sessionsWords(line);
  return w.length === 2 && w[0].toLowerCase() === 'peek' && /^[A-Za-z0-9._-]{1,48}$/.test(w[1]);
}
const isSessionAct = (id, line) => id === 'sessions' && SESSION_ACTS.has(String(sessionsWords(line)[0] || '').toLowerCase());

/**
 * Safety net (owner 2026-10-15 "STOP TELLING ME TO RUN COMMANDS"): the answer text named a command instead of the
 * model calling terminal_suggest_command. Exactly ONE distinct slash command in backticks that passes vetSuggestion
 * -> that vetted suggestion; none, two or more distinct, or a human-typed one (/approve, /restart...) -> null.
 */
export function namedCommand(text) {
  const src = String(text || '');
  const closing = closingProposal(src);
  if (closing !== undefined) return closing; // the answer's own closing question names THE command: that one or nothing
  const seen = new Set();
  for (const m of src.matchAll(/`(\/[a-z][^`\n]{0,118})`/gi)) {
    if (mentionsAPath(src, m.index, m[0].length, m[1])) continue; // `/health` the endpoint is not /health the command
    seen.add(m[1].trim().replace(/\s+/g, ' '));
  }
  if (seen.size !== 1) return null;
  return offerable([...seen][0]);
}

// Commands that SEND or WRITE something: a mention is never an offer (the model must call terminal_suggest_command).
export const WRITE_COMMANDS = new Set(['broadcast', 'roar', 'say', 'page', 'ack', 'reply', 'r', 'ask', 'aside', 'afk', 'back', 'observe', 'awaken', 'poke', 'wake', 'nudge', 'ping', 'slap', 'feedback', 'gripe', 'gripe!', 'note', 'dragon', 'wish', 'challenge', 'huh', 'rally']);

// vetted AND safe to offer from a mention: not a write/send, and no required <arg> left unfilled.
function offerable(line) {
  const v = vetSuggestion(line);
  if (!v.ok) return null;
  if (WRITE_COMMANDS.has(v.id) || WRITE_COMMANDS.has(line.slice(1).split(/\s+/)[0].toLowerCase())) return null;
  if (isSessionAct(v.id, line)) return null; // AS-5: going into or stopping a session is offered only by the model's own call
  const entry = findCommandEntry(line.slice(1).split(/\s+/)[0]);
  const bare = line.trim().split(/\s+/).length === 1;
  if (bare && /</.test(String(entry?.usage || ''))) return null; // "/ack <broadcast id>" needs its argument
  return v;
}

// "Do you want me to run X?" / "Shall I run X?" -> undefined (no such question) | the offer for X | null.
// X as a slash command is offered when safe; X as a `quox <verb>` CLI line is offered only as the matching read-only slash view.
function closingProposal(src) {
  const m = /(?:do you want me to|want me to|would you like me to|shall i|should i|can i)\s+(?:run|try|use|show you)\s+`?([^?`\n]{1,120}?)`?\s*(?:and\b[^?\n]*)?\?\s*$/i.exec(src.trim());
  if (!m) return undefined;
  const x = m[1].trim();
  if (x.startsWith('/')) return offerable(x.replace(/\s+/g, ' '));
  const cli = /^!?quox\s+([a-z][\w-]*)\s*$/i.exec(x);
  if (cli) {
    const slash = '/' + cli[1].toLowerCase();
    const v = offerable(slash);
    return v && v.readOnly ? v : null;
  }
  return null;
}

// A URL path, not a command (owner live 05:26: "the `/health` endpoint is erroring" offered "Run /health?").
const PATHY = /\b(endpoints?|paths?|routes?|urls?|uris?|ports?|curl|wget|https?|localhost)\b|:\d{2,5}\b/i;
const VERBS = /\b(GET|POST|PUT|PATCH|DELETE|HEAD)\b/; // upper-case only: "to get a view" is not an HTTP verb
function mentionsAPath(src, at, len, inner) {
  const first = String(inner).trim().split(/\s+/)[0];
  if (/^\/[^/]*\//.test(first)) return true; // /api/x or /health/ready: a longer path
  const sentence = (from, dir) => { // the same sentence, up to 40 characters away
    const t = dir < 0 ? src.slice(Math.max(0, from - 40), from) : src.slice(from, from + 40);
    const parts = t.split(/[.!?\n]/);
    return dir < 0 ? parts[parts.length - 1] : parts[0];
  };
  const near = sentence(at, -1) + ' ' + sentence(at + len, 1);
  return PATHY.test(near) || VERBS.test(near);
}
