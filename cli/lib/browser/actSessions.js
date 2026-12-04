/**
 * BROWSERQ P1 S3: local bookkeeping of the Act sessions THIS CLI opened (`~/.local/share/quox/browser-sessions.json`),
 * mirroring `qlarity-sessions.json` (lib/commands/qlarity.js). It is a client-side hint, never authority: the
 * collector namespaces every session id to `org:<org>:<id>` (screencapExecute.js orgSessionId), so a recorded id can
 * only ever name this org's session, and a record is reused only while the server's own `browser_session_list` still
 * lists it (same rule as findReusableSessionId). A record the server no longer lists is dropped, never reused.
 *
 * Shape: { "<sessionId>": { sessionId, origin, url, opened_at } }. `quox browser doctor` (S1) reads the same file
 * keyed by session id and judges staleness the same way.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function browserSessionsFile(homeDir = os.homedir()) {
  return path.join(homeDir, '.local', 'share', 'quox', 'browser-sessions.json');
}

export function readActSessions(homeDir = os.homedir()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(browserSessionsFile(homeDir), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeActSessions(map, homeDir = os.homedir()) {
  const file = browserSessionsFile(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(map, null, 2));
}

/** A CLI-chosen Act session id: `cli-<8 hex>`. */
export function newActSessionId(randomBytes = crypto.randomBytes) {
  return `cli-${randomBytes(4).toString('hex')}`;
}

/** Session names the CLI accepts for --name: short, no separators the collector's namespace uses. */
export function isValidSessionName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(name);
}

function idOf(key, v) {
  if (v && typeof v === 'object') return v.sessionId || v.session_id || v.id || key;
  return typeof v === 'string' ? v : key;
}

/**
 * The id a caller passes back for one listed session. The S5 collector tool namespaces `session_id` to the org
 * (`org:<org>:<name>`) and carries the caller's own id as `name`; an older list has only `session_id`.
 */
export function listedSessionId(s) {
  if (typeof s === 'string') return s;
  return (s && (s.name || s.session_id || s.sessionId || s.id)) || null;
}

/**
 * Live session ids out of a `browser_session_list` result (`{sessions:[{session_id, name}]}` from the collector, or an
 * array), or null when the shape is not a list (so the caller cannot judge staleness).
 */
export function liveActSessionIds(data) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.sessions) ? data.sessions : null);
  if (!list) return null;
  return new Set(list.map(listedSessionId).filter(Boolean));
}

/** Recorded session ids for an origin, most recently opened first. */
export function recordedForOrigin(map, origin) {
  return Object.entries(map || {})
    .filter(([, v]) => v && typeof v === 'object' && v.origin === origin)
    .sort(([, a], [, b]) => String(b.opened_at || '').localeCompare(String(a.opened_at || '')))
    .map(([k, v]) => idOf(k, v));
}

/**
 * Pure matcher: the recorded session id for `origin` that the server still lists, or null. A record the server no
 * longer lists (reaped, closed) is never reused.
 */
export function findReusableActSessionId(map, liveIds, origin) {
  if (!(liveIds instanceof Set)) return null;
  return recordedForOrigin(map, origin).find((id) => liveIds.has(id)) || null;
}

/** Drop the records for `origin` the server no longer lists. Returns the dropped ids; mutates `map`. */
export function dropStaleForOrigin(map, liveIds, origin) {
  if (!(liveIds instanceof Set)) return [];
  const dropped = [];
  for (const [k, v] of Object.entries(map || {})) {
    if (v && typeof v === 'object' && v.origin === origin && !liveIds.has(idOf(k, v))) {
      delete map[k];
      dropped.push(idOf(k, v));
    }
  }
  return dropped;
}

export function recordActSession(map, { sessionId, origin, url, now = new Date() }) {
  map[sessionId] = { sessionId, origin: origin ?? null, url: url ?? null, opened_at: now.toISOString() };
  return map;
}

export function forgetActSession(map, sessionId) {
  let removed = false;
  for (const [k, v] of Object.entries(map || {})) {
    if (idOf(k, v) === sessionId) { delete map[k]; removed = true; }
  }
  return removed;
}
