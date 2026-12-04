/**
 * How often this profile has run each slash command, so the palette can put the user's own most-used commands first
 * among the names that start with what they typed (owner 2026-11-11). Stored with the other TUI settings on the active
 * profile (api.saveSetting('slashUse', map)), never sent anywhere. Kept small: past USE_KEEP ids, the least used go.
 */
export const USE_KEEP = 60;
export const USE_SETTING = 'slashUse';

/** -> a new { id: count } with `id` counted once more. Junk values are treated as 0. */
export function bumpUse(map, id) {
  const src = map && typeof map === 'object' ? map : {};
  const out = {};
  for (const [k, v] of Object.entries(src)) if (Number.isInteger(v) && v > 0) out[k] = v;
  out[id] = (out[id] || 0) + 1;
  const keys = Object.keys(out);
  if (keys.length <= USE_KEEP) return out;
  const keep = keys.sort((a, b) => (a === id ? -1 : b === id ? 1 : out[b] - out[a])).slice(0, USE_KEEP);
  return Object.fromEntries(keep.map(k => [k, out[k]]));
}

/** The count for one id from a stored map (0 when absent or junk). */
export const useOf = (map, id) => { const v = map && typeof map === 'object' ? map[id] : 0; return Number.isInteger(v) && v > 0 ? v : 0; };
