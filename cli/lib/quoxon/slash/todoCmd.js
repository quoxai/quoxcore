/**
 * /todo <text> adds an Action Tracker item; /todo alone and /todos list the board; /todo move do5 done moves one
 * (owner typed /todo, 2026-10-20). The writes and reads are core/actionItems.js, the same core as `quox actions`.
 * Items get per-listing short ids by column: td1.. (to do), do1.. (doing), dn1.. (done). They are positions in the
 * last list, mapped to real item ids; a move re-reads the board and says so when the list has changed.
 * Pure helpers here: parse, short ids, wording.
 */
export const DONE_SHOWN = 10;
const PREFIX = { backlog: 'td', doing: 'do', done: 'dn' };
const COLUMN_NAME = { backlog: 'To do', doing: 'Doing', done: 'Done' };
const REF = /^(td|do|dn)(\d+)$/i;
const STATUS_WORD = { todo: 'todo', 'to-do': 'todo', td: 'todo', doing: 'doing', do: 'doing', wip: 'doing', progress: 'doing', 'in-progress': 'doing', done: 'done', dn: 'done', complete: 'done', completed: 'done', finished: 'done' };
const USAGE = 'Usage: /todo <text> adds. /todos lists. /todo move do5 done (or /todo do5 done, /todo mark do2 done, /todo td3 doing) moves one.';

/** A column word -> 'todo' | 'doing' | 'done' | null. Accepts "to do" and "in progress" as two words. */
export function statusWord(words) {
  const w = (Array.isArray(words) ? words.join('-') : String(words || '')).trim().toLowerCase();
  return STATUS_WORD[w] || null;
}

/** Leading short ids from words, comma and/or space separated ("td1,td2", "td1 td2", "td1, td2") -> { refs, used } (used = words consumed). */
export function takeRefs(words) {
  const refs = [];
  let used = 0;
  for (const w of words) {
    const parts = String(w).split(',').filter(Boolean);
    if (!parts.length || !parts.every((p) => REF.test(p))) break;
    refs.push(...parts.map((p) => p.toLowerCase()));
    used += 1;
  }
  return { refs: [...new Set(refs)], used };
}

/** "/done td1,td2" argument -> { kind: 'done', refs } | { kind: 'usage', text }. Nothing but short ids is accepted. */
export function parseDone(arg) {
  const words = String(arg || '').trim().split(/\s+/).filter(Boolean);
  const { refs, used } = takeRefs(words);
  if (!refs.length || used !== words.length) return { kind: 'usage', text: 'Usage: /done td1,td2 (or /done td1 td2) marks those items done. /todos lists the ids.' };
  return { kind: 'done', refs };
}

export function todoDoneLine(title) {
  return `\u2714 Done: ${title}`;
}

/**
 * "/todo ..." or "/todos ..." + its argument ->
 *   { kind: 'list' } | { kind: 'add', text } | { kind: 'move', ref, to } | { kind: 'usage', text }.
 * Only /todo with free text adds. A short id plus a column word moves; an id with a bad column is a usage error, never an add.
 */
export function parseTodo(command, arg) {
  const text = String(arg || '').trim();
  if (String(command || '').toLowerCase() === '/todos' || !text) return { kind: 'list' };
  const words = text.split(/\s+/);
  const verb = /^(move|mv|mark|set)$/i.test(words[0]);
  const rest = verb ? words.slice(1) : words;
  const lead = takeRefs(rest);
  if (lead.refs.length) {
    const to = statusWord(rest.slice(lead.used));
    if (to) return lead.refs.length > 1 ? { kind: 'move', ref: lead.refs[0], refs: lead.refs, to } : { kind: 'move', ref: lead.refs[0], to };
    return { kind: 'usage', text: USAGE };
  }
  if (verb) return { kind: 'usage', text: USAGE };
  return { kind: 'add', text };
}

/** board {backlog,doing,done} (backlog = the to-do column) -> { map: { td1: id, ... }, shown: { todo, doing, done } } (done is capped at DONE_SHOWN). */
export function numberBoard(board, doneShown = DONE_SHOWN) {
  const shown = { backlog: board.backlog || [], doing: board.doing || [], done: (board.done || []).slice(0, doneShown) };
  const map = {};
  for (const col of Object.keys(PREFIX)) shown[col].forEach((it, n) => { map[`${PREFIX[col]}${n + 1}`] = it.id; });
  return { map, shown };
}

/** Confirmation after an add: the item id plus where to see the list. */
export function todoAddedLine(item) {
  return `Added to your Action Tracker: ${item.id}  ${item.title}. /todos lists them.`;
}

/** The board as short numbered lines, per column, with short ids. -> string. */
export function todoBoardText(board, numbered = numberBoard(board)) {
  const total = (board.backlog || []).length + (board.doing || []).length + (board.done || []).length;
  if (!total) return 'Nothing in your Action Tracker. /todo <text> adds an item.';
  const out = [`Your Action Tracker (${(board.backlog || []).length} to do, ${(board.doing || []).length} doing, ${(board.done || []).length} done). /todo <text> adds, /todo move do2 done moves:`];
  for (const col of ['backlog', 'doing', 'done']) {
    const items = numbered.shown[col];
    const all = (board[col] || []).length;
    if (!all) continue;
    out.push(`${COLUMN_NAME[col]}:`);
    items.forEach((i, n) => out.push(`  ${PREFIX[col]}${n + 1}  ${i.title}${i.due_date ? `  due ${String(i.due_date).slice(0, 10)}` : ''}`));
    if (all > items.length) out.push(`  ... and ${all - items.length} more ${col === 'done' ? 'done (quox actions list --status done)' : ''}`.trimEnd());
  }
  return out.join('\n');
}

/**
 * Resolve a short id for a move. oldMap is the map from the last /todos (or null if none yet); fresh is the board
 * read just now. The item is found by its REAL id from the old list, so a list that shifted still moves the item
 * you saw. -> { id, title, note? } | { error }.
 */
export function resolveRef(ref, oldMap, board) {
  const fresh = numberBoard(board, Infinity);
  const byId = {};
  for (const [short, id] of Object.entries(fresh.map)) byId[id] = short;
  const titleOf = (id) => [...(board.backlog || []), ...(board.doing || []), ...(board.done || [])].find((i) => i.id === id)?.title || '';
  if (!oldMap || !oldMap[ref]) {
    const id = fresh.map[ref];
    if (!id) return { error: `No ${ref} on your board. /todos lists the current ids.` };
    return { id, title: titleOf(id), note: oldMap ? undefined : `No list shown yet in this window, so ${ref} is read from the board as it is now.` };
  }
  const id = oldMap[ref];
  if (!byId[id]) return { error: `${ref} is gone from your board (done elsewhere or deleted). /todos lists the current ids.` };
  const nowRef = byId[id];
  const shownNow = numberBoard(board).map[nowRef] === id; // the id is one the user could see in a fresh listing
  return nowRef === ref
    ? { id, title: titleOf(id) }
    : { id, title: titleOf(id), note: `The list changed since /todos: "${titleOf(id)}" is ${nowRef} now${shownNow ? '' : ' (beyond the short list)'}. Moving that one.` };
}

export function todoMovedLine(item) {
  return `Moved ${item.title} to ${item.status}.`;
}
