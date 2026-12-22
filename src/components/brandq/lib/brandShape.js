/**
 * Pure readers over the brand route shapes (CO P8). No I/O.
 *
 * Facet values come in two shapes (services/auth/lib/brandCanon/discovery/coverage.js):
 *   - a plain non-empty value (P0 style)              -> confirmed
 *   - an entry { value, source, confirmed? }          -> confirmed only when confirmed === true, else guessed
 * Empty values (absent, null, '', [], {}) are neither.
 */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEntry = (v) => isObj(v) && 'value' in v && 'source' in v;

function isEmpty(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (isObj(v)) return Object.keys(v).length === 0;
  return false;
}

/** 'confirmed' | 'guessed' | 'empty' for one facet value. */
export function classifyFacetValue(raw) {
  if (isEntry(raw)) {
    if (isEmpty(raw.value)) return 'empty';
    return raw.confirmed === true ? 'confirmed' : 'guessed';
  }
  return isEmpty(raw) ? 'empty' : 'confirmed';
}

/** [{ facet, confirmed, guessed, keys: [{ key, status, value, source }] }] for every facet with any key. */
export function facetSummary(definition) {
  const facets = isObj(definition?.facets) ? definition.facets : {};
  return Object.entries(facets)
    .filter(([, values]) => isObj(values))
    .map(([facet, values]) => {
      const keys = Object.entries(values).map(([key, raw]) => {
        const status = classifyFacetValue(raw);
        return {
          key,
          status,
          value: isEntry(raw) ? raw.value : raw,
          source: isEntry(raw) && isObj(raw.source) ? raw.source : null,
        };
      });
      return {
        facet,
        confirmed: keys.filter((k) => k.status === 'confirmed').length,
        guessed: keys.filter((k) => k.status === 'guessed').length,
        keys,
      };
    });
}

/** Short display string for any facet value. */
export function displayValue(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(displayValue).filter(Boolean).join(', ');
  if (isObj(v)) return Object.entries(v).map(([k, x]) => `${k}: ${displayValue(x)}`).join('; ');
  return String(v);
}

/** Layer names a brand defines, from definition.layers.{channels,audiences}. */
export function layerNames(definition, kind) {
  const group = definition?.layers?.[kind];
  return isObj(group) ? Object.keys(group).sort() : [];
}

/**
 * Group resolved rules (+ disabled ids) by the layer that set them, in resolve order:
 * default, brand, audience:*, channel:*. Disabled entries carry { id, layer, disabled: true }.
 */
export function rulesByLayer(resolved) {
  const groups = new Map();
  const push = (layer, row) => {
    if (!groups.has(layer)) groups.set(layer, []);
    groups.get(layer).push(row);
  };
  for (const r of Array.isArray(resolved?.rules) ? resolved.rules : []) push(r.layer || 'brand', { ...r, disabled: false });
  for (const d of Array.isArray(resolved?.disabled) ? resolved.disabled : []) push(d.layer || 'brand', { id: d.id, layer: d.layer, disabled: true });
  const rank = (layer) => (layer === 'default' ? 0 : layer === 'brand' ? 1 : layer.startsWith('audience:') ? 2 : layer.startsWith('channel:') ? 3 : 4);
  return [...groups.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([layer, rules]) => ({ layer, rules }));
}

export function shortDigest(digest) {
  return typeof digest === 'string' && digest ? digest.slice(0, 12) : '';
}
