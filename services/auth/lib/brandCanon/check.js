/**
 * CO-P0 Brand Canon: pure check (docs/BRAND_CANON_P0_CONTRACT.md "Check").
 *
 * checkText(effective, text) -> { pass, hardFails, softFails, results }.
 * pass = no hard fails. hardFails / softFails are COUNTS of failing rules by
 * severity; the per-rule detail is in results. `judgement` and `claim_tier`
 * rules (and any judgement-typed match) are not_evaluated in P0; `mechanic` is
 * not_evaluated too, the contract names no deterministic test for it.
 * Exemption code/cli: fenced ``` blocks and inline `code` spans are blanked to
 * spaces of the same length before matching, so every index stays true.
 * Exemption quote (CONTENT-OPS P3b): text inside straight "double" or curly “double” quotation
 * marks on one line is blanked the same way; an unclosed quote blanks nothing. Single quotes are
 * left alone (they are also apostrophes).
 * spelling_variant (default.spelling): every listed US or British variant that is wrong for
 * match.value (en-GB | en-US), each match carrying the suggested form (spelling.js).
 * At most 50 matches are reported per rule; a rule that had more carries truncated: true.
 */
import { findSpellingVariants } from './spelling.js';

export const MAX_MATCHES_PER_RULE = 50;
const NOT_EVALUATED_KINDS = new Set(['judgement', 'claim_tier', 'mechanic']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blank = (s) => s.replace(/[^\n]/g, ' ');

/** Blank fenced ``` blocks (an unclosed fence runs to the end) and inline `code` spans, same length. */
export function blankCode(text) {
    let out = String(text).replace(/```[\s\S]*?(?:```|$)/g, blank);
    out = out.replace(/`[^`\n]+`/g, blank);
    return out;
}

/** Blank text inside "double" or “curly double” quotation marks on one line, same length. */
export function blankQuotes(text) {
    return String(text).replace(/"[^"\n]*"/g, blank).replace(/“[^”\n]*”/g, blank);
}

function ruleRegex(rule) {
    const m = rule.match || {};
    const flags = `g${m.flags || ''}`;
    if (m.type === 'regex') return new RegExp(m.value, flags);
    const lit = escapeRe(String(m.value ?? ''));
    return new RegExp(rule.kind === 'ban_word' ? `(?<![\\p{L}\\p{N}_])${lit}(?![\\p{L}\\p{N}_])` : lit, flags.includes('u') ? flags : `${flags}u`);
}

function findMatches(rule, text) {
    const re = ruleRegex(rule);
    const matches = [];
    let m;
    let truncated = false;
    while ((m = re.exec(text)) !== null) {
        if (matches.length >= MAX_MATCHES_PER_RULE) { truncated = true; break; }
        matches.push({ index: m.index, text: m[0] });
        if (m[0] === '') re.lastIndex += 1;
    }
    return { matches, truncated };
}

export function checkText(effective, text) {
    const raw = String(text ?? '');
    const blankedBy = new Map();     // exemption set key -> blanked text, built once per set
    const subjectFor = (rule) => {
        const ex = Array.isArray(rule.exemptions) ? rule.exemptions : [];
        const code = ex.includes('code') || ex.includes('cli');
        const quote = ex.includes('quote');
        if (!code && !quote) return raw;
        const key = `${code ? 'c' : ''}${quote ? 'q' : ''}`;
        if (!blankedBy.has(key)) {
            let t = code ? blankCode(raw) : raw;
            if (quote) t = blankQuotes(t);
            blankedBy.set(key, t);
        }
        return blankedBy.get(key);
    };
    const results = [];
    let hardFails = 0;
    let softFails = 0;
    for (const rule of Array.isArray(effective?.rules) ? effective.rules : []) {
        const base = { ruleId: rule.id, kind: rule.kind, severity: rule.severity, layer: rule.layer, message: rule.message };
        if (NOT_EVALUATED_KINDS.has(rule.kind) || rule.match?.type === 'judgement') {
            results.push({ ...base, status: 'not_evaluated', matches: [] });
            continue;
        }
        const subject = subjectFor(rule);

        let status;
        let matches = [];
        let truncated = false;
        if (rule.kind === 'channel_limit') {
            const max = Number(rule.match?.value);
            if (subject.length > max) {
                status = 'fail';
                matches = [{ index: max, text: raw.slice(max, max + 40) }];
            } else status = 'pass';
        } else if (rule.kind === 'spelling_variant') {
            const found = findSpellingVariants(subject, rule.match?.value);
            truncated = found.truncated;
            matches = found.matches.map(({ index, text: t, suggestion }) => ({ index, text: raw.slice(index, index + t.length), suggestion }));
            status = matches.length ? 'fail' : 'pass';
        } else {
            const found = findMatches(rule, subject);
            truncated = found.truncated;
            matches = found.matches.map(({ index, text: t }) => ({ index, text: raw.slice(index, index + t.length) }));
            status = rule.kind === 'require' ? (matches.length ? 'pass' : 'fail') : (matches.length ? 'fail' : 'pass');
        }
        if (status === 'fail') { if (rule.severity === 'hard') hardFails += 1; else softFails += 1; }
        results.push(truncated ? { ...base, status, matches, truncated: true } : { ...base, status, matches });
    }
    return { pass: hardFails === 0, hardFails, softFails, results };
}
