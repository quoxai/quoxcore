/**
 * The one table of slash subcommands (owner 2026-11-11: "/inbox list << not in the list of commands"). Each row is a
 * word the command's dispatcher acts on: `value` is the canonical word the menu shows, `desc` its one line, `also` the
 * other words that do the same thing (named in the menu line so typing them still finds the row), and `hidden` the
 * reason a working word stays out of the menu (an internal confirm step, a planned option).
 *
 * The menus after `/command ` (commands.js ARGS) are built from this table, and the dispatchers that live in app.js
 * read their words from it through subOf(), so a menu cannot list a word the command ignores or miss one it runs.
 * Commands whose parser lives in its own module (parseInbox, parseRowCmd, parseModelSub, ...) are held to the same
 * table by test/quoxon/subcommandDrift.test.js, which probes each parser with every word in both directions.
 */
export const SUBCOMMANDS = {
  incident: [
    { value: 'list', desc: 'the open incidents, numbered, each with its next step (same as /incidents)' },
    { value: 'show', desc: 'N (or show N): one incident in full with what to do next' },
    { value: 'claim', desc: 'N claim: take it on yourself; it becomes yours and moves to investigating' },
    { value: 'assign', desc: 'N assign <slot|agent>: hand it on; a slot is told in its slot' },
    { value: 'resolve', desc: 'N resolve "<what you did>": close it as fixed' },
    { value: 'false-positive', desc: 'N false-positive "<why>": close it as not real', also: ['fp'] }
  ],
  inbox: [
    { value: 'list', desc: 'the latest 10 as a table, same as /inbox', also: ['latest'] },
    { value: 'show', desc: 'show N: the whole item, same as /inbox N', also: ['view'] },
    { value: 'read', desc: 'read N|N-M|all: mark items read (does not show them)' },
    { value: 'more', desc: 'the next 10 after the last page shown (11-20 after /inbox)', also: ['next'] },
    { value: 'page', desc: 'page N: items 10N-9 to 10N, numbered as in the whole inbox' },
    { value: 'unread', desc: 'all unread, 10 at a time (unread page N); unread N|N-M|all: undo a read' },
    { value: 'open', desc: 'open N: an approval goes to /approvals, any other item is shown' },
    { value: 'mute', desc: 'mute <from> [1h|8h|1d]: no arrival lines from that source (approvals never muted)' },
    { value: 'unmute', desc: 'unmute <from>' },
    { value: 'mutes', desc: 'muted sources and when they expire' }
  ],
  org: [
    { value: 'switch', desc: 'move this session to another org' },
    { value: 'back', desc: 'return to the org you were in before', also: ['-'] },
    { value: 'list', desc: 'your orgs' },
    { value: 'yes', hidden: 'the confirm step a switch card sends; typing it alone only confirms a pending switch' }
  ],
  hat: [
    { value: 'new', desc: 'make a hat of your own' },
    { value: 'edit', desc: 'change one of your hats' },
    { value: 'delete', desc: 'remove one of your hats' },
    { value: 'list', desc: 'pick from the hats (same as /hat)' },
    { value: 'switch', desc: 'switch <name>: put a hat on (same as /hat <name>)' },
    { value: 'yes', hidden: 'the confirm step a privileged hat card sends; alone it only confirms a pending switch' }
  ],
  ext: [
    { value: 'list', desc: 'each listed extension and where it was found' },
    { value: 'on', desc: 'load one now and at every start' },
    { value: 'off', desc: 'unload one' },
    { value: 'tab', desc: 'focus an extension panel (off collapses)' },
    { value: 'set', desc: 'change one of its settings' },
    { value: 'settings', desc: 'show its settings' }
  ],
  slot: [
    { value: 'log', desc: 'recent messages in the held slot' },
    { value: 'list', desc: 'the slots and who holds them', also: ['ls', 'help'] },
    { value: 'all', desc: 'every slot, with the full detail' },
    { value: 'say', desc: 'say <slot> --at <time> <text>: file a message to send later (to send now, use /say)' },
    { value: 'compact', desc: 'compact <slot>: compact the session holding that slot (owner or admin)' }
  ],
  hosts: [{ value: 'add', desc: 'print the one install command' }],
  whatsnew: [
    { value: 'all', desc: 'every command and entry, regardless of seen' },
    { value: 'on', desc: 'show the card at startup when something is new' },
    { value: 'off', desc: 'stop the startup card' }
  ],
  mode: [
    { value: 'ask', desc: 'ask first (the default)' },
    { value: 'plan', desc: 'plan only: investigates and proposes, changes nothing' },
    { value: 'auto', hidden: 'planned, not built yet: /mode auto says so' }
  ],
  callmeforapprovals: [
    { value: 'status', desc: 'is it on, the wait, quiet hours, and is the watcher alive' },
    { value: 'on', desc: 'phone me about unanswered high-risk approvals' },
    { value: 'off', desc: 'stop the calls' },
    { value: 'set', desc: 'change the wait or quiet hours, keep on or off' },
    { value: '--now', desc: 'ring on the next watcher pass, not after the wait' },
    { value: '--after', desc: '<minutes> an approval waits before the call' },
    { value: '--quiet', desc: 'HH:MM-HH:MM no calls in these hours' },
    { value: '--no-now', desc: 'wait the usual time again' },
    { value: '--questions', desc: 'also ring for question cards' },
    { value: '--no-questions', desc: 'approvals only' }
  ],
  'tip-settings': [
    { value: 'off', desc: 'no tips' },
    { value: 'core', desc: 'free features only' },
    { value: 'all', desc: 'everything shipped' }
  ],
  dragon: [
    { value: 'explain', desc: 'what the dragon is; explain <thing> asks about it' },
    { value: 'ask', desc: 'ask <question>: the dragon answers' },
    { value: 'sleep', desc: 'the dragon goes to sleep' },
    { value: 'fly', desc: 'the dragon flies across' },
    { value: 'hero', desc: 'the hero dragon' },
    { value: 'fire', desc: 'the fire breath' },
    { value: 'classic', desc: 'the classic Quox dragon' },
    { value: 'companion', desc: 'the dragon beside an attached Lucid, Hyperion, Seer, Sentinel, Drago, Cipher, Vulcan, Quoxperticus, Janus, Archivist, Architect, Roady or Weaver' }
  ],
  model: [
    { value: 'fav', desc: 'favourites: add, rm, or a number', also: ['favs', 'favourite', 'favourites', 'favorite', 'favorites'] },
    { value: 'default', desc: 'the model new sessions start on' },
    { value: 'auto', desc: 'server policy picks', also: ['policy'] },
    { value: 'list', desc: 'what is connected', also: ['status'] }
  ],
  agents: [
    { value: 'list', desc: 'pick from all agents (list sec narrows it)' },
    { value: 'show', desc: 'show <name>: that agent\'s card (same as /agents <name>)' },
    { value: 'tools', desc: 'tools <name>: the tools that agent may use' }
  ],
  which: [
    { value: 'profile', desc: 'login name, human or agent', also: ['login', 'user'] },
    { value: 'org', desc: 'the org this window is in' },
    { value: 'agent', desc: 'who your turns go to' },
    { value: 'hat', desc: 'the hat on your last turn' },
    { value: 'model', desc: 'provider and model', also: ['provider'] },
    { value: 'slot', desc: 'slot and its live stream' },
    { value: 'conversation', desc: 'conversation id and name', also: ['session', 'chat'] }
  ],
  verbose: [
    { value: 'off', desc: 'hide protocol lines (the default)' },
    { value: 'on', desc: 'compact AEE, VOLT and WARD lines' },
    { value: 'full', desc: 'on, plus thinking' }
  ],
  mouse: [
    { value: 'on', desc: 'clicks reply, answer cards and select in your draft' },
    { value: 'off', desc: 'your terminal selects, copies and scrolls as usual' }
  ],
  context: [
    { value: 'off', desc: 'stop sending what this screen shows with each message' },
    { value: 'on', desc: 'send what this screen shows (2 KB max, secrets masked)' }
  ],
  signal: [ // SIGNAL /signal: read only, the same reads as quox signal
    { value: 'items', desc: 'the newest 10 items, numbered (items <stage> filters); /signal N opens one' },
    { value: 'ideas', desc: 'the pending ideas drawn from items' }
  ],
  compact: [{ value: 'show', desc: 'the last compaction summary, without running a new one' }],
  roster: [{ value: 'all', desc: 'include background work (again to hide it)' }],
  slots: [{ value: 'all', desc: 'list the free slots too' }],
  mirror: [{ value: 'agents', desc: 'the agents view of the Mirror', also: ['agent'] }],
  loop: [
    { value: 'list', desc: 'the loops the roster knows' },
    { value: 'watch', desc: 'watch <id>: follow one live in a card' },
    { value: 'peek', desc: 'peek <id>: its latest events once' },
    { value: 'focus', desc: 'keys on the loop card on screen' }
  ],
  outbox: [
    { value: 'send', desc: 'retry the saved messages now' },
    { value: 'drop', desc: 'drop N: remove one (N as /outbox shows)' }
  ],
  active: [
    { value: 'sessions', desc: 'only sessions' },
    { value: 'slots', desc: 'only slots' },
    { value: 'agents', desc: 'only agents' },
    { value: 'all', desc: 'every kind (the default)' }
  ],
  orchestrator: [ // quoxai/quox#1819 slice 2
    { value: 'on', desc: 'on [names...] [--nudge]: alert hitl once when a session here stalls; --nudge pages idle ones' },
    { value: 'off', desc: 'stop watching from this window' },
    { value: 'status', desc: 'what it watches and the last check (the same as /orchestrator alone)' }
  ],
  sessions: [
    { value: 'all', desc: 'every chat, not only the live ones' },
    { value: 'refs', desc: 'add the ids', also: ['ids'] },
    { value: 'detailed', desc: 'the wide rows: agent, slot, up, and the Off group (plain /sessions is number, status, name, last active)', also: ['--detailed'] },
    // QUOXIDENTITY AS-22: only these session types (words can be combined: /sessions streams crew)
    { value: 'streams', desc: 'only dev stream sessions', also: ['stream'] },
    { value: 'crew', desc: 'only the crew (QUOXON, VULCAN, SEER ...)', also: ['crews'] },
    { value: 'agents', desc: 'only sessions run by an agent, a loop or a supervisor', also: ['agent'] },
    { value: 'adhoc', desc: 'only the rest (ad hoc terminals and chats)', also: ['ad-hoc'] },
    { value: 'stalls', desc: 'which sessions here need you: usage limit, a permission question, unsent words; all lists idle and quiet too (read only)' },
    { value: 'peek', desc: 'peek <name>: its last 40 lines, read only, never types' },
    { value: 'connect', desc: 'connect <name>: go into it (asks first; Ctrl-b d comes back); wazuh finds WAZUH-AUDIT' },
    { value: 'attach', desc: 'attach <name>: the old word for connect' },
    { value: 'kill', desc: 'kill <name>: stop it; conversation and address kept (also stop)', also: ['stop'] },
    { value: 'start', desc: 'start <NAME> [--as <agent>] [--slot <slot>]: start it in the background, attached and holding its slot (asks first)' },
    { value: 'restart', desc: 'restart <NAME>: stop it and resume the same conversation, same agent and slot (asks first)' }
  ],
  restart: [{ value: 'auto', desc: 'auto [on|off]: restart by itself into a newer quox when idle' }],
  row: [
    { value: 'new', desc: 'make a row, step by step, one card at a time' },
    { value: 'add', desc: 'a live line above the status bar' },
    { value: 'edit', desc: 'change a row, step by step' },
    { value: 'reload', desc: 'pick up rows changed by quox rows' },
    { value: 'list', desc: 'your rows and what they show now', also: ['ls'] },
    { value: 'rm', desc: 'remove a row', also: ['remove', 'del', 'delete'] },
    { value: 'test', desc: 'show a row\'s raw value' },
    { value: 'on', desc: 'show rows' },
    { value: 'off', desc: 'hide and pause all rows' }
  ],
  // QUOXON terminal login: the server's own Claude sign-in (quoxon/claudeLogin.js parseClaudeArg reads these words).
  claude: [
    { value: 'login', desc: 'sign this server in to Claude: a link, then paste the code', also: ['signin'] },
    { value: 'status', desc: 'signed in? which account, limited until when' },
    { value: 'logout', desc: 'sign this server out of Claude (asks first)', also: ['signout'] },
    { value: 'cancel', desc: 'stop a sign-in that is waiting for its code' }
  ]
};

/** Owner tooling in lib/vendor (absent from the npm package) adds its own commands' rows here when it loads. */
export function registerSubcommands(id, rows) { SUBCOMMANDS[id] = rows; }

/** The canonical subcommand a typed word means for this command, or null (a name, a number, free text). */
export function subOf(id, word) {
  const w = String(word ?? '').trim().toLowerCase();
  if (!w) return null;
  for (const r of SUBCOMMANDS[id] || []) if (r.value === w || (r.also || []).includes(w)) return r.value;
  return null;
}

/** Every word the command acts on (canonical and also), lower case. */
export const subWords = (id) => (SUBCOMMANDS[id] || []).flatMap(r => [r.value, ...(r.also || [])]);

/** The menu rows after `/id `: the shown subcommands, each naming its other spellings. */
export function subChoices(id) {
  return (SUBCOMMANDS[id] || []).filter(r => !r.hidden).map(r => ({ value: r.value, desc: r.also?.length ? `${r.desc} (also ${r.also.join(', ')})` : r.desc }));
}
