#!/usr/bin/env node
/**
 * QUOXPERT-CHAT: vendor the canonical quoxpert skills into config/quoxpert/ so chat agents
 * can look them up the way a Claude Code session loads them.
 * Usage: node scripts/sync-quoxpert-skills.mjs [skills-dir] [--out <dir>]
 *   skills-dir defaults to ~/.claude/skills (the canonical quox-skills checkout); it is only
 *   read here, never at runtime.
 * Owner-estate skills are skipped (they describe the owner's own machines, not a customer's).
 * LAN IPs and known real hostnames are redacted; a secret-shaped string FAILS the sync.
 * ALLOWLIST (privacy): only recipe structure survives: headings, fenced code, tables and list items.
 * Narrative paragraphs, "why" / incident / history sections, and any line carrying a date, "owner",
 * an absolute home path, a session name or an incident word are dropped. A denylist of patterns
 * would keep missing stories; the shape of the content is what is allowed.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const oi = args.indexOf('--out');
const out = resolve(oi >= 0 ? args[oi + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'quoxpert'));
const pos = args.filter((a, i) => !a.startsWith('--') && i !== oi + 1);
const src = resolve(pos[0] || join(homedir(), '.claude', 'skills'));

const ESTATE_SKILLS = new Set(['quoxpert-dev-servers', 'quoxpert-hyperion', 'quoxpert-devsuite']);
const LAN_RE = /\b(?:192\.168|10\.0)\.\d{1,3}\.\d{1,3}\b/g;
const HOST_RE = /\b(?:pve0\d|bastion-01|dev-host-01|customer-01|host-0\d|backup-01|spamfilter-db02)\b/g;
const SECRET_RE = /sk-[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{20,}|Bearer [A-Za-z0-9._-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY|gh[pous]_[A-Za-z0-9]{30,}|xox[bap]-[A-Za-z0-9-]{10,}/;

const MON = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*';
const DROP_LINE = new RegExp(`20\\d\\d-\\d\\d-\\d\\d|/home/|~/|\\bowner(?:'s|s)?\\b|why this rule|incident|post-?mortem|\\b(?:QUOXON|VULCAN|SEER(?:-TERMINAL)?|HYPERION|WORKER\\d|SITE-CLI|Adam)\\b|\\b\\d{1,2} ${MON}\\b|\\b${MON} \\d{1,2}\\b|session[- ]named`, 'i');
const DROP_SECTION = /\b(?:why|incident|history|lessons?|post-?mortem|background|origin|changelog|provenance|born)\b/i;
export function recipeOnly(body) {
  const out = [];
  let fence = false, skipLevel = 0, skipItem = false;
  for (const line of body.split('\n')) {
    if (/^\s*```/.test(line)) { fence = !fence; if (!skipLevel) out.push(line); continue; }
    if (fence) { if (!skipLevel && !DROP_LINE.test(line)) out.push(line); continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const lvl = h[1].length;
      if (skipLevel && lvl <= skipLevel) skipLevel = 0;
      if (!skipLevel && DROP_SECTION.test(h[2])) { skipLevel = lvl; continue; }
      if (!skipLevel && !DROP_LINE.test(line)) out.push(line);
      skipItem = false;
      continue;
    }
    if (skipLevel) continue;
    if (/^\s*$/.test(line)) { out.push(''); skipItem = false; continue; }
    if (/^\s*(?:[-*]|\d+[.)])\s/.test(line)) { skipItem = DROP_LINE.test(line); if (!skipItem) out.push(line); continue; }
    if (/^\s{2,}\S/.test(line) && out.length && out[out.length - 1] !== '') { if (skipItem || DROP_LINE.test(line)) { continue; } out.push(line); continue; }
    if (/^\s*\|/.test(line)) { if (!DROP_LINE.test(line)) out.push(line); continue; }
    // plain narrative paragraph line: not recipe structure, not allowed
  }
  // drop headings left with no content, and collapse blank runs
  const res = [];
  for (let i = 0; i < out.length; i++) {
    if (/^#{1,6}\s/.test(out[i])) {
      let j = i + 1; while (j < out.length && out[j] === '') j++;
      if (j >= out.length || /^#{1,6}\s/.test(out[j])) continue;
    }
    if (out[i] === '' && (res.length === 0 || res[res.length - 1] === '')) continue;
    res.push(out[i]);
  }
  return res.join('\n') + '\n';
}

function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { desc: '', body: text };
  const lines = m[1].split('\n');
  let desc = '';
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i >= 0) {
    desc = lines[i].replace(/^description:\s*/, '');
    for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) desc += ' ' + lines[j].trim();
    desc = desc.replace(/^["']|["']$/g, '').replace(/\s+/g, ' ').trim();
  }
  return { desc, body: text.slice(m[0].length) };
}

const dirs = readdirSync(src, { withFileTypes: true })
  .filter((d) => d.isDirectory() && /^quoxpert(-|$)/.test(d.name) && !ESTATE_SKILLS.has(d.name) && existsSync(join(src, d.name, 'SKILL.md')))
  .map((d) => d.name).sort();
if (!dirs.length) { console.error(`no quoxpert skills under ${src}`); process.exit(1); }

const domains = [];
const files = new Map();
for (const name of dirs) {
  const raw = readFileSync(join(src, name, 'SKILL.md'), 'utf8');
  const { desc, body } = frontmatter(raw);
  const redacted = body.replace(LAN_RE, '<lan-ip>').replace(HOST_RE, '<host>');
  if (SECRET_RE.test(redacted)) { console.error(`secret-shaped string in ${name}; refusing to vendor`); process.exit(1); }
  const domain = name === 'quoxpert' ? 'routing' : name.replace(/^quoxpert-/, '');
  const clean = recipeOnly(redacted);
  files.set(`${domain}.md`, clean);
  domains.push({ domain, skill: name, description: desc.replace(LAN_RE, '<lan-ip>').replace(HOST_RE, '<host>').slice(0, 400), bytes: clean.length });
}
let sha = 'unknown';
try { sha = execFileSync('git', ['-C', src, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a git checkout */ }
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const [f, t] of files) writeFileSync(join(out, f), t);
writeFileSync(join(out, 'index.json'), JSON.stringify({ source: 'quox-skills (~/.claude/skills quoxpert-*)', commit: sha, domains }, null, 2) + '\n');
console.log(`vendored ${domains.length} quoxpert skills (${sha.slice(0, 12)}) into ${out}`);
