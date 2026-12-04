/**
 * QINTEL (owner 2026-11-27, after /proposals in the TUI: "numbering.. actions.. sub commands"): the numbers of the
 * last `quox proposals list` a person was shown, so `quox proposals show 2` and `quox proposals decide 2 --approve`
 * mean the proposal they SAW as number 2, never row 2 of a fresh re-sort.
 *
 * A number is a separate pick from a handle. A handle is a unique id prefix and always works; a number only works
 * through this snapshot: fresh (LAST_LIST_MAX_AGE_MS), for the same org and the same profile, and decide stays bound
 * to the revision and round the list showed (a changed proposal refuses as stale, it never retargets).
 *
 * Kept per profile at ~/.config/quox/<profile>/proposals-last-list.json (0600): numbers, ids, revisions and rounds
 * only, never titles or bodies. Anything missing, old, unreadable, or from another org or profile is refused with
 * "list again" in plain words. Nothing is guessed.
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './config.js';

export const LAST_LIST_FILE = 'proposals-last-list.json';
export const LAST_LIST_MAX_AGE_MS = 15 * 60000;
/** A list number: 1 to 999. A handle needs 4 or more characters and starts with a letter, so the two never collide. */
export const NUMBER_RE = /^[1-9][0-9]{0,2}$/;
const SAFE_PROFILE = /^[A-Za-z0-9._-]{1,64}$/;

/** The snapshot file for one profile, or null when the profile name is not a plain name. */
export function lastListPath(profile, dir = getConfigDir()) {
  const p = String(profile || '');
  // VULCAN 2026-11-28: refuse '.', '..' and any leading dot, so a profile name can never climb out of or hide in the config dir.
  if (!SAFE_PROFILE.test(p) || p.startsWith('.')) return null;
  return path.join(dir, p, LAST_LIST_FILE);
}

/** A { profile, read, write } store backed by that file (best effort: a failed write means numbers refuse). */
export function fileLastList(profile, { fs = nodeFs, dir } = {}) {
  const file = lastListPath(profile, dir);
  if (!file) return null;
  return {
    profile: String(profile),
    file,
    read: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } },
    write: (v) => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(v), { mode: 0o600 });
        fs.chmodSync(file, 0o600);
        return true;
      } catch { return false; }
    },
  };
}

/** What a list writes: { created_at, at, org_id, profile, items: [{ n, id, rev, round }] }. */
export function buildLastList(items, { orgId, profile, now = Date.now() }) {
  return {
    created_at: new Date(now).toISOString(),
    at: now,
    org_id: orgId || null,
    profile: profile || null,
    items: items.map((it) => ({ n: it.n, id: it.id, rev: it.rev, round: it.round })),
  };
}

const AGAIN = 'List again: quox proposals list, then use a number from that list (or the handle it prints, which always works).';

/**
 * Number n of the kept list. -> { ok: true, item: { n, id, rev, round } } | { ok: false, reason, message }.
 * reason: none | stale | org | profile | missing.
 */
export function pickFromLastList(snap, n, { orgId, profile, now = Date.now() }) {
  const ok = snap && typeof snap === 'object' && Array.isArray(snap.items) && Number.isFinite(snap.at);
  if (!ok) return { ok: false, reason: 'none', message: `Number ${n} means number ${n} of the list you were last shown, and there is no recent list on this profile. ${AGAIN}` };
  const age = now - snap.at;
  if (age < 0 || age > LAST_LIST_MAX_AGE_MS) {
    const mins = Math.max(0, Math.round(age / 60000));
    return { ok: false, reason: 'stale', message: `The last list shown on this profile is ${age < 0 ? 'dated in the future' : `${mins} minutes old`}, so number ${n} may not be the proposal you saw (numbers last ${LAST_LIST_MAX_AGE_MS / 60000} minutes). Nothing was done. ${AGAIN}` };
  }
  if (!orgId || snap.org_id !== orgId) return { ok: false, reason: 'org', message: `The last list was read in another org, so number ${n} could name a proposal there. Nothing was done. ${AGAIN}` };
  if (profile && snap.profile && snap.profile !== profile) return { ok: false, reason: 'profile', message: `The last list was read on another profile (${snap.profile}). Nothing was done. ${AGAIN}` };
  const item = snap.items.find((it) => it && it.n === n && typeof it.id === 'string' && Number.isInteger(it.rev) && Number.isInteger(it.round));
  if (!item) return { ok: false, reason: 'missing', message: `There is no number ${n} in the last list (it had ${snap.items.length}). Nothing was done. ${AGAIN}` };
  return { ok: true, item: { n: item.n, id: item.id, rev: item.rev, round: item.round } };
}
