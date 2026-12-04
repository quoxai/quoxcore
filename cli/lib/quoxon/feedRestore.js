/**
 * QUOXON 2026-11-13 (owner: "restart kills my chat feed.... changing orgs and back again did the same? What if i
 * haven't responded or read something yet"). The slot feed is server truth (slot read); this module only keeps the
 * READ CURSOR per profile, org and slot, so a restarted or returning window can tell earlier messages from unread ones.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { slotCursorOf, isAfterSlotCursor } from './slotChat.js';

/** How many recent slot messages a restored window shows. */
export const FEED_REPLAY_N = 10;
export const feedCursorFile = () => join(homedir(), '.config', 'quox', 'quoxon-feed-cursors.json');

const keyOf = ({ profile, orgId, slot }) => `${profile || 'default'}|${orgId || ''}|${slot}`;
const readAll = (path) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) || {} : {}; } catch { return {}; } };

/** The last slot message this profile's window saw in `slot` (a slot cursor), or null. */
export function loadFeedCursor({ profile, orgId, slot, path = feedCursorFile() }) {
  const v = readAll(path)[keyOf({ profile, orgId, slot })];
  return typeof v === 'string' && v ? v : null;
}

/** Remember the newest seen message (never moves backwards). Best effort: a failed write never breaks the feed. */
export function saveFeedCursor({ profile, orgId, slot, cursor, path = feedCursorFile() }) {
  if (!slot || !cursor) return;
  try {
    const all = readAll(path); const k = keyOf({ profile, orgId, slot });
    const prev = all[k];
    if (prev && !isAfterSlotCursor(cursorMsg(cursor), prev)) return;
    all[k] = cursor;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(all, null, 2)); renameSync(tmp, path);
  } catch { /* best effort */ }
}

/** A cursor string back into the { created_at, seq } shape isAfterSlotCursor compares. */
function cursorMsg(c) {
  const x = /^(.*)\|(\d+)$/.exec(String(c));
  return x ? { created_at: x[1], seq: Number(x[2]) } : { created_at: String(c), seq: null };
}

/**
 * rows (oldest first) -> { earlier, unread, newest }. Up to the cursor is earlier; after it is unread, except your own
 * messages. No cursor yet means nothing can honestly be called unread. `newest` = the cursor to resume the stream from.
 */
export function splitFeed(rows, cursor, { mine = () => false } = {}) {
  const earlier = [], unread = [];
  let newest = cursor || null;
  for (const m of rows || []) {
    if (!m) continue;
    if (cursor && m.created_at && isAfterSlotCursor(m, cursor) && !mine(m)) unread.push(m); else earlier.push(m);
    if (m.created_at && isAfterSlotCursor(m, newest)) newest = slotCursorOf(m);
  }
  return { earlier, unread, newest };
}
