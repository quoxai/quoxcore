'use strict';
/**
 * Per-conversation memory of tool results, so the grounding contract can treat a figure fetched
 * a turn or two ago as recalled rather than unverified. In-memory, bounded, process-local:
 * after a collector restart the first answer in an old conversation is checked as before.
 */
const MAX_CONVOS = 500;
const MAX_ITEMS = 40;
const MAX_AGE_MS = 6 * 3600 * 1000;
const store = new Map(); // conversationId -> [{ tool, text, at }]

function record(conversationId, items, at = Date.now()) {
  if (!conversationId || !Array.isArray(items) || !items.length) return;
  const key = String(conversationId);
  const list = store.get(key) || [];
  for (const i of items) if (i && typeof i.text === 'string' && i.text) list.push({ tool: i.tool || 'tool', text: i.text.slice(0, 20000), at });
  store.delete(key); // refresh insertion order
  store.set(key, list.slice(-MAX_ITEMS));
  while (store.size > MAX_CONVOS) store.delete(store.keys().next().value);
}

function recall(conversationId, now = Date.now()) {
  const list = store.get(String(conversationId || '')) || [];
  return list.filter((i) => now - i.at <= MAX_AGE_MS);
}

function _reset() { store.clear(); }

module.exports = { record, recall, _reset };
