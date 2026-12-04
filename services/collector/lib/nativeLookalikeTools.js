'use strict';
/**
 * CLI-tools path: some Quox tool names are the exact names of well-known native or MCP tools the model
 * has met elsewhere (Playwright MCP's browser_navigate, GitHub's create-issue tool, Claude Code's own
 * Read). On the dev collector, 2026-10-14..17, those are the names the model called natively, which the
 * claude CLI refuses before the model retries via `quox tool exec`: browser-q 88 of 230 sessions (38%),
 * github_create_issue 22, Read 7; agents whose tool names are Quox-only (metrics, atlas,
 * sentinel, contactsq ...) 0%. No prompt text invites it (the names are absent from the user message in
 * 81 of 88 browser-q cases), so the remedy names exactly these tools, once, beside the catalogue.
 */
const LOOKALIKE = [
  /^browser_(?:navigate|click|type|close|screenshot|snapshot|wait|scroll|extract|pdf|list_tabs|select|hover|press_key|evaluate)\b/,
  /^github_/,
  /^(?:Read|Write|Edit|Glob|Grep|WebFetch|WebSearch)$/,
];

function isNativeLookalike(name) {
  return LOOKALIKE.some((re) => re.test(String(name || '')));
}

// Observed, not famous: after the note and the reminder deployed (2026-10-17 06:40Z), every refused native
// call on dev was quox_cli (6 in 109 tool sessions). Named in the note whenever it is offered.
// 2026-10-29: quox_command_lookup was called natively first in proof-engine cli-tools turns (credential-handoff cases).
// #1299: by 2026-10-19 delegate_to_agent was the most refused native name (~8 of 290 delegating sessions).
const OBSERVED_NATIVE_CALLS = new Set(['delegate_to_agent', 'quox_cli']);
// Quox-named tools also seen called natively (2026-10-29: quox_command_lookup on credential asks). Named in their own
// sentence so the lookalike list above keeps its meaning (names that look native) and its existing wording.
const OBSERVED_BARE_CALLS = new Set(['quox_command_lookup']);

/** One line for the offered/indexed tools whose names look native (or are observed called natively), or ''. */
function lookalikeNote(tools) {
  const names = [...new Set((Array.isArray(tools) ? tools : []).map((t) => t && t.name).filter((n) => isNativeLookalike(n) || OBSERVED_NATIVE_CALLS.has(n)))];
  const bare = [...new Set((Array.isArray(tools) ? tools : []).map((t) => t && t.name).filter((n) => OBSERVED_BARE_CALLS.has(n) && !names.includes(n)))];
  if (!names.length && !bare.length) return '';
  const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? ', ...' : '');
  const lookalike = names.length ? `\n\nNames you may know from elsewhere (${shown}): here they are Quox tools, not native ones. Run each only as quox tool exec <name> --args '<json>'.` : '';
  const bareLine = bare.length ? `\n\n${bare.join(', ')} ${bare.length > 1 ? 'are Quox tools' : 'is a Quox tool'} too: never call ${bare.length > 1 ? 'them' : 'it'} as a native tool; run ${bare.length > 1 ? 'each' : 'it'} only as quox tool exec <name> --args '<json>'.` : '';
  return lookalike + bareLine;
}

const SHIM_PREFIX = 'mcp__quox-shim__';

/**
 * QUOXON 2026-11-12 (ev_mwd4zafs_f60f1e, receipts/chatgen6-governance-cert-get): told that the native spelling of quox_cli
 * is mcp__quox-shim__quox_cli, the model put the same prefix on another Quox tool it had only been given by its bare
 * name and called mcp__quox-shim__quox_command_lookup natively (refused: "No such tool available"), then retried via
 * quox tool exec. The prefix is a closed set, not a namespace for Quox tools: say so, without ever writing a prefixed
 * name that does not exist.
 */
function shimClosedSetLine(names) {
  const n = names.length;
  return ` The ${SHIM_PREFIX} prefix holds only ${n === 1 ? 'that one tool' : `those ${n} tools`}: never put it in front of any other tool name, because no other Quox tool has a native name, with that prefix or any other, and every other Quox tool runs only as quox tool exec <name> --args '<json>'.`;
}

/**
 * QUOXON 2026-11-07 (ev_mw5x5k70_547f43): the #1380 shim is the only native form of quox_cli / delegate_to_agent, and
 * the CLI names it mcp__quox-shim__<name>. The prompt only ever named the bare spelling, and the model called the bare
 * name natively (refused: "No such tool available: delegate_to_agent"). Name the exact native spelling the argv allows.
 */
function shimSpellingNote(shimNames) {
  const names = [...new Set((Array.isArray(shimNames) ? shimNames : []).filter((n) => typeof n === 'string' && n))];
  if (!names.length) return '';
  const exact = names.map((n) => `${SHIM_PREFIX}${n}`).join(', ');
  return `\n\nThe bare name${names.length > 1 ? 's' : ''} (${names.join(', ')}) ${names.length > 1 ? 'are' : 'is'} not a native tool and a native call to ${names.length > 1 ? 'them' : 'it'} is refused. Run ${names.length > 1 ? 'each' : 'it'} as quox tool exec <name> --args '<json>'; the only native spelling that exists is ${exact}.`
    + `${shimClosedSetLine(names)}`;
}

module.exports = { isNativeLookalike, lookalikeNote, shimSpellingNote, SHIM_PREFIX };
