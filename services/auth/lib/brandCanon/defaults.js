/**
 * CO-P0 Brand Canon: the built-in default rule pack (docs/BRAND_CANON_P0_CONTRACT.md
 * "Default rule pack"). Ids are `default.*`, resolved at layer `default`, and any
 * org can switch one off through `defaults.disabled` in its brand definition.
 * A brand (or a layer) may also redefine a default id to override it.
 */

export const FACET_KEYS = Object.freeze(['identity', 'market', 'personality', 'voice', 'visual', 'motion', 'channels', 'facts']);

export const DEFAULT_RULES = Object.freeze([
    {
        id: 'default.no-em-dash',
        kind: 'ban_pattern',
        match: { type: 'regex', value: '—', flags: '' },
        severity: 'hard',
        message: 'No em dashes; use a comma, colon, full stop or brackets.',
        exemptions: ['code', 'cli'],
        enabled: true,
        origin: { date: '2026-07-19', source: 'owner_correction' },
    },
    {
        id: 'default.no-double-hyphen',
        kind: 'ban_pattern',
        match: { type: 'regex', value: '(?<![-\\w])--(?![-\\w])', flags: '' },
        severity: 'hard',
        message: 'No double hyphens in prose; use a comma, colon, full stop or brackets.',
        exemptions: ['code', 'cli'],
        enabled: true,
        origin: { date: '2026-07-19', source: 'owner_correction' },
    },
    {
        id: 'default.no-delve',
        kind: 'ban_word',
        match: { type: 'literal', value: 'delve', flags: 'i' },
        severity: 'soft',
        message: 'Avoid "delve"; say plainly what you are looking at.',
        exemptions: [],
        enabled: true,
        origin: { source: 'template' },
    },
    {
        id: 'default.not-just-x',
        kind: 'ban_pattern',
        match: { type: 'regex', value: "\\bnot just\\b[^.]{0,60}\\bit'?s\\b", flags: '' },
        severity: 'soft',
        message: 'Avoid the "not just X, it\'s Y" construction; state the point directly.',
        exemptions: [],
        enabled: true,
        origin: { source: 'template' },
    },
].map(r => Object.freeze(r)));

export const DEFAULT_RULE_IDS = Object.freeze(DEFAULT_RULES.map(r => r.id));

/**
 * CONTENT-OPS P3b: the spelling rule is a default too, but it only joins the pack when the
 * brand sets definition.language.spelling (en-GB or en-US); unset brands get no spelling rule.
 * It is not in DEFAULT_RULES for that reason. Switch it off through defaults.disabled.
 */
export const SPELLING_RULE_ID = 'default.spelling';
const SPELLING_NAMES = Object.freeze({ 'en-GB': 'British English', 'en-US': 'American English' });

export function spellingRule(spelling) {
    return {
        id: SPELLING_RULE_ID,
        kind: 'spelling_variant',
        match: { type: 'literal', value: spelling },
        severity: 'soft',
        message: `Use ${SPELLING_NAMES[spelling] || spelling} spelling (${spelling}).`,
        exemptions: ['code', 'cli', 'quote'],
        enabled: true,
        origin: { date: '2026-11-28', source: 'template' },
    };
}

export function isDefaultRuleId(id) {
    return DEFAULT_RULE_IDS.includes(id) || id === SPELLING_RULE_ID;
}
