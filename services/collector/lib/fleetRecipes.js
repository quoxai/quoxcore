'use strict';

/**
 * Fleet recipe library (BASTION-JANUS P3, owner "go fleet recipe library" 2026-11-10).
 *
 * A recipe is an org-scoped, saved list of exact shell lines plus a risk tier. Running one is
 * NOT a new enforcement path: lib/fleetRecipeRoutes.js hands the rendered command to the
 * collector's own POST /api/v1/tools/execute handler as an ssh_exec call, so the same
 * read allowlist, standing grants, HITL card bound to host + command, step-up PIN rules,
 * toolResume, tool_approvals row and AEE receipts apply. This module only stores,
 * validates and renders; it never decides whether anything may run.
 *
 *   - Rows live in aee.db (table fleet_recipes, org_id first, every query filtered by org_id).
 *     aee.db is already in the backup manifest as a whole (scripts/backup-quox.sh
 *     collector_aee_db), so no new backup component is needed.
 *   - Built-in starter recipes are a JSON file in the repo (config/fleetRecipesBuiltin.json),
 *     merged at read time, never written into org rows, never removable or shadowable.
 *   - Params are named {{placeholders}} whose values must match a FIXED per-kind regex
 *     (no shell metacharacters, no leading dash, no traversal). A recipe can never supply
 *     its own regex, so a param is never free shell.
 *   - A detached recipe runs as a named transient systemd unit (systemd-run --collect) so the
 *     Bastion 60 s exec cap cannot kill it; its log is the unit's journal, and the follow-up
 *     read (journalctl -u <unit>) is already on the shared fleet read allowlist.
 */

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const NAME_RE = /^[a-z0-9-]{2,48}$/;
const RISKS = new Set(['read', 'change', 'destructive']);
const MAX_COMMANDS = 40;
const MAX_LINE = 2000; // a line must be UNDER this many chars
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 1000;
const MAX_PARAMS = 10;
const PARAM_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;
// Fixed value shapes. None admits a shell metacharacter, whitespace or a leading dash.
const PARAM_KINDS = Object.freeze({
  word: /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/,
  int: /^[0-9]{1,9}$/,
  pkg: /^[a-z0-9][a-z0-9+.-]{0,99}$/,
  host: /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/,
  path: /^\/?[A-Za-z0-9_][A-Za-z0-9_./-]{0,254}$/,
});
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

let _db = null;
let _emit = () => {};

function ensure(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_recipes (
      org_id        TEXT NOT NULL,
      recipe_id     TEXT NOT NULL PRIMARY KEY,
      name          TEXT NOT NULL,
      title         TEXT NOT NULL,
      description   TEXT NOT NULL DEFAULT '',
      risk          TEXT NOT NULL,
      commands_json TEXT NOT NULL,
      detached      INTEGER NOT NULL DEFAULT 0,
      params_json   TEXT NOT NULL DEFAULT '[]',
      created_by    TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      UNIQUE (org_id, name)
    );
  `);
  _db = db;
}

function requireDb() {
  if (!_db) throw new Error('fleetRecipes.ensure(db) must be called before use');
  return _db;
}

function requireOrg(orgId) {
  if (typeof orgId !== 'string' || !orgId) throw new Error('fleet recipes need an org_id');
  return orgId;
}

function setEmitter(fn) { _emit = typeof fn === 'function' ? fn : () => {}; }

function commandsDigest(commands) {
  return crypto.createHash('sha256').update(JSON.stringify(commands)).digest('hex');
}

function emit(intent, orgId, actor, payload) {
  try {
    _emit({
      type: 'event',
      from: actor ? `human.${actor}` : 'system.collector',
      to: 'system.fleet',
      intent,
      corr: payload.recipe_id || payload.name,
      payload: { orgId, org_id: orgId, ...payload },
    });
  } catch { /* evidence never blocks */ }
}

// ── validation ──────────────────────────────────────────────────────────────

function placeholdersIn(line) {
  const out = [];
  for (const m of String(line).matchAll(PLACEHOLDER_RE)) out.push(m[1]);
  return out;
}

function validateParams(params) {
  if (params === undefined || params === null) return { ok: [] };
  if (!Array.isArray(params)) return { error: 'params must be an array of { name, kind }' };
  if (params.length > MAX_PARAMS) return { error: `at most ${MAX_PARAMS} params` };
  const seen = new Set();
  const out = [];
  for (const p of params) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'each param must be an object { name, kind }' };
    if (p.pattern !== undefined || p.regex !== undefined) return { error: 'a param may not carry its own pattern; pick a kind: ' + Object.keys(PARAM_KINDS).join(', ') };
    if (typeof p.name !== 'string' || !PARAM_NAME_RE.test(p.name)) return { error: `bad param name ${JSON.stringify(p.name)}: lower-case letters, digits and _ (max 32)` };
    if (seen.has(p.name)) return { error: `duplicate param ${p.name}` };
    if (!Object.prototype.hasOwnProperty.call(PARAM_KINDS, p.kind)) return { error: `param ${p.name}: kind must be one of ${Object.keys(PARAM_KINDS).join(', ')}` };
    if (p.description !== undefined && (typeof p.description !== 'string' || p.description.length > 200 || CONTROL_RE.test(p.description))) {
      return { error: `param ${p.name}: description must be plain text under 200 chars` };
    }
    seen.add(p.name);
    out.push({ name: p.name, kind: p.kind, ...(p.description ? { description: p.description } : {}) });
  }
  return { ok: out };
}

/** Validate a recipe body. Returns { ok: normalised } or { error }. Never throws. */
function validateRecipe(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (typeof b.name !== 'string' || !NAME_RE.test(b.name)) {
    return { error: 'name must be 2-48 chars of lower-case letters, digits and - ([a-z0-9-]{2,48})' };
  }
  if (typeof b.risk !== 'string' || !RISKS.has(b.risk)) return { error: "risk is required: 'read', 'change' or 'destructive'" };
  const title = b.title === undefined || b.title === null || b.title === '' ? b.name : b.title;
  if (typeof title !== 'string' || title.length > MAX_TITLE || CONTROL_RE.test(title)) return { error: `title must be plain text up to ${MAX_TITLE} chars` };
  const description = b.description === undefined || b.description === null ? '' : b.description;
  if (typeof description !== 'string' || description.length > MAX_DESCRIPTION || /[\u0000\r]/.test(description)) {
    return { error: `description must be text up to ${MAX_DESCRIPTION} chars` };
  }
  if (!Array.isArray(b.commands) || b.commands.length < 1 || b.commands.length > MAX_COMMANDS) {
    return { error: `commands must be an array of 1-${MAX_COMMANDS} shell lines` };
  }
  for (let i = 0; i < b.commands.length; i++) {
    const c = b.commands[i];
    const at = `commands[${i}]`;
    if (typeof c !== 'string') return { error: `${at} must be a string` };
    if (/[\n\r]/.test(c)) return { error: `${at} contains a newline; give each line as its own entry` };
    if (c.includes('\u0000')) return { error: `${at} contains a NUL byte` };
    if (!c.trim()) return { error: `${at} is empty` };
    if (c.length >= MAX_LINE) return { error: `${at} must be under ${MAX_LINE} chars` };
  }
  if (b.detached !== undefined && b.detached !== null && typeof b.detached !== 'boolean') return { error: 'detached must be true or false' };
  const p = validateParams(b.params);
  if (p.error) return { error: p.error };
  const declared = new Set(p.ok.map((x) => x.name));
  const used = new Set();
  for (const c of b.commands) {
    for (const ph of placeholdersIn(c)) {
      if (!declared.has(ph)) return { error: `placeholder {{${ph}}} is not a declared param` };
      used.add(ph);
    }
  }
  for (const d of declared) if (!used.has(d)) return { error: `param ${d} is declared but never used in commands` };
  return {
    ok: {
      name: b.name,
      title,
      description,
      risk: b.risk,
      commands: b.commands.slice(),
      detached: b.detached === true,
      params: p.ok,
    },
  };
}

// ── built-ins ───────────────────────────────────────────────────────────────

function deepFreeze(o) {
  if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
  return o;
}

function loadBuiltins() {
  const file = path.join(__dirname, '..', 'config', 'fleetRecipesBuiltin.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = [];
  for (const r of raw.recipes || []) {
    const v = validateRecipe(r);
    // A broken built-in is a repo bug: fail loudly at load rather than ship a recipe nobody validated.
    if (v.error) throw new Error(`built-in fleet recipe ${JSON.stringify(r && r.name)} is invalid: ${v.error}`);
    out.push({ ...v.ok, recipe_id: `builtin:${v.ok.name}`, org_id: null, builtin: true, created_by: 'quox', created_at: null, updated_at: null });
  }
  return deepFreeze(out);
}

const BUILTIN_RECIPES = loadBuiltins();
const BUILTIN_BY_NAME = new Map(BUILTIN_RECIPES.map((r) => [r.name, r]));

function copyOf(r) { return r ? JSON.parse(JSON.stringify(r)) : r; }

// ── store ───────────────────────────────────────────────────────────────────

function rowToRecipe(row) {
  if (!row) return null;
  return {
    recipe_id: row.recipe_id,
    org_id: row.org_id,
    name: row.name,
    title: row.title,
    description: row.description,
    risk: row.risk,
    commands: JSON.parse(row.commands_json),
    detached: row.detached === 1,
    params: JSON.parse(row.params_json),
    builtin: false,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Built-ins plus this org's own recipes, sorted by name. */
function listRecipes(orgId) {
  requireOrg(orgId);
  const rows = requireDb().prepare('SELECT * FROM fleet_recipes WHERE org_id = ? ORDER BY name').all(orgId).map(rowToRecipe);
  return [...BUILTIN_RECIPES.map(copyOf), ...rows].sort((a, b) => a.name.localeCompare(b.name));
}

/** One recipe by name: a built-in, or this org's own row. Never another org's. */
function getRecipe(orgId, name) {
  requireOrg(orgId);
  if (typeof name !== 'string' || !NAME_RE.test(name)) return null;
  if (BUILTIN_BY_NAME.has(name)) return copyOf(BUILTIN_BY_NAME.get(name));
  return rowToRecipe(requireDb().prepare('SELECT * FROM fleet_recipes WHERE org_id = ? AND name = ?').get(orgId, name));
}

/** Add a validated recipe. Returns { recipe } or { error: 'name_reserved' | 'recipe_exists' }. */
function addRecipe(orgId, recipe, actor) {
  requireOrg(orgId);
  if (!recipe || typeof recipe !== 'object') throw new Error('addRecipe needs a validated recipe');
  if (BUILTIN_BY_NAME.has(recipe.name)) return { error: 'name_reserved' };
  const db = requireDb();
  if (db.prepare('SELECT 1 FROM fleet_recipes WHERE org_id = ? AND name = ?').get(orgId, recipe.name)) return { error: 'recipe_exists' };
  const now = Date.now();
  const id = `FRC_${crypto.randomBytes(10).toString('hex')}`;
  db.prepare(`INSERT INTO fleet_recipes (org_id, recipe_id, name, title, description, risk, commands_json, detached, params_json, created_by, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(orgId, id, recipe.name, recipe.title, recipe.description || '', recipe.risk, JSON.stringify(recipe.commands),
      recipe.detached ? 1 : 0, JSON.stringify(recipe.params || []), String(actor || 'unknown'), now, now);
  const saved = getRecipe(orgId, recipe.name);
  emit('quox.fleet.recipe.added', orgId, actor, {
    recipe_id: id, name: saved.name, risk: saved.risk, detached: saved.detached,
    command_count: saved.commands.length, commands_sha256: commandsDigest(saved.commands),
  });
  return { recipe: saved };
}

/** Remove this org's recipe. null = not found in this org; { error: 'builtin_immutable' } for a built-in. */
function removeRecipe(orgId, name, actor) {
  requireOrg(orgId);
  if (BUILTIN_BY_NAME.has(name)) return { error: 'builtin_immutable' };
  const existing = getRecipe(orgId, name);
  if (!existing) return null;
  requireDb().prepare('DELETE FROM fleet_recipes WHERE org_id = ? AND recipe_id = ?').run(orgId, existing.recipe_id);
  emit('quox.fleet.recipe.removed', orgId, actor, {
    recipe_id: existing.recipe_id, name: existing.name, risk: existing.risk,
    command_count: existing.commands.length, commands_sha256: commandsDigest(existing.commands),
  });
  return { recipe: existing };
}

// ── rendering ───────────────────────────────────────────────────────────────

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function checkParamValues(recipe, params) {
  const given = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const declared = new Map((recipe.params || []).map((p) => [p.name, p]));
  for (const k of Object.keys(given)) if (!declared.has(k)) throw new Error(`unknown param ${k}`);
  const values = {};
  for (const [name, p] of declared) {
    if (!Object.prototype.hasOwnProperty.call(given, name)) throw new Error(`missing param ${name}`);
    const v = given[name];
    const re = PARAM_KINDS[p.kind];
    if (typeof v !== 'string' || !re || !re.test(v) || (p.kind === 'path' && v.split('/').includes('..'))) {
      throw new Error(`param ${name} must be a ${p.kind} (${re})`);
    }
    values[name] = v;
  }
  return values;
}

/**
 * Render a recipe into the exact command the gate will see.
 * Returns { lines, script, detached: null | { unit, follow_up } }. Throws on a bad param.
 */
function renderRecipe(recipe, params, { unitSuffix } = {}) {
  const values = checkParamValues(recipe, params);
  const lines = recipe.commands.map((c) => c.replace(PLACEHOLDER_RE, (_, n) => values[n]));
  const body = lines.join('\n');
  if (!recipe.detached) return { lines, script: body, detached: null };
  const suffix = unitSuffix === undefined ? crypto.randomBytes(4).toString('hex') : String(unitSuffix);
  if (!/^[0-9a-f]{4,16}$/.test(suffix)) throw new Error('unit suffix must be hex');
  const unit = `quox-recipe-${recipe.name}-${suffix}`;
  const inner = `${body}\necho "QUOX_RECIPE_EXIT=$?"`;
  return {
    lines,
    script: `sudo systemd-run --collect --unit ${unit} /bin/bash -c ${shellSingleQuote(inner)}`,
    detached: { unit, follow_up: `journalctl -u ${unit} --no-pager -n 200` },
  };
}

/**
 * Dispatch shape only. A read recipe whose EVERY line passes the shared fleet read classifier
 * becomes one ssh_exec call per line (each then runs with no card, decided by ssh_exec itself).
 * Everything else is ONE ssh_exec call carrying the whole script, which the gate holds for a card.
 * Getting this wrong cannot widen anything: ssh_exec re-decides every call it is handed.
 */
function planRun(recipe, params, { isRead, unitSuffix } = {}) {
  const r = renderRecipe(recipe, params, { unitSuffix });
  const perLine = recipe.risk === 'read' && !recipe.detached && typeof isRead === 'function'
    && r.lines.every((l) => isRead(l) === true);
  return {
    mode: perLine ? 'per-line' : 'script',
    commands: perLine ? r.lines : [r.script],
    detached: r.detached,
    commands_sha256: commandsDigest(r.lines),
  };
}

module.exports = {
  ensure,
  setEmitter,
  validateRecipe,
  listRecipes,
  getRecipe,
  addRecipe,
  removeRecipe,
  renderRecipe,
  planRun,
  commandsDigest,
  BUILTIN_RECIPES,
  PARAM_KINDS,
  NAME_RE,
  _emitForRoutes: emit,
};
