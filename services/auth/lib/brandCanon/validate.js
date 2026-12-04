/**
 * CO-P0 Brand Canon: definition validation (docs/BRAND_CANON_P0_CONTRACT.md
 * "Definition JSON" + "Validation"). Unknown kind/type/severity is rejected,
 * regexes compile at write time, max 500 rules per brand (every list counted),
 * definition_json max 256 KB. Returns { valid, errors } and never throws.
 */

import { SPELLINGS } from './spelling.js';

export { SPELLINGS };
export const RULE_KINDS = Object.freeze(['ban_word', 'ban_pattern', 'replace', 'require', 'mechanic', 'claim_tier', 'channel_limit', 'judgement', 'spelling_variant']);
export const LANGUAGE_SOURCES = Object.freeze(['owner', 'suggested']);
export const MATCH_TYPES = Object.freeze(['literal', 'regex', 'judgement']);
export const SEVERITIES = Object.freeze(['hard', 'soft']);
export const POSITIONS = Object.freeze(['headline', 'body', 'caption', 'vo', 'cta']);
export const EXEMPTIONS = Object.freeze(['code', 'cli', 'quote']);
export const ORIGIN_SOURCES = Object.freeze(['owner_correction', 'audit', 'cold_read', 'incident', 'template', 'user']);
export const MAX_RULES = 500;
export const MAX_DEFINITION_BYTES = 256 * 1024;
export const ALLOWED_FLAGS = /^[imsu]*$/;
export const MAX_REGEX_LENGTH = 300;
const LAYER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * ReDoS shape guard for user regexes (they run inside the auth service).
 * Rejects backreferences (\1-\9, \k<name>) and nested quantifiers: a group
 * followed by a repeating quantifier (*, +, {n,}, {n,m} with m > 1) whose body
 * itself contains a quantifier. `?` and {0,1} do not repeat, so (a+)? passes.
 * Escapes and character classes are skipped so [+*] and \( are literal.
 * Returns an error string or null.
 */
export function regexShapeError(pattern) {
    if (pattern.length > MAX_REGEX_LENGTH) return `regex is ${pattern.length} characters; the limit is ${MAX_REGEX_LENGTH}`;
    const stack = [];          // per open group: does its body contain a quantifier?
    const repeatAt = (i) => {
        const c = pattern[i];
        if (c === '*' || c === '+') return true;
        if (c === '{') {
            const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
            if (!m) return false;
            if (m[2] === undefined) return Number(m[1]) > 1;
            return m[3] === '' || Number(m[3]) > 1;
        }
        return false;
    };
    const isQuant = (i) => pattern[i] === '?' || repeatAt(i) || (pattern[i] === '{' && /^\{\d+(,\d*)?\}/.test(pattern.slice(i)));
    const markQuant = () => { if (stack.length) stack[stack.length - 1] = true; };
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '\\') {
            const n = pattern[i + 1];
            if (n && /[1-9]/.test(n)) return 'backreferences (\\1, \\k<name>) are not allowed in brand rules';
            if (n === 'k' && pattern[i + 2] === '<') return 'backreferences (\\1, \\k<name>) are not allowed in brand rules';
            i += 1;
            if (isQuant(i + 1)) markQuant();
            continue;
        }
        if (c === '[') {
            i += 1;
            if (pattern[i] === '^') i += 1;
            if (pattern[i] === ']') i += 1;
            while (i < pattern.length && pattern[i] !== ']') { if (pattern[i] === '\\') i += 1; i += 1; }
            if (isQuant(i + 1)) markQuant();
            continue;
        }
        if (c === '(') {
            stack.push(false);
            if (pattern[i + 1] === '?') {
                // skip group modifiers so the `?` is not read as a quantifier
                const m = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i + 1));
                if (m) i += m[0].length;
            }
            continue;
        }
        if (c === ')') {
            const inner = stack.pop() || false;
            if (inner && repeatAt(i + 1)) return 'nested quantifiers (a quantified group whose body has a quantifier, e.g. (a+)+) are not allowed in brand rules';
            if (inner || isQuant(i + 1)) markQuant();
            continue;
        }
        if (isQuant(i + 1) && c !== '|') markQuant();
    }
    return null;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrArray = (v) => Array.isArray(v) && v.every(s => typeof s === 'string' && s.length > 0);

/** Validate one rule; pushes plain-words errors prefixed with where it lives. */
export function validateRule(rule, where, errors) {
    if (!isObj(rule)) { errors.push(`${where}: rule must be an object`); return; }
    const at = `${where} rule '${rule.id ?? '?'}'`;
    if (typeof rule.id !== 'string' || !rule.id.trim() || rule.id.length > 128) errors.push(`${where}: rule id must be a non-empty string (max 128)`);
    if (!RULE_KINDS.includes(rule.kind)) errors.push(`${at}: unknown kind '${rule.kind}' (allowed: ${RULE_KINDS.join(', ')})`);
    if (!SEVERITIES.includes(rule.severity)) errors.push(`${at}: unknown severity '${rule.severity}' (allowed: hard, soft)`);
    if (typeof rule.message !== 'string' || !rule.message.trim()) errors.push(`${at}: message is required`);
    const m = rule.match;
    if (!isObj(m)) {
        errors.push(`${at}: match must be an object { type, value, flags? }`);
    } else {
        if (!MATCH_TYPES.includes(m.type)) errors.push(`${at}: unknown match type '${m.type}' (allowed: ${MATCH_TYPES.join(', ')})`);
        if (typeof m.value !== 'string') errors.push(`${at}: match.value must be a string`);
        if (m.flags !== undefined && (typeof m.flags !== 'string' || !ALLOWED_FLAGS.test(m.flags))) {
            errors.push(`${at}: match.flags may only contain i, m, s, u`);
        }
        if (m.type === 'regex' && typeof m.value === 'string') {
            const shape = regexShapeError(m.value);
            if (shape) errors.push(`${at}: ${shape}`);
            else {
                try { new RegExp(m.value, `g${m.flags || ''}`); } catch (err) { errors.push(`${at}: invalid regex: ${err.message}`); }
            }
        }
        if (rule.kind === 'channel_limit' && !/^[1-9][0-9]{0,6}$/.test(String(m.value))) {
            errors.push(`${at}: channel_limit match.value must be a positive whole number of characters`);
        }
        if (rule.kind === 'spelling_variant' && !SPELLINGS.includes(m.value)) {
            errors.push(`${at}: spelling_variant match.value must be ${SPELLINGS.join(' or ')} (got '${String(m.value)}')`);
        }
    }
    if (rule.positions !== undefined && !(Array.isArray(rule.positions) && rule.positions.every(p => POSITIONS.includes(p)))) {
        errors.push(`${at}: positions may only contain ${POSITIONS.join(', ')}`);
    }
    if (rule.exemptions !== undefined && !(Array.isArray(rule.exemptions) && rule.exemptions.every(e => EXEMPTIONS.includes(e)))) {
        errors.push(`${at}: exemptions may only contain ${EXEMPTIONS.join(', ')}`);
    }
    if (rule.replacement !== undefined && typeof rule.replacement !== 'string') errors.push(`${at}: replacement must be a string`);
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') errors.push(`${at}: enabled must be true or false`);
    if (rule.origin !== undefined) {
        const o = rule.origin;
        if (!isObj(o)) errors.push(`${at}: origin must be an object`);
        else {
            if (o.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(o.date))) errors.push(`${at}: origin.date must be YYYY-MM-DD`);
            if (o.source !== undefined && !ORIGIN_SOURCES.includes(o.source)) errors.push(`${at}: unknown origin.source '${o.source}'`);
            for (const k of ['quote', 'link']) if (o[k] !== undefined && typeof o[k] !== 'string') errors.push(`${at}: origin.${k} must be a string`);
        }
    }
}

function validateRuleList(list, where, errors) {
    if (list === undefined) return 0;
    if (!Array.isArray(list)) { errors.push(`${where}: rules must be an array`); return 0; }
    const seen = new Set();
    for (const r of list) {
        validateRule(r, where, errors);
        if (isObj(r) && typeof r.id === 'string') {
            if (seen.has(r.id)) errors.push(`${where}: duplicate rule id '${r.id}'`);
            seen.add(r.id);
        }
    }
    return list.length;
}

/**
 * CO-P1 facet entry convention (docs/BRAND_CANON_P1_CONTRACT.md): a facet key
 * holds a plain value (P0) or an entry { value, source: { kind, ref?, quote? },
 * confidence?, confirmed, updated_at? }. Only objects carrying BOTH `value` and
 * `source` are entries; anything else is a plain value and passes untouched.
 * confirmed is required on an entry (it decides known vs guessed in coverage).
 */
export const ENTRY_SOURCE_KINDS = Object.freeze(['answer', 'url', 'doc', 'text', 'posts', 'inferred', 'default']);

function validateFacetEntry(entry, at, errors) {
    const src = entry.source;
    if (!isObj(src)) errors.push(`${at}: source must be an object { kind, ref?, quote? }`);
    else {
        if (!ENTRY_SOURCE_KINDS.includes(src.kind)) errors.push(`${at}: unknown source.kind '${src.kind}' (allowed: ${ENTRY_SOURCE_KINDS.join(', ')})`);
        for (const k of ['ref', 'quote']) if (src[k] !== undefined && typeof src[k] !== 'string') errors.push(`${at}: source.${k} must be a string`);
    }
    if (entry.confidence !== undefined
        && !(typeof entry.confidence === 'number' && Number.isFinite(entry.confidence) && entry.confidence >= 0 && entry.confidence <= 1)) {
        errors.push(`${at}: confidence must be a number from 0 to 1`);
    }
    if (typeof entry.confirmed !== 'boolean') errors.push(`${at}: confirmed must be true or false`);
    if (entry.updated_at !== undefined && typeof entry.updated_at !== 'string') errors.push(`${at}: updated_at must be an ISO date string`);
}

/**
 * CO-P5a visual.palette: a list (plain, or the `value` of a facet entry) whose items are a hex
 * string (P0/P1 form) or a role entry { hex, role, name?, source }. Hex may arrive as #rrggbb or
 * #rgb in any case; normaliseBrandDefinition stores lowercase #rrggbb. The legacy role map
 * { primary: '#000000' } is not a list and passes untouched.
 */
export const PALETTE_ROLES = Object.freeze(['primary', 'secondary', 'accent', 'neutral', 'background']);
export const MAX_PALETTE = 32;
const PALETTE_FIELDS = new Set(['hex', 'role', 'name', 'source']);
const HEX6_RE = /^#([0-9a-f]{6})$/i;
const HEX3_RE = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i;

/** '#rrggbb' or '#rgb' (any case) to lowercase '#rrggbb'; anything else null. */
export function normaliseHex(v) {
    if (typeof v !== 'string') return null;
    let m = HEX6_RE.exec(v);
    if (m) return `#${m[1].toLowerCase()}`;
    m = HEX3_RE.exec(v);
    if (m) return `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`.toLowerCase();
    return null;
}

/** The palette list held at visual.palette (plain or entry value), or null when not a list. */
function paletteList(visual) {
    if (!isObj(visual) || !('palette' in visual)) return null;
    const p = visual.palette;
    if (Array.isArray(p)) return p;
    if (isObj(p) && 'value' in p && 'source' in p && Array.isArray(p.value)) return p.value;
    return null;
}

function validatePalette(list, where, errors) {
    const at = `${where}: visual.palette`;
    if (list.length > MAX_PALETTE) errors.push(`${at} holds at most ${MAX_PALETTE} colours; this one has ${list.length}`);
    list.forEach((item, i) => {
        const here = `${at}[${i}]`;
        if (typeof item === 'string') {
            if (!normaliseHex(item)) errors.push(`${here}: '${item}' is not a hex colour (use #rrggbb)`);
            return;
        }
        if (!isObj(item)) { errors.push(`${here}: must be a hex string or { hex, role, name?, source }`); return; }
        const problems = [];
        for (const k of Object.keys(item)) if (!PALETTE_FIELDS.has(k)) problems.push(`unknown field '${k}' (allowed: hex, role, name, source)`);
        if (item.hex === undefined) problems.push('hex is required');
        else if (!normaliseHex(item.hex)) problems.push(`hex '${String(item.hex)}' is not a hex colour (use #rrggbb)`);
        if (item.role === undefined) problems.push(`role is required (one of ${PALETTE_ROLES.join(', ')})`);
        else if (!PALETTE_ROLES.includes(item.role)) problems.push(`unknown role '${String(item.role)}' (allowed: ${PALETTE_ROLES.join(', ')})`);
        if (item.name !== undefined && !(typeof item.name === 'string' && item.name.length <= 80)) problems.push('name must be a string (max 80)');
        if (!(typeof item.source === 'string' && item.source.trim() && item.source.length <= 128)) problems.push('source must be a non-empty string (max 128), e.g. answer or logo:<file>');
        for (const p of problems) errors.push(`${here}: ${p}`);
    });
}

function normalisePaletteIn(facets) {
    if (!isObj(facets) || !isObj(facets.visual)) return;
    const list = paletteList(facets.visual);
    if (!list) return;
    const out = list.map((item) => {
        if (typeof item === 'string') return normaliseHex(item) || item;
        if (isObj(item) && typeof item.hex === 'string' && normaliseHex(item.hex)) return { ...item, hex: normaliseHex(item.hex) };
        return item;
    });
    if (Array.isArray(facets.visual.palette)) facets.visual.palette = out;
    else facets.visual.palette.value = out;
}

/**
 * A copy of `definition` with every visual.palette hex (brand and layer facets) stored as
 * lowercase #rrggbb. Values that are not hex colours are left for the validator to refuse.
 */
export function normaliseBrandDefinition(definition) {
    if (!isObj(definition)) return definition;
    const def = structuredClone(definition);
    normalisePaletteIn(def.facets);
    if (isObj(def.layers)) {
        for (const group of Object.values(def.layers)) {
            if (!isObj(group)) continue;
            for (const layer of Object.values(group)) if (isObj(layer)) normalisePaletteIn(layer.facets);
        }
    }
    return def;
}

function validateFacets(facets, where, errors) {
    if (facets === undefined) return;
    if (!isObj(facets)) { errors.push(`${where}: facets must be an object`); return; }
    for (const [k, v] of Object.entries(facets)) {
        if (!isObj(v)) { errors.push(`${where}: facet '${k}' must be an object`); continue; }
        for (const [key, val] of Object.entries(v)) {
            if (isObj(val) && 'value' in val && 'source' in val) validateFacetEntry(val, `${where}: ${k}.${key}`, errors);
        }
        if (k === 'visual') {
            const list = paletteList(v);
            if (list) validatePalette(list, where, errors);
        }
    }
}

/**
 * CONTENT-OPS P3b: definition.language = { spelling: 'en-GB' | 'en-US', source?: 'owner' | 'suggested' }.
 * Unset means no spelling rule; anything else is refused in plain words.
 */
function validateLanguage(language, errors) {
    if (language === undefined) return;
    if (!isObj(language)) { errors.push("language must be an object { spelling, source } (e.g. { spelling: 'en-GB', source: 'owner' })"); return; }
    for (const k of Object.keys(language)) {
        if (k !== 'spelling' && k !== 'source') errors.push(`language: unknown field '${k}' (allowed: spelling, source)`);
    }
    if (!SPELLINGS.includes(language.spelling)) {
        errors.push(`language.spelling must be ${SPELLINGS.join(' or ')} (got '${language.spelling === undefined ? '' : String(language.spelling)}')`);
    }
    if (language.source !== undefined && !LANGUAGE_SOURCES.includes(language.source)) {
        errors.push(`language.source must be ${LANGUAGE_SOURCES.join(' or ')} (got '${String(language.source)}')`);
    }
}

/** @returns {{ valid: boolean, errors: string[] }} */
export function validateBrandDefinition(definition) {
    const errors = [];
    if (!isObj(definition)) return { valid: false, errors: ['definition must be a JSON object'] };
    let bytes;
    try { bytes = Buffer.byteLength(JSON.stringify(definition), 'utf8'); } catch { return { valid: false, errors: ['definition is not serialisable JSON'] }; }
    if (bytes > MAX_DEFINITION_BYTES) errors.push(`definition is ${bytes} bytes; the limit is 256 KB (${MAX_DEFINITION_BYTES} bytes)`);

    validateFacets(definition.facets, 'brand', errors);
    validateLanguage(definition.language, errors);
    let count = validateRuleList(definition.rules, 'brand', errors);

    if (definition.layers !== undefined) {
        if (!isObj(definition.layers)) errors.push('layers must be an object { audiences, channels }');
        else {
            for (const kind of Object.keys(definition.layers)) {
                if (!['audiences', 'channels'].includes(kind)) { errors.push(`layers.${kind}: unknown layer group (allowed: audiences, channels)`); continue; }
                const group = definition.layers[kind];
                if (!isObj(group)) { errors.push(`layers.${kind} must be an object`); continue; }
                const prefix = kind === 'audiences' ? 'audience' : 'channel';
                for (const [id, layer] of Object.entries(group)) {
                    const where = `${prefix}:${id}`;
                    if (!LAYER_ID_RE.test(id)) errors.push(`${where}: layer id must be letters, digits, dot, dash or underscore (max 64)`);
                    if (!isObj(layer)) { errors.push(`${where}: layer must be an object`); continue; }
                    validateFacets(layer.facets, where, errors);
                    count += validateRuleList(layer.rules, where, errors);
                    if (layer.disable !== undefined && !isStrArray(layer.disable)) errors.push(`${where}: disable must be an array of rule ids`);
                }
            }
        }
    }
    if (definition.defaults !== undefined) {
        if (!isObj(definition.defaults)) errors.push('defaults must be an object { disabled: [] }');
        else if (definition.defaults.disabled !== undefined && !isStrArray(definition.defaults.disabled)) {
            errors.push('defaults.disabled must be an array of default rule ids');
        }
    }
    if (count > MAX_RULES) errors.push(`a brand may hold at most ${MAX_RULES} rules; this definition has ${count}`);
    return { valid: errors.length === 0, errors };
}

/** Parse a layer name: 'brand' | 'audience:<id>' | 'channel:<id>'. Null when malformed. */
export function parseLayer(layer) {
    if (layer === undefined || layer === null || layer === '' || layer === 'brand') return { kind: 'brand' };
    const m = /^(audience|channel):(.+)$/.exec(String(layer));
    if (!m || !LAYER_ID_RE.test(m[2])) return null;
    return { kind: m[1], id: m[2], group: m[1] === 'audience' ? 'audiences' : 'channels' };
}
