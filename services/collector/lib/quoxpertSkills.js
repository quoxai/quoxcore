'use strict';
/**
 * QUOXPERT-CHAT: read-only lookup over the vendored quoxpert skills (config/quoxpert/, refreshed by
 * scripts/sync-quoxpert-skills.mjs from the canonical quox-skills). A Claude Code session loads these
 * skills to learn the exact `quox` verbs per domain; chat agents reach the same text through
 * quox_command_lookup. Static files, no org data, no network.
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'config', 'quoxpert');
const MAX_CHARS = 7000;
const SECTION_CHARS = 2500;
const MAX_SECTIONS = 3;

let _idx = null;
const _sections = new Map();
function loadIndex() {
  if (_idx) return _idx;
  try { _idx = JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8')); } catch { _idx = { domains: [] }; }
  if (!Array.isArray(_idx.domains)) _idx.domains = [];
  return _idx;
}
function listDomains() { return loadIndex().domains; }
function readDomain(domain) {
  if (!listDomains().some((d) => d.domain === domain)) return null;
  try { return fs.readFileSync(path.join(DIR, `${domain}.md`), 'utf8'); } catch { return null; }
}
function sectionsOf(domain) {
  if (_sections.has(domain)) return _sections.get(domain);
  const text = readDomain(domain) || '';
  const out = [];
  let cur = { heading: '(intro)', lines: [] };
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^```/.test(line)) fence = !fence;
    if (!fence && /^#{1,3}\s/.test(line)) { out.push(cur); cur = { heading: line.replace(/^#+\s*/, '').trim(), lines: [] }; }
    cur.lines.push(line);
  }
  out.push(cur);
  const secs = out.map((s) => ({ heading: s.heading, text: s.lines.join('\n').trim() })).filter((s) => s.text.length > 20);
  _sections.set(domain, secs);
  return secs;
}

const STOP = new Set(('a an the and or but if then so to of in on at by for with from as is are was were be it its this that i me my we our you your '
  + 'what which who how when where why can could would should will do does did please just also there here about into up out only one get give show tell ok '
  + 'yes no not quox command commands cli tui terminal using use want need like let').split(/\s+/));
function tokens(q) {
  return [...new Set(String(q || '').toLowerCase().split(/[^a-z0-9-]+/).filter((w) => w.length > 2 && !STOP.has(w)).map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w)))];
}
function countIn(hay, w) { let n = 0, i = 0; while ((i = hay.indexOf(w, i)) !== -1 && n < 5) { n++; i += w.length; } return n; }

/** Best matching sections across every domain (or one), highest score first. */
function searchSections(query, opts = {}) {
  const toks = tokens(query);
  if (!toks.length) return [];
  const scored = [];
  for (const d of listDomains()) {
    if (opts.domain && d.domain !== opts.domain) continue;
    for (const s of sectionsOf(d.domain)) {
      const hay = s.text.toLowerCase(), head = s.heading.toLowerCase();
      let score = 0, matched = 0;
      for (const w of toks) {
        const c = countIn(hay, w), h = head.includes(w) ? 1 : 0;
        if (c || h) { matched++; score += Math.min(c, 3) + h * 3; }
      }
      const need = toks.length === 1 ? 1 : 2;
      if (matched >= need && matched / toks.length >= 0.5) scored.push({ domain: d.domain, heading: s.heading, text: s.text.slice(0, SECTION_CHARS), score: score + matched * 2 });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const out = [];
  let used = 0;
  for (const s of scored) {
    if (out.length >= (opts.max || MAX_SECTIONS) || used + s.text.length > MAX_CHARS) break;
    used += s.text.length;
    out.push({ domain: s.domain, heading: s.heading, text: s.text });
  }
  return out;
}

/** A whole domain skill, bounded: the head of the skill plus the sections that best fit `query`. */
function domainBody(domain, query) {
  const meta = listDomains().find((d) => d.domain === domain);
  const full = meta ? readDomain(domain) : null;
  if (!meta || full == null) return null;
  if (full.length <= MAX_CHARS) return { domain, skill: meta.skill, text: full };
  const secs = sectionsOf(domain);
  const picked = query ? searchSections(query, { domain, max: 4 }) : [];
  const head = secs.slice(0, 2).map((s) => s.text).join('\n\n').slice(0, 2500);
  const body = [head, ...picked.map((p) => `## ${p.heading}\n${p.text}`)].join('\n\n').slice(0, MAX_CHARS);
  return { domain, skill: meta.skill, text: body, truncated: true, sections: secs.map((s) => s.heading).slice(0, 60), note: 'Long skill: showing its head and the sections that best fit the query. Call again with a more specific query for other sections.' };
}

/** One line for every prompt: the domains an agent can look up. */
function indexLine() {
  const names = listDomains().map((d) => d.domain);
  return `Quoxpert domains (the exact quox verbs per area): ${names.join(', ')}.`;
}

module.exports = { listDomains, searchSections, domainBody, indexLine, tokens, MAX_CHARS };
