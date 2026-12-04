'use strict';

/**
 * LUCID-INTELLIGENCE brief quality check (LI-0). Pure, deterministic, no model.
 *
 * Encodes the owner's standing complaint about LUCID over the phone (2026-10-28/29,
 * 11-04): "a useless robot spamming numbers at me... reference numbers, statistics...
 * just nothing useful... Lucid is supposed to know what's going on RIGHT NOW, what's
 * important RIGHT NOW, or just say nothing needs me."
 *
 * lintBrief(text, { surface }) returns every way a brief breaks that rule. The shadow
 * harness runs it over today's output (baseline, expected to fail) and, from LI-3, over
 * the new brief (expected to pass). The rules are the gate in the master plan's LI-3:
 * <=120 words, <=30 seconds spoken, no raw ids/ports/CVEs, no duplicates, no truncation.
 */

const WORDS_MAX = 120;          // any surface: one conclusion, not a report
const SPOKEN_WPM = 150;         // conversational TTS pace
const SPOKEN_SECONDS_MAX = 30;  // voice: the plan's <=30-second spoken form
const VOICE_WORDS_MAX = Math.floor((SPOKEN_WPM / 60) * SPOKEN_SECONDS_MAX); // 75

// Each rule: id, which surfaces it applies to, a regex, and a plain explanation.
const PATTERN_RULES = [
  { id: 'ulid', surfaces: 'all', re: /\b[0-9A-HJKMNP-TV-Z]{26}\b/g, why: 'a raw ULID is not something a person says' },
  { id: 'hash', surfaces: 'all', re: /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, why: 'a commit/hash id read aloud is noise' },
  { id: 'ref', surfaces: 'all', re: /\b(?:approval|unit|host|container|site|service|sentry|stream|session|security|run|build|call|caller|note|message|provider|mission|gripe):[A-Za-z0-9_.@-]+/g, why: 'an internal reference belongs in drill-down, not the brief' },
  { id: 'long_number', surfaces: 'all', re: /\b\d{5,}\b/g, why: 'a long reference number means nothing out loud' },
  { id: 'cve', surfaces: 'all', re: /\bCVE-\d{4}-\d{3,}\b/gi, why: 'a CVE id is a drill-down detail' },
  { id: 'ip', surfaces: 'all', re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, why: 'an IP address is not a conclusion' },
  { id: 'secret', surfaces: 'all', re: /\bsk-[A-Za-z0-9_-]{10,}|\bghp_[A-Za-z0-9]{20,}|\bBearer\s+[A-Za-z0-9._-]{10,}|\b(?:password|passwd|secret|token)\s*[=:]\s*\S+/gi, why: 'secret material must never reach a brief' },
  { id: 'email', surfaces: 'all', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, why: 'a raw address is personal data, name the person instead' },
  { id: 'truncated', surfaces: 'all', re: /\S…|\w\.\.\.(?=\s|$)/g, why: 'a sentence cut off mid-word reads as broken' },
  { id: 'date', surfaces: 'all', re: /\b\d{4}-\d{2}-\d{2}\b/g, why: 'a raw date stamp is not how a person says when; say "yesterday" or "about three days"' },
  { id: 'path', surfaces: 'all', re: /(?<=^|[\s(:,])(?:~?\/)?(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6}\b|(?<=^|[\s(:,])~?\/(?:[\w.-]+\/)*[\w.-]+/g, why: 'a file path is a drill-down detail, not something a person says' },
  { id: 'errno', surfaces: 'all', re: /\bE(?:CONN[A-Z]+|TIMEDOUT|SOCKETTIMEDOUT|NOTFOUND|AI_AGAIN|PIPE|HOSTUNREACH|NETUNREACH|ACCES|NOENT|ADDRINUSE|PERM)\b/g, why: 'a system error code is not words; say what happened' },
  // AQ-9H LADON P3 live drive (2026-11-13): an approval title read aloud as 'run quox_cli_write: path=[...]'.
  { id: 'tool_name', surfaces: 'all', re: /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, why: 'a tool or field name with underscores is machinery; say what it does' },
  { id: 'raw_args', surfaces: 'all', re: /\b\w+=\s*[[{"']/g, why: 'raw arguments (key=[...]) are a drill-down detail, not words' },
  { id: 'port', surfaces: 'voice', re: /\bport \d+\b/gi, why: 'a port number is a technician detail' },
  { id: 'compact_duration', surfaces: 'voice', re: /\b\d+[dhm](?:\d+[hms])?\b/g, why: 'say "about three days", not "72d1h"' },
  { id: 'code', surfaces: 'voice', re: /\b[A-Z][A-Z0-9]{1,}(?:-[A-Z0-9]+)+\b/g, why: 'a stream/session code is not a name a person says' },
  { id: 'big_number', surfaces: 'voice', re: /\b(?:[1-9]\d{1,3})\b/g, why: 'a raw statistic out loud is the "spamming numbers" failure; say what matters' },
];

const isVoice = (surface) => surface === 'voice';
const words = (t) => (String(t || '').match(/[A-Za-z0-9'’]+/g) || []).length;

function sentences(t) {
  return String(t || '').split(/(?<=[.!?;])\s+|\n+/).map((s) => s.trim().toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 16);
}

function duplicates(t) {
  // Clauses, not just sentences: the baseline repeats "high finding: X" inside one list.
  // A leading label ("First:", "Security:") or a trailing aside ("(twice)") does not make
  // the same item a different item.
  const norm = (s) => s.trim().toLowerCase().replace(/\s+/g, ' ').replace(/^[a-z ]{1,20}:\s+(?=\S)/, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  const parts = String(t || '').split(/[.;\n]|,\s(?=high |medium |low |critical )/i).map(norm).filter((s) => s.length >= 16);
  const seen = new Map();
  for (const p of parts) seen.set(p, (seen.get(p) || 0) + 1);
  return [...seen.entries()].filter(([, n]) => n > 1).map(([p, n]) => ({ sample: p.slice(0, 80), times: n }));
}

/**
 * @param {string} text the brief exactly as it would be shown or spoken
 * @param {{surface?: 'cli'|'chat'|'dashboard'|'voice', cannotSeeStated?: boolean}} opts
 * @returns {{ok: boolean, surface: string, words: number, spoken_seconds: number, findings: {rule: string, why: string, samples: string[], count: number}[]}}
 */
function lintBrief(text, { surface = 'voice' } = {}) {
  const t = String(text || '');
  const findings = [];
  const n = words(t);
  const spoken = Math.round((n / SPOKEN_WPM) * 60);
  if (n > WORDS_MAX) findings.push({ rule: 'too_long', why: `over ${WORDS_MAX} words; a brief is one conclusion plus at most two points`, samples: [`${n} words`], count: 1 });
  if (isVoice(surface) && n > VOICE_WORDS_MAX) findings.push({ rule: 'too_long_spoken', why: `over ${SPOKEN_SECONDS_MAX} seconds spoken (${VOICE_WORDS_MAX} words)`, samples: [`about ${spoken} seconds`], count: 1 });
  for (const r of PATTERN_RULES) {
    if (r.surfaces === 'voice' && !isVoice(surface)) continue;
    const hits = t.match(r.re) || [];
    if (hits.length) findings.push({ rule: r.id, why: r.why, samples: [...new Set(hits)].slice(0, 5), count: hits.length });
  }
  const dups = duplicates(t);
  if (dups.length) findings.push({ rule: 'duplicate', why: 'the same thing said twice', samples: dups.map((d) => `${d.sample} (x${d.times})`).slice(0, 5), count: dups.length });
  if (/\ball (?:clear|good|fine)\b/i.test(t) && !/\b(?:can'?t see|cannot see|not connected|not reporting|stopped reporting)\b/i.test(t)) {
    findings.push({ rule: 'bare_all_clear', why: 'an "all clear" that does not say what LUCID cannot see is a false comfort', samples: ['all clear'], count: 1 });
  }
  return { ok: findings.length === 0, surface, words: n, spoken_seconds: spoken, findings };
}

/** One owner-readable line per finding, for the harness report. */
function describe(result) {
  if (result.ok) return `PASS (${result.words} words, about ${result.spoken_seconds}s spoken)`;
  return [`FAIL (${result.words} words, about ${result.spoken_seconds}s spoken)`,
    ...result.findings.map((f) => `  - ${f.rule} x${f.count}: ${f.why}${f.samples.length ? ` [e.g. ${f.samples.slice(0, 3).join(' | ')}]` : ''}`)].join('\n');
}

module.exports = { lintBrief, describe, sentences, WORDS_MAX, VOICE_WORDS_MAX, SPOKEN_SECONDS_MAX, PATTERN_RULES };
