/**
 * UNSENT-SEND (2026-11-13): a message the window was still sending when it restarted is kept on disk and put back in the
 * composer of the restarted window, never dropped silently. Local only (~/.quox/unsent-message.json, mode 0600): it is
 * the user's own unsent draft, not server data. One entry per profile + conversation; an entry older than a day is ignored.
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const UNSENT_TTL_MS = 24 * 60 * 60 * 1000;
export const UNSENT_RESTORED_LINE = 'Your last message was not sent (the window restarted). Press Enter to send it.';
export const defaultUnsentPath = (home = homedir()) => join(home, '.quox', 'unsent-message.json');

const keyOf = (profile, conversationId) => `${profile || 'default'}|${conversationId || ''}`;
const read = (path) => { try { const d = JSON.parse(readFileSync(path, 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; } };
const write = (path, d) => {
  try {
    if (!Object.keys(d).length) { try { unlinkSync(path); } catch { /* already gone */ } return true; }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
    renameSync(tmp, path);
    return true;
  } catch { return false; }
};

/** Keep `text` for the next window of this profile + conversation. Returns false when it could not be written. */
export function saveUnsent(path, { profile, conversationId = null, text, now = Date.now() }) {
  if (!path || typeof text !== 'string' || !text.trim()) return false;
  const d = read(path);
  d[keyOf(profile, conversationId)] = { text, at: now };
  return write(path, d);
}

/** Take (read and remove) the kept text for this profile + conversation; null when there is none or it is stale. */
export function takeUnsent(path, { profile, conversationId = null, now = Date.now() }) {
  if (!path) return null;
  const d = read(path);
  const k = keyOf(profile, conversationId);
  const e = d[k];
  if (!e) return null;
  delete d[k];
  write(path, d);
  return typeof e.text === 'string' && e.text.trim() && now - Number(e.at || 0) < UNSENT_TTL_MS ? e.text : null;
}
