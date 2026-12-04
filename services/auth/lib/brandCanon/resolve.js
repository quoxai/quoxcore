/**
 * CO-P0 Brand Canon: pure resolve (docs/BRAND_CANON_P0_CONTRACT.md "Resolve").
 *
 * Order: default pack (minus defaults.disabled; default.spelling only when
 * definition.language.spelling is set) -> brand rules -> audience layer
 * -> channel layer. A layer's `disable` removes an inherited rule id (relax); a
 * layer rule with the same id overrides the inherited one in place. A rule with
 * enabled:false is not effective and is reported disabled at its own layer.
 * Facets shallow-merge per facet key; facetSources[facet][key] names the layer.
 */
import { DEFAULT_RULES, FACET_KEYS, SPELLING_RULE_ID, spellingRule } from './defaults.js';
import { SPELLINGS } from './spelling.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));

export function resolveEffectiveBrand(definition, { audience = null, channel = null } = {}) {
    const def = isObj(definition) ? definition : {};
    const rules = new Map();        // id -> rule & { layer }, insertion-ordered
    const disabled = [];
    const facets = {};
    const facetSources = {};
    for (const k of FACET_KEYS) { facets[k] = {}; facetSources[k] = {}; }

    const offDefaults = new Set(Array.isArray(def.defaults?.disabled) ? def.defaults.disabled : []);
    for (const r of DEFAULT_RULES) {
        if (offDefaults.has(r.id)) { disabled.push({ id: r.id, layer: 'default' }); continue; }
        rules.set(r.id, { ...clone(r), layer: 'default' });
    }
    // CONTENT-OPS P3b: the spelling default joins only when the brand sets a language.
    const spelling = isObj(def.language) ? def.language.spelling : undefined;
    if (SPELLINGS.includes(spelling)) {
        if (offDefaults.has(SPELLING_RULE_ID)) disabled.push({ id: SPELLING_RULE_ID, layer: 'default' });
        else rules.set(SPELLING_RULE_ID, { ...spellingRule(spelling), layer: 'default' });
    }

    const apply = (layerName, layer) => {
        if (!isObj(layer)) return;
        for (const id of Array.isArray(layer.disable) ? layer.disable : []) {
            if (rules.has(id)) { rules.delete(id); disabled.push({ id, layer: layerName }); }
        }
        for (const r of Array.isArray(layer.rules) ? layer.rules : []) {
            if (!isObj(r) || typeof r.id !== 'string') continue;
            if (r.enabled === false) {
                rules.delete(r.id);
                disabled.push({ id: r.id, layer: layerName });
                continue;
            }
            const next = { ...clone(r), layer: layerName };
            if (rules.has(r.id)) {
                // override in place: keep the inherited position
                const entries = [...rules.entries()].map(([k, v]) => [k, k === r.id ? next : v]);
                rules.clear();
                for (const [k, v] of entries) rules.set(k, v);
            } else {
                rules.set(r.id, next);
            }
        }
        if (isObj(layer.facets)) {
            for (const [facet, values] of Object.entries(layer.facets)) {
                if (!isObj(values)) continue;
                facets[facet] = { ...(facets[facet] || {}), ...clone(values) };
                facetSources[facet] = facetSources[facet] || {};
                for (const key of Object.keys(values)) facetSources[facet][key] = layerName;
            }
        }
    };

    apply('brand', { facets: def.facets, rules: def.rules });
    if (audience) apply(`audience:${audience}`, def.layers?.audiences?.[audience]);
    if (channel) apply(`channel:${channel}`, def.layers?.channels?.[channel]);

    return { facets, facetSources, rules: [...rules.values()], disabled };
}
