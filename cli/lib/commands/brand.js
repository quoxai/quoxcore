/**
 * Brand Canon commands (stream CO, P0; plugin `brandq`).
 *
 *   quox brand list [--all]                                             (--all includes archived brands)
 *   quox brand archive <brand> [--reason r]                             (soft, undoable; not the default brand)
 *   quox brand unarchive <brand> [--reason r]
 *   quox brand default <brand>                                          (move the org default brand; prints old -> new)
 *   quox brand rename <brand> <new name...>                             (display name only; the slug stays)
 *   quox brand delete <brand> --hard [--yes]                            (PERMANENT; archived brands only; asks y/N then your step-up PIN)
 *   quox brand new <name> [--slug s] [--domain d ...] [--default]
 *   quox brand show <brand> [--revision N] [--json]
 *   quox brand resolve <brand> [--audience a] [--channel c] [--json]
 *   quox brand rules <brand> [list] [--layer l]
 *   quox brand rules <brand> add --id ID --kind K --pattern P [--regex] [--severity hard|soft] --message M [--exempt code,cli] [--layer l]
 *   quox brand rules <brand> disable|enable <ruleId> [--layer l]
 *   quox brand rules <brand> why <ruleId>
 *   quox brand check <brand> <file|-> [--audience a] [--channel c] [--json]   (exit 1 on any hard fail)
 *   quox brand history <brand>
 *   quox brand ingest <brand> <url|file|-> [--accept] [--json]          (P1)
 *   quox brand gaps <brand> [--depth quick|fine-tune|deep] [--json]      (P1)
 *   quox brand discover <brand> [--depth quick|fine-tune|deep] [--rounds N]   (P1, needs a terminal)
 *   quox brand palette <brand> [--set "#hex:role,..."] [--json]          (P5a)
 *   quox brand palette-extract <brand> <file.png> [--accept] [--json]    (P5a, reads a local PNG)
 *   quox brand language <brand> [en-GB|en-US] [--source owner|suggested] [--json]   (P3b, spelling check)
 *
 * `<brand>` is a brand id or slug; the server resolves both. Everything is server-side,
 * org-scoped, revisioned and audited (services/auth/routes/brandCanon.js); the server
 * validates rules (kinds, regex compile, limits) and owns the licence check. The client
 * checks only what it can before a request so a typo never costs a round trip.
 *
 * Contract: docs/BRAND_CANON_P0_CONTRACT.md, docs/BRAND_CANON_P1_CONTRACT.md (discovery).
 * Endpoints: cli/lib/api/endpoints/brand.js.
 *
 * P1 design rule: ingest PROPOSES (the collector never writes the brand); this CLI writes kept
 * proposals and answers through the P0 PUT definition with the user's own token. Entries follow
 * the facet entry convention { value, source, confidence, confirmed, updated_at }; a confirmed
 * entry (or a plain P0 value) is never replaced by a guess.
 */

import chalk from 'chalk';
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { formatOutput } from '../core/output.js';
import { announce, announceFailure, announceOnFail } from '../core/announce.js';
import { resolveOrgId } from './helpers.js';
import { resolveEndpoint } from '../api/endpoints.js';
import { confirmInteractive, askTyped } from '../core/confirm.js';
import { QuoxUserError } from '../core/errors.js';
import { withStepUp } from '../core/stepUpPrompt.js';
import { decodePng, paletteFromPixels, suggestRoles, PALETTE_ROLES } from '../brand/paletteFromImage.js';

export const RULE_KINDS = ['ban_word', 'ban_pattern', 'replace', 'require', 'mechanic', 'claim_tier', 'channel_limit', 'judgement'];
export const SEVERITIES = ['hard', 'soft'];
// Same display name limit as brand create (services/auth/routes/brandCanonStore.js MAX_NAME).
export const MAX_BRAND_NAME = 120;
// CONTENT-OPS P3b: definition.language.spelling turns on the default.spelling check (server: brandCanon/spelling.js).
export const SPELLINGS = ['en-GB', 'en-US'];
const LANGUAGE_SOURCES = ['owner', 'suggested'];
const SPELLING_NAMES = { 'en-GB': 'British English', 'en-US': 'American English' };
const languageText = (l) => (l && l.spelling ? `${l.spelling} (${l.source || 'owner'})` : null);
const RULE_ACTIONS = ['list', 'add', 'disable', 'enable', 'why'];

const collect = (v, prev) => [...(prev || []), v];
const splitList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

/**
 * Map a layer name to the resolve query that makes that layer present in the effective canon.
 * `default` and `brand` are always present; `audience:<id>` / `channel:<id>` need their selector.
 */
export function layerQuery(layer) {
  if (layer === undefined || layer === null || layer === '' || layer === 'brand' || layer === 'default') return {};
  const m = /^(audience|channel):(.+)$/.exec(String(layer));
  if (!m) throw new Error(`--layer must be default, brand, audience:<id> or channel:<id> (got '${layer}')`);
  return { [m[1]]: m[2] };
}

/** A contract Rule from `rules add` options. Server re-validates; this rejects the obvious first. */
export function buildRule(o, now = new Date()) {
  if (!o.id || !String(o.id).trim()) throw new Error('--id is required');
  if (!RULE_KINDS.includes(o.kind)) throw new Error(`--kind must be one of ${RULE_KINDS.join(', ')} (got '${o.kind ?? ''}')`);
  if (o.pattern === undefined || o.pattern === '') throw new Error('--pattern is required');
  if (!o.message || !String(o.message).trim()) throw new Error('--message is required (plain words shown on a failure)');
  const severity = o.severity ?? 'hard';
  if (!SEVERITIES.includes(severity)) throw new Error(`--severity must be hard or soft (got '${severity}')`);
  const type = o.kind === 'judgement' ? 'judgement' : (o.regex ? 'regex' : 'literal');
  if (type === 'regex') {
    try { new RegExp(o.pattern); } catch (e) { throw new Error(`--pattern is not a valid regex: ${e.message}`); }
  }
  const rule = {
    id: String(o.id).trim(),
    kind: o.kind,
    match: { type, value: String(o.pattern) },
    severity,
    message: String(o.message),
  };
  const exemptions = splitList(o.exempt);
  if (exemptions.length) rule.exemptions = exemptions;
  rule.enabled = true;
  rule.origin = { date: now.toISOString().slice(0, 10), source: 'user' };
  return rule;
}

async function readText(source) {
  if (source === '-') {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    return Buffer.concat(chunks).toString('utf8');
  }
  try {
    return readFileSync(source, 'utf8');
  } catch (e) {
    throw new Error(`Cannot read ${source}: ${e.code || e.message}`);
  }
}

export const MAX_LOGO_BYTES = 10 * 1024 * 1024;

/** Read a local logo file for palette extraction (size checked first). */
function readLogo(file) {
  let size;
  try { size = statSync(file).size; } catch (e) { throw new Error(`Cannot read ${file}: ${e.code || e.message}`); }
  if (size > MAX_LOGO_BYTES) throw new Error(`${file} is ${size} bytes; the logo limit is 10 MB`);
  try { return readFileSync(file); } catch (e) { throw new Error(`Cannot read ${file}: ${e.code || e.message}`); }
}

const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);

function originLine(o) {
  if (!o || typeof o !== 'object') return '-';
  let s = [o.source, o.date].filter(Boolean).join(', ') || '-';
  if (o.quote) s += `  "${o.quote}"`;
  if (o.link) s += `  ${o.link}`;
  return s;
}

function definitionRules(def) {
  const out = [];
  for (const r of def?.rules || []) out.push({ ...r, layer: 'brand' });
  for (const kind of ['audiences', 'channels']) {
    const prefix = kind === 'audiences' ? 'audience' : 'channel';
    for (const [id, layer] of Object.entries(def?.layers?.[kind] || {})) {
      for (const r of layer?.rules || []) out.push({ ...r, layer: `${prefix}:${id}` });
    }
  }
  return out;
}

function ruleRows(rules) {
  return rules.map((r) => ({
    id: r.id,
    layer: r.layer || '-',
    kind: r.kind,
    severity: r.severity,
    match: r.match ? `${r.match.type}: ${r.match.value}` : '-',
    message: r.message || '',
  }));
}
const RULE_COLUMNS = ['id', 'layer', 'kind', 'severity', 'match', 'message'];
const RULE_HEADERS = ['Rule', 'Layer', 'Kind', 'Severity', 'Match', 'Message'];

// ── P1 discovery helpers (docs/BRAND_CANON_P1_CONTRACT.md) ─────────────────────

export const DEPTHS = ['quick', 'fine-tune', 'deep'];
export const MAX_INGEST_BYTES = 10 * 1024 * 1024;
const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
};
const BAR_WIDTH = 20;
const SKIP = '__skip__';
const OTHER = '__other__';

/** '#rrggbb' or '#rgb' (any case, surrounding space ok) to lowercase '#rrggbb'; anything else null. */
export function normaliseHex(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  let m = /^#([0-9a-f]{6})$/.exec(s);
  if (m) return `#${m[1]}`;
  m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (m) return `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`;
  return null;
}

/** A comma or space separated list of hex colours. */
export function parseHexList(text) {
  const parts = String(text ?? '').split(/[\s,]+/).filter(Boolean);
  const values = [];
  const bad = [];
  for (const p of parts) {
    const h = normaliseHex(p);
    if (h) values.push(h); else bad.push(p);
  }
  return { ok: values.length > 0 && bad.length === 0, values, bad };
}

/**
 * `--set "#hex:role,#hex:role"` to palette role entries { hex, role, source: 'answer' }.
 * Throws a plain-words Error on a bad colour, a missing or unknown role, or an empty list.
 */
export function parsePaletteSet(text) {
  const parts = String(text ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) throw new Error('--set needs at least one colour, e.g. --set "#0a84ff:primary,#ffffff:background"');
  return parts.map((part) => {
    const [rawHex, rawRole] = part.split(':').map((x) => (x ?? '').trim());
    const hex = normaliseHex(rawHex);
    if (!hex) throw new Error(`--set: '${rawHex}' is not a hex colour (use #rrggbb or #rgb)`);
    if (!rawRole) throw new Error(`--set: ${hex} needs a role, e.g. ${hex}:primary`);
    const role = rawRole.toLowerCase();
    if (!PALETTE_ROLES.includes(role)) throw new Error(`--set: unknown role '${rawRole}' (use ${PALETTE_ROLES.slice(0, -1).join(', ')} or ${PALETTE_ROLES[PALETTE_ROLES.length - 1]})`);
    return { hex, role, source: 'answer' };
  });
}

/** A stored palette item (plain hex or role entry) as { hex, role, name?, source? } for display. */
function paletteItem(item) {
  if (typeof item === 'string') return { hex: normaliseHex(item) || item, role: null };
  if (item && typeof item === 'object') {
    const out = { hex: normaliseHex(item.hex) || String(item.hex), role: item.role || null };
    if (item.name) out.name = item.name;
    if (item.source) out.source = item.source;
    return out;
  }
  return { hex: String(item), role: null };
}

function checkDepth(d) {
  if (d === undefined || d === null) return 'quick';
  if (!DEPTHS.includes(d)) throw new Error(`--depth must be one of ${DEPTHS.join(', ')} (got '${d}')`);
  return d;
}

const isEntry = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && Object.prototype.hasOwnProperty.call(v, 'value') && Object.prototype.hasOwnProperty.call(v, 'confirmed');
/** A confirmed entry, or a plain P0 value (set by a person before entries existed). */
const isConfirmedValue = (v) => (v === undefined || v === null ? false : (isEntry(v) ? v.confirmed === true : true));
const isGuess = (v) => isEntry(v) && v.confirmed !== true;

/**
 * Merge facet entries into a copy of a definition. A guess never replaces a confirmed entry
 * (or a plain P0 value); a confirmed entry replaces anything. `remove` drops guesses only.
 * @returns {{ definition: object, written: number, removed: number, skipped: Array<{facet,key,reason}> }}
 */
export function mergeFacetEntries(definition, entries, { remove = [] } = {}) {
  const def = structuredClone(definition || {});
  if (!def.facets || typeof def.facets !== 'object') def.facets = {};
  let written = 0;
  let removed = 0;
  const skipped = [];
  for (const { facet, key } of remove) {
    const f = def.facets[facet];
    if (f && typeof f === 'object' && isGuess(f[key])) { delete f[key]; removed++; }
  }
  for (const { facet, key, entry } of entries) {
    if (!def.facets[facet] || typeof def.facets[facet] !== 'object') def.facets[facet] = {};
    const f = def.facets[facet];
    if (entry.confirmed !== true && isConfirmedValue(f[key])) { skipped.push({ facet, key, reason: 'confirmed' }); continue; }
    f[key] = entry;
    written++;
  }
  return { definition: def, written, removed, skipped };
}

function makeEntry(value, { kind, ref, quote, confidence, confirmed, now = new Date().toISOString() }) {
  const source = { kind, ref };
  if (quote) source.quote = String(quote).slice(0, 280);
  return { value, source, confidence, confirmed, updated_at: now };
}

const fmtValue = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

/** Ingest proposals plus the deterministic visual findings as palette/fonts proposals. */
function proposalsFrom(data) {
  const out = (Array.isArray(data?.proposals) ? data.proposals : [])
    .filter((p) => p && typeof p.facet === 'string' && typeof p.key === 'string' && p.value !== undefined);
  const palette = (data?.visual?.palette || []).map(normaliseHex).filter(Boolean);
  if (palette.length) out.push({ facet: 'visual', key: 'palette', value: palette, confidence: 0.5, quote: null });
  const fonts = (data?.visual?.fonts || []).filter((f) => typeof f === 'string' && f.trim());
  if (fonts.length) out.push({ facet: 'visual', key: 'fonts', value: fonts, confidence: 0.5, quote: null });
  return out;
}

function groupByFacet(proposals) {
  const groups = new Map();
  proposals.forEach((p, i) => {
    if (!groups.has(p.facet)) groups.set(p.facet, []);
    groups.get(p.facet).push({ p, i });
  });
  return groups;
}

function swatch(hex) {
  try { return `${chalk.hex(hex)('██')} ${hex}`; } catch { return hex; }
}

function proposalLines(data, proposals) {
  const out = [];
  const src = data?.source || {};
  out.push(chalk.bold(`Proposals from ${src.ref || src.kind || 'source'}`) + chalk.dim(`  (${proposals.length}; guesses until you confirm them)`));
  for (const [facet, items] of groupByFacet(proposals)) {
    out.push(`  ${chalk.bold(facet)}`);
    for (const { p } of items) {
      const conf = typeof p.confidence === 'number' ? p.confidence.toFixed(1) : '-';
      out.push(`    ${p.key} = ${fmtValue(p.value)}  ${chalk.dim(conf)}${p.quote ? `  "${p.quote}"` : ''}`);
    }
  }
  if (!proposals.length) out.push('  none');
  const palette = (data?.visual?.palette || []).map(normaliseHex).filter(Boolean);
  if (palette.length) out.push(`  Palette: ${palette.map(swatch).join('  ')}`);
  if (data?.visual?.fonts?.length) out.push(`  Fonts:   ${data.visual.fonts.join(', ')}`);
  return out;
}

async function promptOne(question) {
  const { default: inquirer } = await import('inquirer');
  const ans = await inquirer.prompt([question]);
  return ans[question.name];
}

/** Per facet checkbox: which proposals to keep. */
async function chooseProposals(proposals) {
  const kept = [];
  for (const [facet, items] of groupByFacet(proposals)) {
    const picked = await promptOne({
      type: 'checkbox',
      name: 'keep',
      message: `Keep which ${facet} proposals (as guesses)?`,
      choices: items.map(({ p, i }) => ({
        name: `${p.key} = ${fmtValue(p.value)}  (${typeof p.confidence === 'number' ? p.confidence.toFixed(1) : '-'})`,
        value: i,
        checked: true,
      })),
    });
    for (const i of picked || []) kept.push(proposals[i]);
  }
  return kept;
}

/** Resolve `<url|file|->` to an ingest body. Files are read here and sent base64, capped at 10 MB. */
async function buildIngestInput(source) {
  if (/^https?:\/\//i.test(source)) return { body: { url: source }, kind: 'url', ref: source };
  if (source === '-') {
    const text = (await readText('-')).trim();
    if (!text) throw new Error('Nothing on stdin to ingest');
    return { body: { text }, kind: 'text', ref: 'stdin' };
  }
  let size;
  try { size = statSync(source).size; } catch (e) { throw new Error(`Cannot read ${source}: ${e.code || e.message}`); }
  const tooBig = (n) => new Error(`${source} is ${(n / 1048576).toFixed(1)} MB; the ingest limit is 10 MB`);
  if (size > MAX_INGEST_BYTES) throw tooBig(size);
  let buf;
  try { buf = readFileSync(source); } catch (e) { throw new Error(`Cannot read ${source}: ${e.code || e.message}`); }
  if (buf.length > MAX_INGEST_BYTES) throw tooBig(buf.length);
  const name = basename(source);
  const mime = MIME_BY_EXT[extname(name).toLowerCase()] || 'application/octet-stream';
  return { body: { file: { name, mime, base64: buf.toString('base64') } }, kind: 'doc', ref: name };
}

function bar(percent) {
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  const n = Math.round((p / 100) * BAR_WIDTH);
  return `[${'#'.repeat(n)}${'-'.repeat(BAR_WIDTH - n)}]`;
}

function coverageLines(cov, { next = true } = {}) {
  const out = [];
  out.push(chalk.bold(`Coverage (${cov?.depth || '?'}): ${Math.round(Number(cov?.overall) || 0)}%`));
  const facets = Object.entries(cov?.facets || {});
  const width = Math.max(0, ...facets.map(([f]) => f.length));
  for (const [facet, c] of facets) {
    const pct = Math.round(Number(c?.percent) || 0);
    out.push(`  ${facet.padEnd(width)}  ${bar(pct)} ${String(pct).padStart(3)}%  known ${c?.known ?? 0}  guessed ${c?.guessed ?? 0}  missing ${c?.missing ?? 0}`);
  }
  if (!facets.length) out.push('  no facets');
  if (next) {
    const qs = Array.isArray(cov?.next) ? cov.next : [];
    out.push(chalk.bold('Next questions:'));
    qs.forEach((q, i) => out.push(`  ${i + 1}. ${q.prompt}  ${chalk.dim(`(${q.id}, ${q.control}${q.reason ? `; ${q.reason}` : ''})`)}`));
    if (!qs.length) out.push('  none');
  }
  return out;
}

const optionChoices = (opts) => (opts || []).map((o) => (o && typeof o === 'object'
  ? { name: String(o.label ?? o.value), value: o.value }
  : { name: String(o), value: o }));

/** Rank the picked values, best first; keep at most `top`. */
async function rankPicks(picked, top = 5) {
  const remaining = [...picked];
  const ranked = [];
  while (remaining.length && ranked.length < top) {
    if (remaining.length === 1) { ranked.push(remaining.shift()); break; }
    const v = await promptOne({
      type: 'list',
      name: 'rank',
      message: `Which matters most${ranked.length ? ' of the rest' : ''}? (${ranked.length + 1} of ${Math.min(top, picked.length)})`,
      choices: optionChoices(remaining),
    });
    ranked.push(v);
    remaining.splice(remaining.indexOf(v), 1);
  }
  return ranked;
}

const TIERS_FOR_DEPTH = { quick: ['quick'], 'fine-tune': ['quick', 'fine-tune'], deep: ['quick', 'fine-tune', 'deep'] };
const PERSONA_FALLBACK_FIELDS = 6;

/** The sub-fields of a structured item to ask at a depth: by field tier, else the first 6. `name` is asked first, always. */
export function structuredFields(item, depth) {
  const fields = (Array.isArray(item?.fields) ? item.fields : []).filter((f) => f && f.key && f.key !== 'name');
  if (fields.some((f) => f.tier)) {
    const tiers = TIERS_FOR_DEPTH[depth] || TIERS_FOR_DEPTH.quick;
    return fields.filter((f) => tiers.includes(f.tier));
  }
  return fields.slice(0, PERSONA_FALLBACK_FIELDS);
}

/**
 * A structured bank item (5a.personas): name a persona, then ask its sub-fields for the depth; repeat until a
 * blank name. Returns the array of persona objects (existing ones kept, a re-used name updates that one).
 */
async function askStructured({ item, depth, lists, current, suggestions }) {
  const personas = (Array.isArray(current) ? current : []).filter((x) => x && typeof x === 'object').map((x) => ({ ...x }));
  if (personas.length) console.log(`  Already described: ${personas.map((x) => x.name || '?').join(', ')}`);
  const fields = structuredFields(item, depth);
  for (;;) {
    const name = String(await promptOne({
      type: 'input',
      name: 'persona',
      message: `${item.prompt}\n  Name a customer type (a nickname; blank when done):`,
    }) ?? '').trim();
    if (!name) break;
    const idx = personas.findIndex((x) => String(x.name || '').toLowerCase() === name.toLowerCase());
    const persona = idx >= 0 ? personas[idx] : { name };
    for (const f of fields) {
      const options = Array.isArray(f.options) && f.options.length ? f.options : (lists?.[f.options_ref] || []);
      const v = await askControl({
        control: f.control || 'text',
        prompt: `${name}: ${f.prompt}`,
        options,
        maxPicks: f.max_picks,
        current: persona[f.key],
        suggestions,
      });
      if (v !== undefined) persona[f.key] = v;
    }
    if (idx < 0) personas.push(persona);
  }
  return personas.length ? personas : undefined;
}

/** Ask one bank question with its control; returns the value, or undefined to skip. */
async function askControl({ control, prompt, options, maxPicks, current, suggestions }) {
  const currentStr = typeof current === 'string' ? current : undefined;
  // A pick with nothing to pick from (no bank list, no suggestions) would leave an
  // empty checkbox that inquirer refuses; ask in the user's own words instead.
  if (['pick', 'archetype', 'multi-pick', 'ranked', 'value-grid'].includes(control) && !optionChoices(options).length) {
    const multi = !['pick', 'archetype'].includes(control);
    const cur = Array.isArray(current) ? current.filter((x) => typeof x === 'string').join(', ') : currentStr;
    const v = String(await promptOne({
      type: 'input', name: 'answer',
      message: `${prompt}${multi ? ' (comma separated, blank to skip)' : ' (blank to skip)'}`,
      ...(cur ? { default: cur } : {}),
    }) ?? '').trim();
    if (!multi) return v || undefined;
    const list = [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))];
    const limit = control === 'multi-pick' && maxPicks ? maxPicks : null;
    return list.length ? (limit ? list.slice(0, limit) : list) : undefined;
  }
  switch (control) {
    case 'pick':
    case 'archetype': {
      const v = await promptOne({
        type: 'list', name: 'answer', message: prompt,
        choices: [...optionChoices(options), { name: '(type my own)', value: OTHER }, { name: '(skip)', value: SKIP }],
        ...(current !== undefined ? { default: current } : {}),
      });
      if (v === SKIP) return undefined;
      if (v === OTHER) {
        const t = String(await promptOne({ type: 'input', name: 'answer', message: `${prompt} (your words)` }) ?? '').trim();
        return t || undefined;
      }
      return v;
    }
    case 'multi-pick':
    case 'ranked':
    case 'value-grid': {
      const limit = control === 'multi-pick' && maxPicks ? maxPicks : null;
      const picked = await promptOne({
        type: 'checkbox', name: 'answer',
        message: `${prompt}${limit ? ` (up to ${limit})` : ''}`,
        choices: optionChoices(options),
        ...(limit ? { validate: (a) => (a.length <= limit ? true : `Pick at most ${limit}`) } : {}),
      });
      if (!Array.isArray(picked) || !picked.length) return undefined;
      if (control === 'multi-pick') return limit ? picked.slice(0, limit) : picked;
      return rankPicks(picked, control === 'value-grid' ? 5 : (maxPicks || picked.length));
    }
    case 'confirm':
      return promptOne({ type: 'confirm', name: 'answer', message: prompt, default: current === true });
    case 'colour': {
      const def = normaliseHex(currentStr) || suggestions.palette[0];
      const v = await promptOne({
        type: 'input', name: 'answer',
        message: `${prompt} (hex, e.g. #1a2b3c${suggestions.palette.length ? `; detected ${suggestions.palette.join(' ')}` : ''})`,
        ...(def ? { default: def } : {}),
        validate: (a) => (String(a ?? '').trim() === '' || normaliseHex(a) ? true : 'Enter a hex colour like #1a2b3c or #abc'),
      });
      return normaliseHex(v) || undefined;
    }
    case 'hex-list': {
      const cur = Array.isArray(current) ? current.map((c) => normaliseHex(typeof c === 'string' ? c : c?.hex)).filter(Boolean) : [];
      const def = (cur.length ? cur : suggestions.palette).join(', ');
      const v = await promptOne({
        type: 'input', name: 'answer',
        message: `${prompt} (hex colours, comma separated${suggestions.palette.length ? `; detected ${suggestions.palette.join(' ')}` : ''})`,
        ...(def ? { default: def } : {}),
        validate: (a) => {
          if (String(a ?? '').trim() === '') return true;
          const r = parseHexList(a);
          return r.ok ? true : `Not a hex colour: ${r.bad.join(', ')} (use #rrggbb or #rgb)`;
        },
      });
      const r = parseHexList(v);
      return r.ok ? r.values : undefined;
    }
    case 'font': {
      const fonts = [...new Set([...(Array.isArray(current) ? current : (currentStr ? [currentStr] : [])), ...suggestions.fonts])];
      let picked = [];
      if (fonts.length) {
        picked = await promptOne({ type: 'checkbox', name: 'answer', message: `${prompt} (detected fonts)`, choices: fonts.map((f) => ({ name: f, value: f, checked: true })) }) || [];
      }
      const extra = String(await promptOne({ type: 'input', name: 'answer', message: `${fonts.length ? 'Any other fonts' : prompt} (comma separated, blank for none)` }) ?? '');
      const all = [...picked, ...extra.split(',').map((x) => x.trim()).filter(Boolean)];
      return all.length ? [...new Set(all)] : undefined;
    }
    case 'text':
    default: {
      const v = String(await promptOne({ type: 'input', name: 'answer', message: prompt, ...(currentStr ? { default: currentStr } : {}) }) ?? '').trim();
      return v || undefined;
    }
  }
}

export function registerBrandCommands(program, ctx) {
  const { client, auth } = ctx;
  const isJson = (opts) => Boolean(opts?.json) || Boolean(program.opts().json) || program.opts().output === 'json';
  const printJson = (data) => console.log(JSON.stringify(data, null, 2));

  async function resolveEffective(orgId, ref, query) {
    const ep = resolveEndpoint('brand.resolve', { orgId, brand: ref });
    return client.get(ep.path, { service: ep.service, query });
  }

  // A not-found brand names the org's real slugs, so a caller (a person, or chat) retries with one instead of guessing.
  async function unknownBrandError(orgId, ref, cause) {
    let brands;
    try {
      const ep = resolveEndpoint('brand.list', { orgId });
      const listed = await client.get(ep.path, { service: ep.service });
      brands = Array.isArray(listed?.brands) ? listed.brands : null;
    } catch { brands = null; }
    if (!brands) return cause;
    if (!brands.length) {
      return new QuoxUserError(`No brand '${ref}' in this org, and the org has no brands yet.`, { next: 'quox brand new <name>', status: 404, exitCode: 5, code: 'brand_not_found' });
    }
    const slugs = brands.map((x) => x.slug).filter(Boolean);
    const shown = slugs.slice(0, 10).join(', ') + (slugs.length > 10 ? ` (+${slugs.length - 10} more, quox brand list)` : '');
    return new QuoxUserError(`No brand '${ref}' in this org. Its brands are: ${shown}.`, { next: `quox brand show ${slugs[0]}`, status: 404, exitCode: 5, code: 'brand_not_found' });
  }

  const brand = program
    .command('brand')
    .description('BrandQ: the org brand profile (facets, rules, layers); check copy against it');

  // ── brand list ──────────────────────────────────────────────────────────────
  brand
    .command('list')
    .description('List the org brands (* = org default; --all includes archived brands)')
    .option('--all', 'include archived brands, marked (archived)')
    .action(async (options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('brand.list', { orgId });
      const data = await client.get(ep.path, { service: ep.service, ...(options?.all ? { query: { include_archived: '1' } } : {}) });
      if (isJson()) { printJson(data); return; }
      const brands = Array.isArray(data?.brands) ? data.brands : [];
      formatOutput({
        rows: brands.map((b) => ({
          slug: b.slug + (b.is_default ? ' *' : '') + (b.archived ? ' (archived)' : ''),
          name: b.name,
          rev: String(b.current_revision ?? '-'),
          domains: (b.domains || []).join(', ') || '-',
          updated: b.updated_at || '-',
          id: b.id,
        })),
        columns: ['slug', 'name', 'rev', 'domains', 'updated', 'id'],
        headers: ['Slug', 'Name', 'Rev', 'Domains', 'Updated', 'ID'],
      }, { format: program.opts().output, emptyMessage: 'No brands. Create one with: quox brand new <name>' });
    });

  // ── brand new ───────────────────────────────────────────────────────────────
  brand
    .command('new <name>')
    .description('Create a brand (revision 1, empty definition); the org\'s first brand becomes its default')
    .option('--slug <slug>', 'URL-safe short name (server derives one from the name if omitted)')
    .option('--domain <domain>', 'a domain this brand speaks for (repeatable)', collect)
    .option('--default', 'make this the org default brand')
    .action(announceOnFail('quox', (name) => `brand new ${name}`, async (name, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const body = { name };
      if (options.slug) body.slug = options.slug;
      if (options.domain?.length) body.domains = options.domain;
      if (options.default) body.is_default = true;
      const ep = resolveEndpoint('brand.create', { orgId });
      const data = await client.post(ep.path, { service: ep.service, body });
      const b = data?.brand || data;
      if (isJson()) { printJson(data); return; }
      console.log(`${b?.name ?? name} (${b?.slug ?? '-'})  ${b?.id ?? ''}`);
      announce('quox', `brand new ${b?.slug || name}`, { result: `created · revision ${b?.current_revision ?? 1}` });
    }));

  // ── brand show ──────────────────────────────────────────────────────────────
  brand
    .command('show <brand>')
    .description('Show a brand (id or slug): revision, digest, domains, facets and rules by layer')
    .option('--revision <n>', 'show a historical revision instead of the current one')
    .option('--json', 'print the API body')
    .action(async (ref, options) => {
      auth.requireAuth();
      let rev;
      if (options.revision !== undefined) {
        rev = Number(options.revision);
        if (!Number.isInteger(rev) || rev < 1) throw new Error(`--revision must be a positive integer (got '${options.revision}')`);
      }
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('brand.get', { orgId, brand: ref });
      let data;
      try {
        data = await client.get(ep.path, { service: ep.service, ...(rev ? { query: { revision: rev } } : {}) });
      } catch (err) {
        if (err?.status !== 404 || rev) throw err;
        throw await unknownBrandError(orgId, ref, err);
      }
      if (isJson(options)) { printJson(data); return; }

      const b = data?.brand || {};
      const def = data?.definition || {};
      const shown = data?.revision ?? b.current_revision;
      const out = [];
      out.push(chalk.bold(`${b.name} (${b.slug})`) + chalk.dim(`  ${b.id}`) + (b.is_default ? '  org default' : ''));
      out.push('');
      out.push(`Revision:  ${shown}${shown !== b.current_revision ? ` (historical; current is ${b.current_revision})` : ' (current)'}`);
      out.push(`Digest:    ${data?.digest || '-'}`);
      out.push(`Domains:   ${(b.domains || []).join(', ') || 'none'}`);
      out.push(`Language:  ${languageText(def.language) || 'not set'}`);
      const facets = Object.entries(def.facets || {}).filter(([, v]) => v && Object.keys(v).length).map(([k]) => k);
      out.push(`Facets:    ${facets.join(', ') || 'none set'}`);
      out.push(`Disabled defaults: ${(def.defaults?.disabled || []).join(', ') || 'none'}`);
      const rules = definitionRules(def);
      out.push('');
      out.push(chalk.bold(`Rules (${rules.length}, plus the built-in default pack):`));
      for (const r of rules) out.push(`  ${r.id}  [${r.layer}]  ${r.kind} ${r.severity}${r.enabled === false ? ' (off)' : ''}  ${r.message || ''}`);
      if (!rules.length) out.push('  none');
      for (const kind of ['audiences', 'channels']) {
        const prefix = kind === 'audiences' ? 'audience' : 'channel';
        for (const [id, layer] of Object.entries(def.layers?.[kind] || {})) {
          if (layer?.disable?.length) out.push(`  ${prefix}:${id} disables: ${layer.disable.join(', ')}`);
        }
      }
      out.push('');
      out.push(chalk.dim('Effective brand profile for an audience or channel: quox brand resolve ' + (b.slug || ref)));
      console.log(out.join('\n'));
    });

  // ── brand resolve ───────────────────────────────────────────────────────────
  brand
    .command('resolve <brand>')
    .description('Show the effective brand profile: default pack, brand, then audience and channel layers')
    .option('--audience <id>', 'apply this audience layer')
    .option('--channel <id>', 'apply this channel layer')
    .option('--json', 'print the API body')
    .action(async (ref, options) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const query = {};
      if (options.audience) query.audience = options.audience;
      if (options.channel) query.channel = options.channel;
      const eff = await resolveEffective(orgId, ref, query);
      if (isJson(options)) { printJson(eff); return; }

      const out = [];
      out.push(chalk.bold('Facets:'));
      const sources = eff?.facetSources || {};
      let any = false;
      for (const [facet, vals] of Object.entries(eff?.facets || {})) {
        for (const [k, v] of Object.entries(vals || {})) {
          any = true;
          out.push(`  ${facet}.${k} = ${typeof v === 'string' ? v : JSON.stringify(v)}  (${sources[facet]?.[k] || '-'})`);
        }
      }
      if (!any) out.push('  none set');
      console.log(out.join('\n'));
      const rules = Array.isArray(eff?.rules) ? eff.rules : [];
      console.log(chalk.bold(`Rules (${rules.length}):`));
      formatOutput({ rows: ruleRows(rules), columns: RULE_COLUMNS, headers: RULE_HEADERS }, { format: program.opts().output, emptyMessage: 'No rules.' });
      const disabled = Array.isArray(eff?.disabled) ? eff.disabled : [];
      if (disabled.length) {
        console.log(chalk.bold('Disabled:'));
        console.log(disabled.map((d) => `  ${d.id} (disabled at ${d.layer})`).join('\n'));
      }
    });

  // ── brand rules ─────────────────────────────────────────────────────────────
  brand
    .command('rules <brand> [action] [ruleId]')
    .description('Brand rules: list (default) | add | disable <ruleId> | enable <ruleId> | why <ruleId>')
    .option('--layer <layer>', 'brand (default), audience:<id> or channel:<id>; list filters by it')
    .option('--id <id>', 'add: rule id, unique in the brand')
    .option('--kind <kind>', `add: ${RULE_KINDS.join('|')}`)
    .option('--pattern <pattern>', 'add: the literal, regex or judgement text to match')
    .option('--regex', 'add: treat --pattern as a regex (default literal)')
    .option('--severity <severity>', 'add: hard (fails a check) or soft (warns); default hard')
    .option('--message <message>', 'add: plain words shown on a failure')
    .option('--exempt <list>', 'add: comma list of exemptions (code, cli, quote)')
    .action(async (ref, action = 'list', ruleId, options) => {
      if (!RULE_ACTIONS.includes(action)) throw new Error(`Unknown rules action '${action}'. Use one of: ${RULE_ACTIONS.join(', ')}`);
      auth.requireAuth();
      const layerQ = layerQuery(options.layer);

      if (action === 'list') {
        const orgId = resolveOrgId(auth, program);
        const eff = await resolveEffective(orgId, ref, layerQ);
        let rules = Array.isArray(eff?.rules) ? eff.rules : [];
        if (options.layer) rules = rules.filter((r) => r.layer === options.layer);
        if (isJson(options)) { printJson(options.layer ? { ...eff, rules } : eff); return; }
        formatOutput({ rows: ruleRows(rules), columns: RULE_COLUMNS, headers: RULE_HEADERS }, { format: program.opts().output, emptyMessage: 'No rules.' });
        return;
      }

      if (action === 'why') {
        if (!ruleId) throw new Error('rules why needs a rule id: quox brand rules <brand> why <ruleId>');
        const orgId = resolveOrgId(auth, program);
        const eff = await resolveEffective(orgId, ref, layerQ);
        const rule = (eff?.rules || []).find((r) => r.id === ruleId);
        if (isJson(options)) { printJson({ rule: rule || null, disabled: (eff?.disabled || []).filter((d) => d.id === ruleId) }); return; }
        if (rule) {
          console.log([
            chalk.bold(rule.id),
            `Layer:    ${rule.layer || '-'}`,
            `Kind:     ${rule.kind} ${rule.severity}`,
            `Match:    ${rule.match ? `${rule.match.type}: ${rule.match.value}` : '-'}`,
            `Origin:   ${originLine(rule.origin)}`,
            `Message:  ${rule.message || '-'}`,
          ].join('\n'));
          return;
        }
        const off = (eff?.disabled || []).find((d) => d.id === ruleId);
        if (off) { console.log(`${ruleId} is disabled at layer ${off.layer}`); return; }
        throw new Error(`No rule '${ruleId}' in the effective brand profile of '${ref}'${options.layer ? ` at ${options.layer}` : ''}`);
      }

      if (action === 'add') {
        const rule = buildRule(options);
        const orgId = resolveOrgId(auth, program);
        const body = { rule };
        if (options.layer) body.layer = options.layer;
        await write('brand.rules.add', orgId, ref, undefined, body, `brand rules ${ref} add ${rule.id}`);
        return;
      }

      // disable | enable
      if (!ruleId) throw new Error(`rules ${action} needs a rule id: quox brand rules <brand> ${action} <ruleId>`);
      const orgId = resolveOrgId(auth, program);
      const body = options.layer ? { layer: options.layer } : {};
      await write(`brand.rules.${action}`, orgId, ref, ruleId, body, `brand rules ${ref} ${action} ${ruleId}`);

      async function write(name, org, brandRef, rid, payload, verb) {
        try {
          const ep = resolveEndpoint(name, { orgId: org, brand: brandRef, ruleId: rid });
          const data = await client.post(ep.path, { service: ep.service, body: payload });
          if (isJson(options)) { printJson(data); return; }
          const revision = data?.revision ?? data?.brand?.current_revision;
          console.log(`${verb.replace(/^brand rules \S+ /, '')}: revision ${revision ?? '?'}${data?.digest ? `  digest ${data.digest}` : ''}`);
          announce('quox', verb, { result: `revision ${revision ?? '?'}` });
        } catch (err) {
          announceFailure('quox', verb, err);
          throw err;
        }
      }
    });

  // ── brand check ─────────────────────────────────────────────────────────────
  brand
    .command('check <brand> <file>')
    .description('Check a file (or - for stdin) against the effective brand profile; exit 1 on any hard fail')
    .option('--audience <id>', 'apply this audience layer')
    .option('--channel <id>', 'apply this channel layer')
    .option('--json', 'print the API body')
    .action(async (ref, file, options) => {
      auth.requireAuth();
      const text = await readText(file);
      const orgId = resolveOrgId(auth, program);
      const body = { text };
      if (options.audience) body.audience = options.audience;
      if (options.channel) body.channel = options.channel;
      const ep = resolveEndpoint('brand.check', { orgId, brand: ref });
      const data = await client.post(ep.path, { service: ep.service, body });
      const hard = count(data?.hardFails);
      const failed = data?.pass === false || hard > 0;
      if (failed) process.exitCode = 1;
      if (isJson(options)) { printJson(data); return; }

      const results = Array.isArray(data?.results) ? data.results : [];
      const fails = results.filter((r) => r.status === 'fail');
      const notEval = results.filter((r) => r.status === 'not_evaluated').length;
      const out = [];
      out.push(`${failed ? chalk.red('FAIL') : chalk.green('PASS')}  ${hard} hard, ${count(data?.softFails)} soft, ${notEval} not evaluated  ${chalk.dim(`(${data?.brand_id || ref} rev ${data?.revision ?? '?'}${data?.digest ? ` ${data.digest}` : ''})`)}`);
      for (const r of fails) {
        const at = (r.matches || []).map((m) => `@${m.index} "${m.text}"${m.suggestion ? ` -> ${m.suggestion}` : ''}`).join(', ');
        out.push(`  ${r.severity === 'hard' ? 'hard' : 'soft'}  ${r.ruleId}  [${r.layer}]  ${r.message || ''}${at ? `  ${at}` : ''}`);
      }
      console.log(out.join('\n'));
    });

  // ── brand history ───────────────────────────────────────────────────────────
  brand
    .command('history <brand>')
    .description('List a brand\'s revisions (append-only) with digest and reason')
    .action(async (ref) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('brand.history', { orgId, brand: ref });
      const data = await client.get(ep.path, { service: ep.service });
      if (isJson()) { printJson(data); return; }
      const revs = Array.isArray(data?.revisions) ? data.revisions : [];
      formatOutput({
        rows: revs.map((r) => ({
          rev: String(r.revision),
          created: r.created_at || '-',
          by: r.created_by || '-',
          reason: r.change_reason || '-',
          digest: r.digest || '-',
        })),
        columns: ['rev', 'created', 'by', 'reason', 'digest'],
        headers: ['Rev', 'Created', 'By', 'Reason', 'Digest'],
      }, { format: program.opts().output, emptyMessage: 'No revisions.' });
    });

  // ── brand archive / unarchive (soft, undoable) ────────────────────────────────
  for (const [verb, desc] of [
    ['archive', 'Archive a brand (soft, undoable): hidden from list, cannot be drafted or checked against; show and history still work. The org default brand cannot be archived.'],
    ['unarchive', 'Bring an archived brand back (it returns as a non-default brand)'],
  ]) {
    brand
      .command(`${verb} <brand>`)
      .description(desc)
      .option('--reason <text>', 'why, recorded in the evidence trail')
      .action(announceOnFail('quox', (ref) => `brand ${verb} ${ref}`, async (ref, options) => {
        auth.requireAuth();
        const orgId = resolveOrgId(auth, program);
        const ep = resolveEndpoint(`brand.${verb}`, { orgId, brand: ref });
        const body = options.reason ? { reason: options.reason } : {};
        const data = await client.post(ep.path, { service: ep.service, body });
        if (isJson()) { printJson(data); return; }
        const b = data?.brand || {};
        const slug = b.slug || ref;
        if (verb === 'archive') {
          console.log(`${b.name ?? slug} (${slug}) archived${b.archived_at ? ` at ${b.archived_at}` : ''}. Undo with: quox brand unarchive ${slug}`);
        } else {
          console.log(`${b.name ?? slug} (${slug}) unarchived; it is live again (not the default).`);
        }
        announce('quox', `brand ${verb} ${slug}`, { result: verb === 'archive' ? 'archived' : 'unarchived' });
      }));
  }

  // ── brand default (move the org default brand) ───────────────────────────────
  brand
    .command('default <brand>')
    .description('Make this brand the org default (the old default stays a normal brand, so it can then be archived). An archived brand cannot be the default.')
    .action(announceOnFail('quox', (ref) => `brand default ${ref}`, async (ref) => {
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('brand.default', { orgId, brand: ref });
      const data = await client.post(ep.path, { service: ep.service, body: {} });
      if (isJson()) { printJson(data); return; }
      const slug = data?.brand?.slug || ref;
      if (data?.changed === false) {
        console.log(`${slug} is already the default brand; nothing changed.`);
        announce('quox', `brand default ${slug}`, { result: 'unchanged' });
        return;
      }
      const old = data?.previous_default?.slug || '(none)';
      console.log(`Default brand: ${old} -> ${slug}`);
      announce('quox', `brand default ${slug}`, { result: `${old} -> ${slug}` });
    }));

  // ── brand rename (display name only) ─────────────────────────────────────────
  brand
    .command('rename <brand> <name...>')
    .description('Rename a brand: changes its display name only. The slug stays, so rules, drafts and history still point at it. The name must not already be used by another live brand.')
    .action(announceOnFail('quox', (ref) => `brand rename ${ref}`, async (ref, words) => {
      auth.requireAuth();
      const name = (Array.isArray(words) ? words.join(' ') : String(words ?? '')).trim();
      if (!name) throw new QuoxUserError('The new brand name is empty.', { next: 'quox brand rename <brand> <new name>' });
      if (name.length > MAX_BRAND_NAME) throw new QuoxUserError(`A brand name can be at most ${MAX_BRAND_NAME} characters (got ${name.length}).`);
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('brand.rename', { orgId, brand: ref });
      const data = await client.post(ep.path, { service: ep.service, body: { name } });
      if (isJson()) { printJson(data); return; }
      const b = data?.brand || {};
      const slug = b.slug || ref;
      if (data?.changed === false) {
        console.log(`${slug} is already called ${b.name ?? name}; nothing changed.`);
        announce('quox', `brand rename ${slug}`, { result: 'unchanged' });
        return;
      }
      const old = data?.previous_name ?? '(unknown)';
      console.log(`Renamed: ${old} -> ${b.name ?? name} (slug ${slug} unchanged)`);
      announce('quox', `brand rename ${slug}`, { result: `${old} -> ${b.name ?? name}` });
    }));

  // ── brand delete --hard (PERMANENT) ──────────────────────────────────────────
  brand
    .command('delete <brand>')
    .description('PERMANENTLY delete an archived brand with all its revisions and rules (cannot be undone). Needs --hard, a y/N (or --yes) and your step-up PIN. To retire a brand without losing it, use: quox brand archive <brand>')
    .option('--hard', 'confirm you mean a permanent delete, not an archive')
    .option('--yes', 'skip the y/N (the step-up PIN is still asked)')
    .action(async (ref, options) => {
      auth.requireAuth();
      if (!options.hard) {
        throw new QuoxUserError(`quox brand delete is permanent, so it needs --hard. Nothing was deleted.`, {
          next: `to retire ${ref} and keep its history (undoable), run: quox brand archive ${ref}. To delete an archived brand for good, run: quox brand delete ${ref} --hard`,
          exitCode: 2, code: 'hard_required',
        });
      }
      if (!(options.yes || (program.opts && program.opts().yes))) {
        const ok = await confirmInteractive(`Permanently delete brand ${ref}, every revision and every rule? This cannot be undone.`, { flag: '--yes', purpose: 'confirm' });
        if (!ok) { console.log('Cancelled. Nothing was deleted.'); return; }
      }
      const orgId = resolveOrgId(auth, program);
      const ep = resolveEndpoint('brand.delete', { orgId, brand: ref });
      let data;
      try {
        data = await withStepUp(
          (headers) => client.delete(ep.path, { service: ep.service, headers }),
          { client, orgId, scope: 'override', io: ctx.stepUpIO, what: 'Permanently deleting a brand' },
        );
      } catch (err) {
        announceFailure('quox', `brand delete ${ref}`, err);
        throw err;
      }
      if (isJson()) { printJson(data); return; }
      const b = data?.brand || {};
      const slug = b.slug || ref;
      console.log(`${b.name ?? slug} (${slug}) permanently deleted: ${data?.revisions_removed ?? 0} revision(s) and ${data?.rules_removed ?? 0} rule(s) removed. Recorded in the audit log.`);
      announce('quox', `brand delete ${slug}`, { result: `deleted · ${data?.revisions_removed ?? 0} revision(s)` });
    });

  // ── brand language (P3b: spelling) ───────────────────────────────────────────
  brand
    .command('language <brand> [spelling]')
    .description(`Show the brand language, or set its spelling (${SPELLINGS.join('|')}); a set spelling turns on the default.spelling check (switch it off with: rules <brand> disable default.spelling)`)
    .option('--source <source>', `who chose it: ${LANGUAGE_SOURCES.join('|')} (default owner)`)
    .option('--json', 'print JSON')
    .action(async (ref, spelling, options) => {
      const json = isJson(options);
      const verb = `brand language ${ref}`;
      if (spelling !== undefined && !SPELLINGS.includes(spelling)) {
        throw new QuoxUserError(`Spelling must be ${SPELLINGS.join(' or ')} (got '${spelling}')`);
      }
      const source = options.source ?? 'owner';
      if (!LANGUAGE_SOURCES.includes(source)) throw new QuoxUserError(`--source must be ${LANGUAGE_SOURCES.join(' or ')} (got '${source}')`);
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const def = await loadDefinition(orgId, ref);
      const current = def?.language && def.language.spelling ? def.language : null;

      if (spelling === undefined) {
        if (json) { printJson({ language: current }); return; }
        if (!current) {
          console.log(`No language set for ${ref}, so no spelling check runs. Set one: quox brand language ${ref} en-GB`);
          return;
        }
        console.log(`Language: ${languageText(current)}  ${SPELLING_NAMES[current.spelling] || ''} spelling, checked by default.spelling`);
        return;
      }

      const next = { spelling, source };
      if (current && current.spelling === spelling && (current.source || 'owner') === source) {
        if (json) printJson({ language: current, revision: null });
        else console.log(`${ref} is already ${languageText(current)}; nothing changed.`);
        return;
      }
      const ep = resolveEndpoint('brand.definition', { orgId, brand: ref });
      try {
        const data = await client.put(ep.path, { service: ep.service, body: { definition: { ...def, language: next }, change_reason: `language ${languageText(next)}` } });
        const revision = data?.revision ?? data?.brand?.current_revision;
        if (json) { printJson({ language: next, revision: revision ?? null, digest: data?.digest ?? null }); return; }
        console.log(`Language: ${languageText(next)}: revision ${revision ?? '?'}${data?.digest ? `  digest ${data.digest}` : ''}`);
        announce('quox', verb, { result: `${spelling} · revision ${revision ?? '?'}` });
      } catch (err) {
        if (!json) announceFailure('quox', verb, err);
        throw err;
      }
    });

  // ── P1: discovery (docs/BRAND_CANON_P1_CONTRACT.md) ─────────────────────────
  async function loadDefinition(orgId, ref) {
    const ep = resolveEndpoint('brand.get', { orgId, brand: ref });
    const data = await client.get(ep.path, { service: ep.service });
    return data?.definition || {};
  }

  async function getCoverage(orgId, ref, depth) {
    const ep = resolveEndpoint('brand.coverage', { orgId, brand: ref });
    return client.get(ep.path, { service: ep.service, query: { depth } });
  }

  async function runIngest(orgId, ref, body) {
    const ep = resolveEndpoint('brand.ingest', {});
    return client.post(ep.path, { service: ep.service, body: { ...body, brand: ref } });
  }

  /**
   * Read the current definition, merge entries (a confirmed entry is never replaced by a guess),
   * PUT it with a change reason. Returns the PUT body plus what was skipped, or null if nothing changed.
   */
  async function writeEntries(orgId, ref, entries, changeReason, { remove = [], quiet = false, verb: verbOverride } = {}) {
    const current = await loadDefinition(orgId, ref);
    const merged = mergeFacetEntries(current, entries, { remove });
    if (!quiet) {
      for (const s of merged.skipped) console.log(`  kept ${s.facet}.${s.key}: a confirmed answer is already set, the guess was not written`);
    }
    if (!merged.written && !merged.removed) {
      if (!quiet) console.log('Nothing new to write; the brand is unchanged.');
      return { revision: null, skipped: merged.skipped };
    }
    const ep = resolveEndpoint('brand.definition', { orgId, brand: ref });
    const verb = verbOverride || `brand ${changeReason.startsWith('ingest') ? 'ingest' : 'discover'} ${ref}`;
    try {
      const data = await client.put(ep.path, { service: ep.service, body: { definition: merged.definition, change_reason: changeReason } });
      const revision = data?.revision ?? data?.brand?.current_revision;
      if (!quiet) {
        console.log(`Wrote ${merged.written} entr${merged.written === 1 ? 'y' : 'ies'}${merged.removed ? `, removed ${merged.removed} guess${merged.removed === 1 ? '' : 'es'}` : ''}: revision ${revision ?? '?'}${data?.digest ? `  digest ${data.digest}` : ''}`);
        announce('quox', verb, { result: `revision ${revision ?? '?'}` });
      }
      return { ...data, skipped: merged.skipped };
    } catch (err) {
      if (!quiet) announceFailure('quox', verb, err);
      throw err;
    }
  }

  const guessEntries = (proposals, kind, ref) => proposals.map((p) => ({
    facet: p.facet,
    key: p.key,
    entry: makeEntry(p.value, { kind, ref, quote: p.quote, confidence: typeof p.confidence === 'number' ? p.confidence : 0.5, confirmed: false }),
  }));

  // ── brand ingest ────────────────────────────────────────────────────────────
  brand
    .command('ingest <brand> <source>')
    .description('Propose brand facts from a url, a file (pdf, docx, xlsx, html, csv, text) or - for stdin; keep the ones you want as guesses')
    .option('--accept', 'keep every proposal (as guesses) without asking')
    .option('--json', 'print the ingest body (and the write, with --accept)')
    .action(async (ref, source, options) => {
      auth.requireAuth();
      const input = await buildIngestInput(source);
      const orgId = resolveOrgId(auth, program);
      const data = await runIngest(orgId, ref, input.body);
      const proposals = proposalsFrom(data);
      const json = isJson(options);
      if (json && !options.accept) { printJson(data); return; }
      if (!json) console.log(proposalLines(data, proposals).join('\n'));

      let kept;
      if (options.accept) kept = proposals;
      else if (!process.stdin.isTTY) {
        console.log(`No terminal to choose here. Re-run with --accept to keep every proposal as a guess: quox brand ingest ${ref} ${source} --accept`);
        return;
      } else kept = await chooseProposals(proposals);

      if (!kept.length) {
        if (json) printJson({ ingest: data, written: null });
        else console.log('Nothing kept; the brand is unchanged.');
        return;
      }
      const written = await writeEntries(orgId, ref, guessEntries(kept, input.kind, input.ref), `ingest ${input.ref}`, { quiet: json });
      if (json) printJson({ ingest: data, written });
    });

  // ── brand gaps ──────────────────────────────────────────────────────────────
  brand
    .command('gaps <brand>')
    .description('Coverage map: per facet known / guessed / missing, overall %, and the next 3 questions')
    .option('--depth <depth>', `${DEPTHS.join('|')} (default quick)`)
    .option('--json', 'print the API body')
    .action(async (ref, options) => {
      const depth = checkDepth(options.depth);
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const cov = await getCoverage(orgId, ref, depth);
      if (isJson(options)) { printJson(cov); return; }
      console.log(coverageLines(cov).join('\n'));
    });

  // ── brand palette (P5a) ─────────────────────────────────────────────────────
  // `palette <brand>` (show, --set) reads no local file; `palette-extract` is the only leaf that does.
  brand
    .command('palette <brand>')
    .description('Show the brand palette with roles, or set it (--set "#hex:role,..."); propose one from a logo with: palette-extract')
    .option('--set <list>', `write the palette: "#hex:role,#hex:role" (roles: ${PALETTE_ROLES.join(', ')})`)
    .option('--json', 'print JSON')
    .action(async (ref, options) => {
      const json = isJson(options);
      const verb = `brand palette ${ref}`;

      if (options.set !== undefined) {
        const value = parsePaletteSet(options.set);
        auth.requireAuth();
        const orgId = resolveOrgId(auth, program);
        const entry = makeEntry(value, { kind: 'answer', ref: 'palette', confidence: 1, confirmed: true });
        const written = await writeEntries(orgId, ref, [{ facet: 'visual', key: 'palette', entry }], 'palette set', { quiet: json, verb });
        if (json) printJson({ palette: value, written });
        return;
      }

      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const def = await loadDefinition(orgId, ref);
      const stored = def?.facets?.visual?.palette;
      const entryShape = isEntry(stored);
      const list = entryShape ? stored.value : stored;
      const palette = Array.isArray(list) ? list.map(paletteItem) : [];
      const confirmed = stored === undefined ? null : (entryShape ? stored.confirmed === true : true);
      if (json) {
        printJson({ palette, confirmed, ...(entryShape ? { source: stored.source, updated_at: stored.updated_at ?? null } : {}), ...(stored !== undefined && !Array.isArray(list) ? { raw: stored } : {}) });
        return;
      }
      if (stored === undefined || (!palette.length && Array.isArray(list))) {
        console.log(`No palette yet. Propose one from your logo: quox brand palette-extract ${ref} <logo.png>`);
        return;
      }
      if (!Array.isArray(list)) { console.log(`Palette: ${fmtValue(list)}`); return; }
      const state = confirmed ? 'confirmed' : 'guess, not confirmed yet';
      console.log(chalk.bold(`Palette for ${ref}`) + chalk.dim(`  (${palette.length}; ${state}${entryShape && stored.source?.ref ? `, from ${stored.source.ref}` : ''})`));
      for (const p of palette) {
        console.log(`  ${swatch(p.hex)}  ${(p.role || 'no role').padEnd(10)}${p.name ? `  ${p.name}` : ''}${p.source ? chalk.dim(`  ${p.source}`) : ''}`);
      }
    });

  brand
    .command('palette-extract <brand> <file>')
    .description('Propose a palette from a local PNG logo: dominant colours by pixel share with suggested roles (deterministic, no model call)')
    .option('--accept', 'keep every proposal (as a guess) without asking')
    .option('--json', 'print JSON')
    .action(async (ref, file, options) => {
      const json = isJson(options);
      const verb = `brand palette-extract ${ref}`;
      const name = basename(file);
      const proposals = suggestRoles(paletteFromPixels(decodePng(readLogo(file))))
        .map((c) => ({ hex: c.hex, role: c.role, share: Number(c.share.toFixed(4)), pixels: c.pixels }));
      const source = { kind: 'doc', ref: name };
      if (json && !options.accept) { printJson({ source, proposals }); return; }
      if (!json) {
        console.log(chalk.bold(`Palette proposals from ${name}`) + chalk.dim(`  (${proposals.length}; by pixel share, roles are suggestions)`));
        for (const p of proposals) console.log(`  ${swatch(p.hex)}  ${String(Math.round(p.share * 100)).padStart(3)}%  ${p.role}`);
        if (!proposals.length) console.log('  none: the image has no visible pixels');
      }
      if (!proposals.length) return;
      const item = (p, role) => ({ hex: p.hex, role, source: `logo:${name}` });

      let entry;
      if (options.accept) {
        entry = makeEntry(proposals.map((p) => item(p, p.role)), { kind: 'doc', ref: name, confidence: 0.6, confirmed: false });
      } else if (!process.stdin.isTTY) {
        console.log(`No terminal to choose here. Re-run with --accept to keep these as a guess, or set roles yourself: quox brand palette ${ref} --set "${proposals.map((p) => `${p.hex}:${p.role}`).join(',')}"`);
        return;
      } else {
        const kept = [];
        for (const p of proposals) {
          const role = await promptOne({
            type: 'list', name: 'answer',
            message: `${swatch(p.hex)} (${Math.round(p.share * 100)}% of the logo): which role?`,
            choices: [...PALETTE_ROLES.map((r) => ({ name: r, value: r })), { name: '(skip this colour)', value: SKIP }],
            default: p.role,
          });
          if (role !== SKIP) kept.push(item(p, role));
        }
        if (!kept.length) { console.log('Nothing kept; the brand is unchanged.'); return; }
        entry = makeEntry(kept, { kind: 'doc', ref: name, confidence: 1, confirmed: true });
      }
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const written = await writeEntries(orgId, ref, [{ facet: 'visual', key: 'palette', entry }], `palette from ${name}`, { quiet: json, verb });
      if (json) printJson({ source, proposals, written });
    });

  // ── brand discover ──────────────────────────────────────────────────────────
  brand
    .command('discover <brand>')
    .description('Interactive brand discovery: your own words first, then the next questions, round by round (needs a terminal)')
    .option('--depth <depth>', `${DEPTHS.join('|')} (default quick)`)
    .option('--rounds <n>', 'stop after this many question rounds')
    .action(async (ref, options) => {
      let depth = checkDepth(options.depth);
      let maxRounds = Infinity;
      if (options.rounds !== undefined) {
        maxRounds = Number(options.rounds);
        if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error(`--rounds must be a positive integer (got '${options.rounds}')`);
      }
      if (!process.stdin.isTTY) {
        throw new QuoxUserError('quox brand discover asks questions, and there is no terminal to answer them here.', {
          next: `Use quox brand gaps ${ref} to see what is missing, and quox brand ingest ${ref} <url|file> --accept to add guesses.`,
          exitCode: 2,
          code: 'no_terminal',
        });
      }
      auth.requireAuth();
      const orgId = resolveOrgId(auth, program);
      const bankEp = resolveEndpoint('brand.bank', { orgId });
      const bankData = await client.get(bankEp.path, { service: bankEp.service });
      const bank = bankData?.bank || bankData || {};
      // The shipped bank keys its questions `items`; `questions` is accepted too.
      const bankQs = Array.isArray(bank.items) ? bank.items : (Array.isArray(bank.questions) ? bank.questions : []);
      const byId = new Map(bankQs.map((x) => [x.id, x]));
      const suggestions = { palette: [], fonts: [] };
      const addSuggestions = (data) => {
        for (const h of (data?.visual?.palette || []).map(normaliseHex).filter(Boolean)) if (!suggestions.palette.includes(h)) suggestions.palette.push(h);
        for (const f of data?.visual?.fonts || []) if (typeof f === 'string' && !suggestions.fonts.includes(f)) suggestions.fonts.push(f);
      };

      // 1. Own words first: ingest {text}, keep what is right as guesses.
      const own = await askTyped('Tell me about the brand in your own words (blank to skip):');
      if (own && own.trim()) {
        const data = await runIngest(orgId, ref, { text: own.trim() });
        addSuggestions(data);
        const proposals = proposalsFrom(data);
        console.log(proposalLines(data, proposals).join('\n'));
        const kept = proposals.length ? await chooseProposals(proposals) : [];
        if (kept.length) await writeEntries(orgId, ref, guessEntries(kept, 'text', 'text'), 'ingest text');
      }

      let cov = await getCoverage(orgId, ref, depth);
      console.log(coverageLines(cov, { next: false }).join('\n'));
      let round = 0;
      for (;;) {
        const next = Array.isArray(cov?.next) ? cov.next : [];
        if ((Number(cov?.overall) || 0) >= 100) {
          if (depth === 'quick') {
            console.log('Quick coverage is complete: the brand is usable now.');
            if (round < maxRounds && await confirmInteractive('Quick coverage is complete. Fine tune with more questions?', { purpose: 'fine tune' })) {
              depth = 'fine-tune';
              cov = await getCoverage(orgId, ref, depth);
              console.log(coverageLines(cov, { next: false }).join('\n'));
              continue;
            }
          } else {
            console.log(`${depth} coverage is complete.`);
          }
          break;
        }
        if (!next.length) { console.log('No more questions can be asked yet; see quox brand gaps for what is missing.'); break; }
        if (round >= maxRounds) break;
        round++;

        const def = await loadDefinition(orgId, ref);
        const entries = [];
        const remove = [];
        const now = new Date().toISOString();
        try {
          for (const item of next.slice(0, 3)) {
            const bq = byId.get(item.id) || {};
            const facet = item.facet || bq.facet;
            const key = item.key || bq.key;
            if (!facet || !key) { console.log(`  skipped ${item.id}: not in the question bank`); continue; }
            const prompt = item.prompt || bq.prompt || item.id;
            const control = item.control || bq.control || 'text';
            const opts = Array.isArray(item.options) && item.options.length ? item.options : (bank.lists?.[bq.options_ref] || []);
            const existing = def?.facets?.[facet]?.[key];
            const ask = (current) => (bq.structured && Array.isArray(bq.fields)
              ? askStructured({ item: { ...bq, prompt }, depth, lists: bank.lists, current, suggestions })
              : askControl({ control, prompt, options: opts, maxPicks: item.max_picks || bq.max_picks, current, suggestions }));
            let value;
            if (isGuess(existing)) {
              const verdict = await promptOne({
                type: 'list',
                name: 'guess',
                message: `${prompt}\n  Current guess: ${fmtValue(existing.value)}. Is that right?`,
                choices: [{ name: 'yes, confirm it', value: 'yes' }, { name: 'no, drop the guess', value: 'no' }, { name: 'edit it', value: 'edit' }],
              });
              if (verdict === 'no') { remove.push({ facet, key }); continue; }
              value = verdict === 'yes' ? existing.value : await ask(existing.value);
            } else {
              value = await ask(isEntry(existing) ? existing.value : existing);
            }
            if (value === undefined) continue;
            entries.push({ facet, key, entry: makeEntry(value, { kind: 'answer', ref: item.id, confidence: 1, confirmed: true, now }) });
          }
        } catch (err) {
          // Ctrl-C or any failure mid-round: keep what was already answered, then leave.
          if (entries.length || remove.length) await writeEntries(orgId, ref, entries, `discover round ${round}`, { remove });
          throw err;
        }
        if (entries.length || remove.length) await writeEntries(orgId, ref, entries, `discover round ${round}`, { remove });

        cov = await getCoverage(orgId, ref, depth);
        console.log(coverageLines(cov, { next: false }).join('\n'));
        if ((Number(cov?.overall) || 0) >= 100) continue;
        if (round >= maxRounds) break;
        if (!await confirmInteractive('Keep going with the next questions?', { purpose: 'continue' })) break;
      }
      console.log(chalk.dim(`See the map any time: quox brand gaps ${ref} --depth ${depth}`));
    });
}
