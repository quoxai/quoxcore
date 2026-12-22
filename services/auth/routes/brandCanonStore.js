/**
 * CO-P0 Brand Canon store (auth service, SQLite). docs/BRAND_CANON_P0_CONTRACT.md.
 *
 * Same shape as quoxhatStore.js: an org-scoped brand record -> immutable,
 * append-only revisions (definition + sha256 digest of canonical JSON). Every
 * query filters org_id; a brand in another org reads as not found. Every write
 * is validated first and audited (createAuditEvent, the quoxhat evidence path)
 * with intents quox.brand.create | update | rule.add | rule.disable | rule.enable
 * | archive | unarchive | default | rename | delete.
 *
 * Rename changes the display name on the brand row only (a record change like
 * archive, never a revision); the slug is the stable id and never changes.
 * Hard delete (hardDeleteBrand) is the one path that removes rows: an ARCHIVED,
 * non-default brand plus every revision. The route puts a person and a one-shot
 * step-up token in front of it (routes/brandCanon.js).
 *
 * Archive is soft and undoable (archived_at/archived_by on the brand row, no
 * row or revision is deleted). An archived brand still reads (show, history,
 * list with includeArchived) but refuses every definition write with 409
 * code brand_archived, and the routes refuse to resolve or check it.
 *
 * Store functions return { ok: true, result } or { ok: false, status, errors }.
 */

import { createHash } from 'crypto';
import { prepare, transaction } from '../db/index.js';
import { createAuditEvent, ulid } from '../utils/helpers.js';
import { validateBrandDefinition, validateRule, parseLayer, normaliseBrandDefinition } from '../lib/brandCanon/validate.js';
import { isDefaultRuleId } from '../lib/brandCanon/defaults.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_NAME = 120; // display name limit, shared by create and rename

function nowIso() { return new Date().toISOString(); }

function safeParse(raw, fallback = null) {
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
}

function sortKeys(value) {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
        const out = {};
        for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
        return out;
    }
    return value;
}

/** Canonical JSON: object keys sorted recursively, arrays keep their order. */
export function canonicalJson(definition) {
    return JSON.stringify(sortKeys(definition));
}

export function digestDefinition(definition) {
    return createHash('sha256').update(canonicalJson(definition)).digest('hex');
}

function isRevisionConflict(err) {
    return !!err && (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || /UNIQUE constraint failed: brand_revisions/.test(err.message || ''));
}

function rowToBrand(row) {
    return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        domains: safeParse(row.domains_json, []),
        is_default: row.is_default === 1,
        current_revision: row.current_revision,
        updated_at: row.updated_at,
        // Only present on an archived brand, so a live brand keeps the contract field list.
        ...(row.archived_at ? { archived: true, archived_at: row.archived_at, archived_by: row.archived_by || null } : {}),
    };
}

function findRow(orgId, ref) {
    if (!orgId || !ref) return null;
    const byKey = prepare('SELECT * FROM brands WHERE org_id = ? AND (id = ? OR slug = ?)').get(orgId, String(ref), String(ref));
    if (byKey) {
        // A ref that is one brand's slug and ANOTHER brand's name is ambiguous: resolve neither, so nobody
        // who typed brand B's name reads or changes brand A (VULCAN 2026-12-01). Use the id or a unique slug.
        const clash = prepare('SELECT 1 FROM brands WHERE org_id = ? AND id != ? AND lower(trim(name)) = lower(?) LIMIT 1').get(orgId, byKey.id, String(ref).trim());
        return clash ? null : byKey;
    }
    // People (and agents) name a brand by its display name ("Cove Pool Care"). An exact, case-insensitive
    // name match resolves only when exactly one brand in the org carries that name; an ambiguous name
    // resolves nothing, so the caller falls back to the slug or id.
    const name = String(ref).trim();
    if (!name) return null;
    const byName = prepare('SELECT * FROM brands WHERE org_id = ? AND lower(trim(name)) = lower(?) LIMIT 2').all(orgId, name);
    return byName.length === 1 ? byName[0] : null;
}

function readRevision(brandId, orgId, revision) {
    return prepare('SELECT * FROM brand_revisions WHERE brand_id = ? AND org_id = ? AND revision = ?').get(brandId, orgId, revision) || null;
}

function slugify(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');
}

function audit({ orgId, userId, action, brandId, ipAddress, userAgent, metadata }) {
    createAuditEvent({
        orgId, actorType: 'user', actorId: userId,
        action, targetType: 'brand', targetId: brandId,
        ipAddress, userAgent, metadata,
    });
}

export function listBrands(orgId, { includeArchived = false } = {}) {
    const where = includeArchived ? '' : ' AND archived_at IS NULL';
    return prepare(`SELECT * FROM brands WHERE org_id = ?${where} ORDER BY is_default DESC, slug`)
        .all(orgId).map(rowToBrand);
}

/** { brand, revision, definition, digest } for the current (or a named) revision; null when not found in this org. */
export function getBrand(orgId, ref, { revision = null } = {}) {
    const row = findRow(orgId, ref);
    if (!row) return null;
    const want = revision === null || revision === undefined ? row.current_revision : Number(revision);
    const rev = readRevision(row.id, orgId, want);
    if (!rev) return null;
    return { brand: rowToBrand(row), revision: rev.revision, definition: safeParse(rev.definition_json, {}), digest: rev.digest };
}

export function getDefaultBrand(orgId) {
    const row = prepare('SELECT id FROM brands WHERE org_id = ? AND is_default = 1 AND archived_at IS NULL').get(orgId);
    return row ? getBrand(orgId, row.id) : null;
}

export function getBrandHistory(orgId, ref) {
    const row = findRow(orgId, ref);
    if (!row) return null;
    const revisions = prepare(`
        SELECT revision, digest, change_reason, created_by, created_at
        FROM brand_revisions WHERE brand_id = ? AND org_id = ? ORDER BY revision DESC
    `).all(row.id, orgId);
    return { brand: rowToBrand(row), revisions };
}

/**
 * Create a brand + revision 1. The org's first brand becomes the default;
 * isDefault:true moves the default to this brand in the same transaction.
 */
export function createBrand({ orgId, userId, name, slug, domains, definition, changeReason = null, isDefault = false, ipAddress = null, userAgent = null }) {
    if (typeof name !== 'string' || !name.trim()) return { ok: false, status: 400, errors: ['name is required'] };
    if (name.trim().length > MAX_NAME) return { ok: false, status: 400, errors: [`name must be at most ${MAX_NAME} characters`] };
    const finalSlug = slug === undefined || slug === null || slug === '' ? slugify(name) : slug;
    if (typeof finalSlug !== 'string' || !SLUG_RE.test(finalSlug)) {
        return { ok: false, status: 400, errors: ['slug must be lowercase letters, digits and hyphens (max 64), starting with a letter or digit'] };
    }
    const domainList = domains === undefined || domains === null ? [] : domains;
    if (!Array.isArray(domainList) || !domainList.every(d => typeof d === 'string' && d.trim() && d.length <= 253)) {
        return { ok: false, status: 400, errors: ['domains must be an array of domain names'] };
    }
    if (isDefault !== undefined && isDefault !== null && typeof isDefault !== 'boolean') {
        return { ok: false, status: 400, errors: ['is_default must be true or false'] };
    }
    const def = normaliseBrandDefinition(definition === undefined || definition === null ? {} : definition);
    const validation = validateBrandDefinition(def);
    if (!validation.valid) return { ok: false, status: 400, errors: validation.errors };
    if (prepare('SELECT 1 FROM brands WHERE org_id = ? AND slug = ?').get(orgId, finalSlug)) {
        return { ok: false, status: 409, errors: [`a brand with slug '${finalSlug}' already exists in this org`] };
    }

    const id = `brd_${ulid()}`;
    const now = nowIso();
    const digest = digestDefinition(def);
    let madeDefault = false;
    try {
        transaction(() => {
            const hasDefault = !!prepare('SELECT 1 FROM brands WHERE org_id = ? AND is_default = 1').get(orgId);
            madeDefault = isDefault === true || !hasDefault;
            if (madeDefault && hasDefault) {
                prepare('UPDATE brands SET is_default = 0, updated_at = ? WHERE org_id = ? AND is_default = 1').run(now, orgId);
            }
            prepare(`
                INSERT INTO brands (id, org_id, slug, name, domains_json, is_default, current_revision, created_by, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
            `).run(id, orgId, finalSlug, name.trim(), JSON.stringify(domainList.map(d => d.trim())), madeDefault ? 1 : 0, userId, now, now);
            prepare(`
                INSERT INTO brand_revisions (brand_id, revision, org_id, definition_json, digest, change_reason, created_by, created_at)
                VALUES (?, 1, ?, ?, ?, ?, ?, ?)
            `).run(id, orgId, JSON.stringify(def), digest, changeReason || 'created', userId, now);
        });
    } catch (err) {
        if (/UNIQUE constraint failed: brands/.test(err.message || '')) {
            return { ok: false, status: 409, errors: ['brand slug or default conflict, retry'] };
        }
        throw err;
    }
    audit({
        orgId, userId, action: 'quox.brand.create', brandId: id, ipAddress, userAgent,
        metadata: { slug: finalSlug, name: name.trim(), revision: 1, digest, is_default: madeDefault, change_reason: changeReason || 'created' },
    });
    return { ok: true, result: getBrand(orgId, id) };
}

/** Append a revision with `definition`. Internal writer for every mutation. */
function writeRevision({ orgId, userId, row, definition: input, changeReason, action, extraMeta = {}, ipAddress, userAgent }) {
    const definition = normaliseBrandDefinition(input);
    const validation = validateBrandDefinition(definition);
    if (!validation.valid) return { ok: false, status: 400, errors: validation.errors };
    const nextRev = row.current_revision + 1;
    const now = nowIso();
    const digest = digestDefinition(definition);
    try {
        transaction(() => {
            prepare(`
                INSERT INTO brand_revisions (brand_id, revision, org_id, definition_json, digest, change_reason, created_by, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(row.id, nextRev, orgId, JSON.stringify(definition), digest, changeReason || null, userId, now);
            prepare('UPDATE brands SET current_revision = ?, updated_at = ? WHERE id = ? AND org_id = ?').run(nextRev, now, row.id, orgId);
        });
    } catch (err) {
        if (isRevisionConflict(err)) return { ok: false, status: 409, errors: ['revision conflict, retry'] };
        throw err;
    }
    audit({
        orgId, userId, action, brandId: row.id, ipAddress, userAgent,
        metadata: { slug: row.slug, revision: nextRev, previous_revision: row.current_revision, digest, change_reason: changeReason || null, ...extraMeta },
    });
    return { ok: true, result: getBrand(orgId, row.id) };
}

function currentDefinition(row) {
    const rev = readRevision(row.id, row.org_id, row.current_revision);
    return safeParse(rev?.definition_json, {}) || {};
}

const notFound = () => ({ ok: false, status: 404, errors: ['brand not found'] });
const archivedRefusal = (row) => ({
    ok: false, status: 409, code: 'brand_archived',
    errors: [`brand '${row.slug}' is archived; unarchive it (quox brand unarchive ${row.slug}) before changing it`],
});

const MAX_ARCHIVE_REASON = 500;

function archiveReasonError(reason) {
    if (reason === undefined || reason === null) return null;
    if (typeof reason !== 'string') return 'reason must be a string';
    if (reason.length > MAX_ARCHIVE_REASON) return `reason must be at most ${MAX_ARCHIVE_REASON} characters`;
    return null;
}

/**
 * Soft-archive a brand. The org's default brand is refused (409 default_brand):
 * set another default first. Nothing is deleted; unarchiveBrand undoes it.
 */
export function archiveBrand({ orgId, userId, ref, reason = null, ipAddress = null, userAgent = null }) {
    const reasonErr = archiveReasonError(reason);
    if (reasonErr) return { ok: false, status: 400, errors: [reasonErr] };
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (row.archived_at) return { ok: false, status: 409, code: 'already_archived', errors: [`brand '${row.slug}' is already archived`] };
    if (row.is_default === 1) {
        return { ok: false, status: 409, code: 'default_brand', errors: [`brand '${row.slug}' is the organisation's default brand; set another brand as the default first, then archive it`] };
    }
    const now = nowIso();
    const changed = prepare('UPDATE brands SET archived_at = ?, archived_by = ?, updated_at = ? WHERE id = ? AND org_id = ? AND archived_at IS NULL AND is_default = 0')
        .run(now, userId, now, row.id, orgId);
    if (!changed.changes) return { ok: false, status: 409, code: 'conflict', errors: ['brand changed while archiving, retry'] };
    audit({
        orgId, userId, action: 'quox.brand.archive', brandId: row.id, ipAddress, userAgent,
        metadata: { slug: row.slug, revision: row.current_revision, reason: reason || null },
    });
    return { ok: true, result: getBrand(orgId, row.id) };
}

/** Undo archiveBrand. The brand comes back as a non-default brand. */
export function unarchiveBrand({ orgId, userId, ref, reason = null, ipAddress = null, userAgent = null }) {
    const reasonErr = archiveReasonError(reason);
    if (reasonErr) return { ok: false, status: 400, errors: [reasonErr] };
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (!row.archived_at) return { ok: false, status: 409, code: 'not_archived', errors: [`brand '${row.slug}' is not archived`] };
    const now = nowIso();
    const changed = prepare('UPDATE brands SET archived_at = NULL, archived_by = NULL, updated_at = ? WHERE id = ? AND org_id = ? AND archived_at IS NOT NULL')
        .run(now, row.id, orgId);
    if (!changed.changes) return { ok: false, status: 409, code: 'conflict', errors: ['brand changed while unarchiving, retry'] };
    audit({
        orgId, userId, action: 'quox.brand.unarchive', brandId: row.id, ipAddress, userAgent,
        metadata: { slug: row.slug, revision: row.current_revision, reason: reason || null, archived_at: row.archived_at, archived_by: row.archived_by || null },
    });
    return { ok: true, result: getBrand(orgId, row.id) };
}

/**
 * Make this brand the org default. One transaction clears the old default and sets
 * this one (the partial unique index allows only one), then asserts exactly one
 * default remains. An archived brand is refused (409 brand_archived). Idempotent:
 * already the default answers ok with changed:false and writes no audit event.
 */
export function setDefaultBrand({ orgId, userId, ref, ipAddress = null, userAgent = null }) {
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (row.archived_at) {
        return { ok: false, status: 409, code: 'brand_archived', errors: [`brand '${row.slug}' is archived; unarchive it (quox brand unarchive ${row.slug}) before making it the default`] };
    }
    const prev = prepare('SELECT id, slug, name FROM brands WHERE org_id = ? AND is_default = 1').get(orgId) || null;
    const previousDefault = prev ? { id: prev.id, slug: prev.slug, name: prev.name } : null;
    if (row.is_default === 1) {
        return { ok: true, result: { ...getBrand(orgId, row.id), changed: false, previous_default: previousDefault } };
    }
    const now = nowIso();
    let moved = true;
    try {
        transaction(() => {
            prepare('UPDATE brands SET is_default = 0, updated_at = ? WHERE org_id = ? AND is_default = 1').run(now, orgId);
            const set = prepare('UPDATE brands SET is_default = 1, updated_at = ? WHERE id = ? AND org_id = ? AND archived_at IS NULL').run(now, row.id, orgId);
            if (!set.changes) { moved = false; throw new Error('brand_default_target_gone'); }
            const count = prepare('SELECT COUNT(*) AS n FROM brands WHERE org_id = ? AND is_default = 1').get(orgId).n;
            if (count !== 1) throw new Error(`brand_default_count_${count}`);
        });
    } catch (err) {
        if (!moved || /UNIQUE constraint failed: brands|brand_default_count_/.test(err.message || '')) {
            return { ok: false, status: 409, code: 'conflict', errors: ['brand changed while setting the default, retry'] };
        }
        throw err;
    }
    audit({
        orgId, userId, action: 'quox.brand.default', brandId: row.id, ipAddress, userAgent,
        metadata: { slug: row.slug, revision: row.current_revision, previous_default: prev ? prev.slug : null },
    });
    return { ok: true, result: { ...getBrand(orgId, row.id), changed: true, previous_default: previousDefault } };
}

/**
 * Change the brand's display name only. The slug, id, revision and definition stay.
 * Refused: a blank name or one over MAX_NAME (400), an archived brand (409 brand_archived),
 * a name another LIVE brand in the org carries, case-insensitive (409 name_taken, since a
 * brand can be addressed by its exact display name), and a name equal to another brand's
 * slug (409 name_is_slug: findRow would then refuse that slug as ambiguous). The same name
 * again answers ok with changed:false and writes no audit event.
 */
export function renameBrand({ orgId, userId, ref, name, ipAddress = null, userAgent = null }) {
    if (typeof name !== 'string' || !name.trim()) return { ok: false, status: 400, errors: ['name is required'] };
    const next = name.trim();
    if (next.length > MAX_NAME) return { ok: false, status: 400, errors: [`name must be at most ${MAX_NAME} characters`] };
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (row.archived_at) {
        return { ok: false, status: 409, code: 'brand_archived', errors: [`brand '${row.slug}' is archived; unarchive it (quox brand unarchive ${row.slug}) before renaming it`] };
    }
    if (row.name === next) return { ok: true, result: { ...getBrand(orgId, row.id), changed: false, previous_name: row.name } };
    const taken = prepare('SELECT slug FROM brands WHERE org_id = ? AND id != ? AND archived_at IS NULL AND lower(trim(name)) = lower(?) LIMIT 1').get(orgId, row.id, next);
    if (taken) {
        return { ok: false, status: 409, code: 'name_taken', errors: [`another brand in this org (${taken.slug}) is already called '${next}'; pick a different name`] };
    }
    const slugClash = prepare('SELECT slug FROM brands WHERE org_id = ? AND id != ? AND slug = lower(?) LIMIT 1').get(orgId, row.id, next);
    if (slugClash) {
        return { ok: false, status: 409, code: 'name_is_slug', errors: [`'${next}' is the slug of another brand (${slugClash.slug}); a brand named that would make the slug ambiguous, pick a different name`] };
    }
    const now = nowIso();
    const changed = prepare('UPDATE brands SET name = ?, updated_at = ? WHERE id = ? AND org_id = ? AND archived_at IS NULL AND name = ?')
        .run(next, now, row.id, orgId, row.name);
    if (!changed.changes) return { ok: false, status: 409, code: 'conflict', errors: ['brand changed while renaming, retry'] };
    audit({
        orgId, userId, action: 'quox.brand.rename', brandId: row.id, ipAddress, userAgent,
        metadata: { slug: row.slug, revision: row.current_revision, old_name: row.name, new_name: next },
    });
    return { ok: true, result: { ...getBrand(orgId, row.id), changed: true, previous_name: row.name } };
}

/** Rules across the brand layer and every audience/channel layer of a definition. */
function countRules(def) {
    let n = Array.isArray(def?.rules) ? def.rules.length : 0;
    for (const group of Object.values(def?.layers || {})) {
        for (const layer of Object.values(group || {})) n += Array.isArray(layer?.rules) ? layer.rules.length : 0;
    }
    return n;
}

/**
 * The refusal (or null) for hard-deleting `ref`, without changing anything. The route calls this
 * BEFORE asking for a step-up token, so a person is never asked for their PIN for a delete that
 * cannot happen. hardDeleteBrand re-checks the same rails inside its transaction.
 */
export function brandDeleteRefusal(orgId, ref) {
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (!row.archived_at) {
        return { ok: false, status: 409, code: 'brand_not_archived', errors: [`brand '${row.slug}' is not archived. Archive it first (quox brand archive ${row.slug}); only an archived brand can be permanently deleted`] };
    }
    if (row.is_default === 1) {
        return { ok: false, status: 409, code: 'default_brand', errors: [`brand '${row.slug}' is the organisation's default brand and can never be deleted`] };
    }
    return null;
}

/**
 * PERMANENT delete: the brand row and every revision (so every rule) go, in one transaction.
 * Only an archived, non-default brand. Callers must have put a person and a step-up token in front
 * of this (routes/brandCanon.js); the store itself only enforces the record rails.
 */
export function hardDeleteBrand({ orgId, userId, ref, ipAddress = null, userAgent = null, extraMeta = {} }) {
    const refusal = brandDeleteRefusal(orgId, ref);
    if (refusal) return refusal;
    const row = findRow(orgId, ref);
    const rulesRemoved = countRules(currentDefinition(row));
    let revisionsRemoved = 0;
    let gone = true;
    try {
        transaction(() => {
            const revs = prepare('DELETE FROM brand_revisions WHERE brand_id = ? AND org_id = ?').run(row.id, orgId);
            const del = prepare('DELETE FROM brands WHERE id = ? AND org_id = ? AND archived_at IS NOT NULL AND is_default = 0').run(row.id, orgId);
            if (!del.changes) { gone = false; throw new Error('brand_delete_target_changed'); }
            revisionsRemoved = revs.changes;
        });
    } catch (err) {
        if (!gone) return { ok: false, status: 409, code: 'conflict', errors: ['brand changed while deleting, retry'] };
        throw err;
    }
    const brand = { id: row.id, slug: row.slug, name: row.name };
    audit({
        orgId, userId, action: 'quox.brand.delete', brandId: row.id, ipAddress, userAgent,
        metadata: {
            slug: row.slug, name: row.name, revisions_removed: revisionsRemoved, rules_removed: rulesRemoved,
            last_revision: row.current_revision, archived_at: row.archived_at, archived_by: row.archived_by || null, ...extraMeta,
        },
    });
    return { ok: true, result: { deleted: true, brand, revisions_removed: revisionsRemoved, rules_removed: rulesRemoved } };
}

export function updateBrandDefinition({ orgId, userId, ref, definition, changeReason = null, ipAddress = null, userAgent = null }) {
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (row.archived_at) return archivedRefusal(row);
    return writeRevision({ orgId, userId, row, definition, changeReason, action: 'quox.brand.update', ipAddress, userAgent });
}

/** The rule list a layer name points at, creating the containers on `def` as needed. */
function layerTarget(def, parsed) {
    if (parsed.kind === 'brand') return def;
    def.layers = def.layers && typeof def.layers === 'object' ? def.layers : {};
    def.layers[parsed.group] = def.layers[parsed.group] || {};
    def.layers[parsed.group][parsed.id] = def.layers[parsed.group][parsed.id] || {};
    return def.layers[parsed.group][parsed.id];
}

function layerName(parsed) {
    return parsed.kind === 'brand' ? 'brand' : `${parsed.kind}:${parsed.id}`;
}

export function addBrandRule({ orgId, userId, ref, rule, layer = 'brand', changeReason = null, ipAddress = null, userAgent = null }) {
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (row.archived_at) return archivedRefusal(row);
    const parsed = parseLayer(layer);
    if (!parsed) return { ok: false, status: 400, errors: [`layer must be brand, audience:<id> or channel:<id>`] };
    const errors = [];
    validateRule(rule, layerName(parsed), errors);
    if (errors.length) return { ok: false, status: 400, errors };
    const def = currentDefinition(row);
    const target = layerTarget(def, parsed);
    target.rules = Array.isArray(target.rules) ? target.rules : [];
    if (target.rules.some(r => r && r.id === rule.id)) {
        return { ok: false, status: 409, errors: [`rule '${rule.id}' already exists at layer ${layerName(parsed)}`] };
    }
    target.rules.push(rule);
    return writeRevision({
        orgId, userId, row, definition: def,
        changeReason: changeReason || `rule ${rule.id} added at ${layerName(parsed)}`,
        action: 'quox.brand.rule.add', extraMeta: { rule_id: rule.id, layer: layerName(parsed), kind: rule.kind, severity: rule.severity },
        ipAddress, userAgent,
    });
}

/**
 * Disable or enable a rule at a layer.
 *   default.* id at layer brand -> defaults.disabled.
 *   rule defined in the layer   -> its `enabled` flag.
 *   otherwise (inherited)       -> the layer's `disable` list (relax), brand layer excepted.
 */
export function setBrandRuleEnabled({ orgId, userId, ref, ruleId, layer = 'brand', enabled, changeReason = null, ipAddress = null, userAgent = null }) {
    const row = findRow(orgId, ref);
    if (!row) return notFound();
    if (row.archived_at) return archivedRefusal(row);
    const parsed = parseLayer(layer);
    if (!parsed) return { ok: false, status: 400, errors: [`layer must be brand, audience:<id> or channel:<id>`] };
    if (typeof ruleId !== 'string' || !ruleId) return { ok: false, status: 400, errors: ['rule id is required'] };
    const def = currentDefinition(row);
    const name = layerName(parsed);
    let mode;

    const target = parsed.kind === 'brand' ? def : def.layers?.[parsed.group]?.[parsed.id];
    const own = Array.isArray(target?.rules) ? target.rules.find(r => r && r.id === ruleId) : null;
    if (own) {
        own.enabled = enabled;
        mode = 'rule_flag';
    } else if (parsed.kind === 'brand') {
        if (!isDefaultRuleId(ruleId)) return { ok: false, status: 404, errors: [`no rule '${ruleId}' at layer brand or in the default pack`] };
        def.defaults = def.defaults && typeof def.defaults === 'object' ? def.defaults : {};
        const list = new Set(Array.isArray(def.defaults.disabled) ? def.defaults.disabled : []);
        if (enabled) list.delete(ruleId); else list.add(ruleId);
        def.defaults.disabled = [...list];
        mode = 'defaults_disabled';
    } else {
        // relax (or un-relax) an inherited rule at this layer
        const known = isDefaultRuleId(ruleId)
            || (Array.isArray(def.rules) && def.rules.some(r => r && r.id === ruleId))
            || (parsed.kind === 'channel' && Object.values(def.layers?.audiences || {}).some(l => Array.isArray(l?.rules) && l.rules.some(r => r && r.id === ruleId)))
            || (Array.isArray(target?.disable) && target.disable.includes(ruleId));
        if (!known) return { ok: false, status: 404, errors: [`no rule '${ruleId}' is inherited at layer ${name}`] };
        const t = layerTarget(def, parsed);
        const list = new Set(Array.isArray(t.disable) ? t.disable : []);
        if (enabled) list.delete(ruleId); else list.add(ruleId);
        t.disable = [...list];
        mode = 'layer_disable';
    }
    return writeRevision({
        orgId, userId, row, definition: def,
        changeReason: changeReason || `rule ${ruleId} ${enabled ? 'enabled' : 'disabled'} at ${name}`,
        action: enabled ? 'quox.brand.rule.enable' : 'quox.brand.rule.disable',
        extraMeta: { rule_id: ruleId, layer: name, mode },
        ipAddress, userAgent,
    });
}
