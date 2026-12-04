/**
 * CO-P1 Brand discovery: coverage (docs/BRAND_CANON_P1_CONTRACT.md "Coverage").
 * Pure: coverage(definition, bank, { depth }) never touches I/O.
 *
 * Counting, per bank item in the depth (quick = quick tier; fine-tune = quick +
 * fine-tune; deep = all), looking at definition.facets[facet][key]:
 *   known   = a plain non-empty value (P0 style) or an entry with confirmed:true
 *   guessed = an entry ({ value, source }) with confirmed not true
 *   missing = absent, null, '', [], {}, or an entry whose value is empty
 * Keys not in the bank are ignored. overall and percent = known / counted, rounded.
 *
 * next: up to 3 guessed-or-missing items whose depends_on are all KNOWN, ranked
 * by impact desc, then guesses before open questions, then quick_order position,
 * then bank order. options (pick-style controls only) = values already held for
 * that key first, then the bank list (options_ref) or inline options, de-duplicated
 * case-insensitively.
 */

export const DEPTHS = Object.freeze(['quick', 'fine-tune', 'deep']);
const PICK_CONTROLS = new Set(['pick', 'multi-pick', 'ranked', 'value-grid', 'archetype', 'font', 'colour', 'hex-list']);
const NEXT_LIMIT = 3;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isEntry = (v) => isObj(v) && 'value' in v && 'source' in v;

function isEmpty(v) {
    if (v === undefined || v === null) return true;
    if (typeof v === 'string') return v.trim() === '';
    if (Array.isArray(v)) return v.length === 0;
    if (isObj(v)) return Object.keys(v).length === 0;
    return false;
}

/** @returns {{ status: 'known'|'guessed'|'missing', entry: object|null, value: any }} */
function classify(raw) {
    if (isEntry(raw)) {
        if (isEmpty(raw.value)) return { status: 'missing', entry: raw, value: undefined };
        return { status: raw.confirmed === true ? 'known' : 'guessed', entry: raw, value: raw.value };
    }
    if (isEmpty(raw)) return { status: 'missing', entry: null, value: undefined };
    return { status: 'known', entry: null, value: raw };
}

function valueStrings(v) {
    if (v === undefined || v === null) return [];
    if (typeof v === 'string' || typeof v === 'number') return [String(v)];
    if (Array.isArray(v)) return v.flatMap(valueStrings);
    if (isObj(v)) return Object.values(v).filter(x => typeof x === 'string' || typeof x === 'number').map(String);
    return [];
}

function optionsFor(item, held, bank) {
    if (!PICK_CONTROLS.has(item.control)) return [];
    const list = (item.options_ref && Array.isArray(bank.lists?.[item.options_ref])) ? bank.lists[item.options_ref]
        : (Array.isArray(item.options) ? item.options : []);
    const out = [];
    const seen = new Set();
    for (const s of [...valueStrings(held), ...list]) {
        const k = String(s).toLowerCase();
        if (!s || seen.has(k)) continue;
        seen.add(k);
        out.push(s);
    }
    return out;
}

function reasonFor(c) {
    if (c.status !== 'guessed') return 'missing: not answered yet';
    const src = c.entry?.source;
    const from = isObj(src) ? [src.kind, src.ref].filter(x => typeof x === 'string' && x).join(' ') : '';
    return from ? `confirm a guess (from ${from})` : 'confirm a guess';
}

/**
 * @param {object} definition brand definition (P0 shape)
 * @param {object} bank question bank (questionBank.json shape)
 * @param {{ depth?: 'quick'|'fine-tune'|'deep' }} [opts]
 */
export function coverage(definition, bank, { depth = 'quick' } = {}) {
    const maxRank = DEPTHS.indexOf(depth);
    if (maxRank < 0) throw new TypeError(`unknown depth '${depth}' (allowed: ${DEPTHS.join(', ')})`);
    const facetsDef = isObj(definition) && isObj(definition.facets) ? definition.facets : {};
    const items = (bank?.items || []).filter(i => DEPTHS.indexOf(i.tier) > -1 && DEPTHS.indexOf(i.tier) <= maxRank);
    const quickPos = new Map((bank?.quick_order || []).map((id, i) => [id, i]));

    const statusById = new Map();
    const facets = {};
    let known = 0;
    let total = 0;
    items.forEach((item, index) => {
        const holder = isObj(facetsDef[item.facet]) ? facetsDef[item.facet] : {};
        const c = classify(holder[item.key]);
        statusById.set(item.id, { ...c, item, index });
        const f = facets[item.facet] || (facets[item.facet] = { known: 0, guessed: 0, missing: 0, percent: 0 });
        f[c.status] += 1;
        total += 1;
        if (c.status === 'known') known += 1;
    });
    for (const f of Object.values(facets)) {
        const n = f.known + f.guessed + f.missing;
        f.percent = n ? Math.round((f.known / n) * 100) : 100;
    }

    // Dependencies are judged against the whole bank, not just this depth.
    const allById = new Map((bank?.items || []).map(i => [i.id, i]));
    const depKnown = (id) => {
        const s = statusById.get(id);
        if (s) return s.status === 'known';
        const it = allById.get(id);
        if (!it) return false;
        const holder = isObj(facetsDef[it.facet]) ? facetsDef[it.facet] : {};
        return classify(holder[it.key]).status === 'known';
    };

    const candidates = [...statusById.values()]
        .filter(s => s.status !== 'known')
        .filter(s => (s.item.depends_on || []).every(depKnown));
    const qp = (id) => (quickPos.has(id) ? quickPos.get(id) : Number.MAX_SAFE_INTEGER);
    candidates.sort((a, b) =>
        (b.item.impact - a.item.impact)
        || ((a.status === 'guessed' ? 0 : 1) - (b.status === 'guessed' ? 0 : 1))
        || (qp(a.item.id) - qp(b.item.id))
        || (a.index - b.index));

    const next = candidates.slice(0, NEXT_LIMIT).map(s => {
        const n = {
            id: s.item.id, facet: s.item.facet, key: s.item.key, prompt: s.item.prompt, control: s.item.control,
            options: optionsFor(s.item, s.value, bank), reason: reasonFor(s), impact: s.item.impact,
        };
        if (s.item.max_picks !== undefined) n.max_picks = s.item.max_picks;
        if (s.item.fields) n.fields = s.item.fields;
        if (s.status === 'guessed') n.current = s.value;
        return n;
    });

    return { depth, overall: total ? Math.round((known / total) * 100) : 100, facets, next };
}
