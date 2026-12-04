'use strict';
/**
 * SDK-TEAM 2026-11-14: a count as words ready to quote ("0 rows", "3 servers"), returned next to a list result so
 * the answer states the figure (asked "how many rows", chat said "You have no rows" for {rows: [], max: 3}).
 * Tool-side by design: the model's prose is never rewritten. Only an unambiguous count gets a phrase:
 * a numeric total/count, the one array in an object, or a top-level array. Anything else is null, never a guess.
 */
const VERBS = new Set(['list', 'ls', 'show', 'get', 'view', 'all']);

function plural(noun, n) {
  const w = String(noun || '').replace(/[-_]+/g, ' ').trim();
  if (!w) return null;
  const one = w.endsWith('ies') ? `${w.slice(0, -3)}y` : (w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
  if (n === 1) return one;
  if (one.endsWith('y') && !/[aeiou]y$/.test(one)) return `${one.slice(0, -1)}ies`;
  return one.endsWith('s') ? `${one}es` : `${one}s`;
}

/** The noun a command path counts: the last word that is not a list verb ("config profile list" -> profile). */
function nounOf(pathKey) {
  const words = String(pathKey || '').split(' ').filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) if (!VERBS.has(words[i])) return words[i];
  return null;
}

function countPhraseFor(pathKey, output) {
  let d;
  try { d = typeof output === 'string' ? JSON.parse(output) : output; } catch { return null; }
  if (Array.isArray(d)) { const noun = nounOf(pathKey); return noun ? `${d.length} ${plural(noun, d.length)}` : null; }
  if (!d || typeof d !== 'object') return null;
  const arrays = Object.entries(d).filter(([, v]) => Array.isArray(v));
  const total = Number.isInteger(d.total) && d.total >= 0 ? d.total : (Number.isInteger(d.count) && d.count >= 0 ? d.count : null);
  if (total !== null) {
    const noun = arrays.length === 1 ? arrays[0][0] : nounOf(pathKey);
    return noun ? `${total} ${plural(noun, total)}` : null;
  }
  if (arrays.length !== 1) return null;
  const [key, list] = arrays[0];
  return `${list.length} ${plural(key, list.length)}`;
}

module.exports = { countPhraseFor };
