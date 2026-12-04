'use strict';
/**
 * quox#1553: the identifiers a tool call acted on, for tool.started / tool.finished (`input_ids`).
 *
 * The proof engine needs to prove WHICH object a tool touched (e.g. that ward_verify verified THIS run's
 * envelope), but the turn stream must never echo free text, emails, hosts, IPs, tokens or file contents.
 * So this is an ALLOWLIST of value SHAPES, never "everything except": a value is kept only when the whole
 * string is an identifier this codebase mints (prefixed id, ULID, UUID). On top of that, any key whose name
 * reads like a credential is skipped with everything under it, so an id-shaped token is still never echoed.
 */

const ID_SHAPES = [
  /^(?:ENV|FND|ENG|TGT|QXC|QXN|ct|tp|wf|inbacc|ev)_[A-Za-z0-9_-]+$/, // prefixed ids
  /^[0-9A-HJKMNP-TV-Z]{26}$/, // ULID (Crockford base32, upper case)
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
];
const SECRET_KEY = /secret|token|passw|pwd|key|auth|cookie|credential|session|bearer|private|signature/i;
const KEY_SHAPE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_PAIRS = 10;
const MAX_VALUE = 80;
const MAX_DEPTH = 3;

const isIdShaped = (v) => typeof v === 'string' && v.length <= MAX_VALUE && ID_SHAPES.some((re) => re.test(v));

/**
 * @param {unknown} input the tool call's input object
 * @returns {Record<string,string>|null} up to 10 { key: id } pairs (nested keys dotted), or null when none
 */
function toolInputIds(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  let n = 0;
  const walk = (obj, prefix, depth) => {
    if (n >= MAX_PAIRS || depth > MAX_DEPTH) return;
    const entries = Array.isArray(obj) ? obj.map((v, i) => [String(i), v]) : Object.entries(obj);
    for (const [k, v] of entries) {
      if (n >= MAX_PAIRS) return;
      if (!KEY_SHAPE.test(k) || SECRET_KEY.test(k)) continue;
      const path = prefix ? `${prefix}.${k}` : k;
      if (isIdShaped(v)) { out[path] = v; n += 1; } else if (v && typeof v === 'object') walk(v, path, depth + 1);
    }
  };
  try { walk(input, '', 1); } catch { return null; }
  return n ? out : null;
}

/** Spread helper: `{ input_ids }` when the input carries ids, `{}` otherwise (the field is omitted, never empty). */
function inputIdsField(input) {
  const ids = toolInputIds(input);
  return ids ? { input_ids: ids } : {};
}

module.exports = { toolInputIds, inputIdsField, ID_SHAPES };
