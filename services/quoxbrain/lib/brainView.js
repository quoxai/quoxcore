// QORTEX-VNEXT P5: server-side brain view state (migration 039). The view is
// display state only: modes, filters, highlighted and selected notes, a time
// window and a camera preset. Nothing here reads or changes note content
// beyond checking that a note id is visible to the caller.
//
// Isolation: org_id and user_id are the verified caller's (never client
// input); a person only ever reads and writes their own view rows, and every
// note id written must pass scopeClause for that caller. An id that does not
// exist and an id that is not visible are dropped the same way and counted
// together, so the answer never reveals which one it was.
import { getDatabase } from './db.js'
import { scopeClause, VAULT_LAYERS } from './vaultStore.js'

export const VIEW_MODES = ['brain', 'graph', 'list', 'timeline']
export const VIEW_LAYOUTS = ['anatomy', 'galaxy', 'chronology']
export const VIEW_LENSES = ['all', 'recent', 'cited', 'stale', 'contradictions']
export const CAMERA_PRESETS = ['reset', 'fit', 'front', 'top', 'side']
export const MAX_HIGHLIGHT = 200
// session keys are free-form, so a person keeps at most this many views; the least recently written goes first.
export const MAX_VIEWS_PER_USER = 20
const MAX_QUERY = 300
const MAX_LIST = 20
const MAX_TERM = 60
const MAX_ID = 80
const SESSION_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/
const FIELDS = new Set(['mode', 'layout', 'lens', 'filters', 'query', 'highlight', 'selection', 'timeRange', 'cameraPreset'])
const FILTER_FIELDS = new Set(['layers', 'sources', 'kinds', 'tags'])

export const EMPTY_VIEW = Object.freeze({
  mode: 'brain', layout: 'anatomy', lens: 'all',
  filters: { layers: ['knowledge'], sources: [], kinds: [], tags: [] },
  query: '', highlight: [], selection: null, timeRange: null, cameraPreset: null
})

export class ViewError extends Error {
  constructor(message) { super(message); this.viewError = true }
}

export function normaliseSessionKey(key) {
  const k = key === undefined || key === null || key === '' ? 'default' : String(key)
  if (!SESSION_RE.test(k)) throw new ViewError('session must be 1-80 letters, digits or . _ : -')
  return k
}

const oneOf = (name, v, allowed) => {
  if (!allowed.includes(v)) throw new ViewError(`${name} must be one of: ${allowed.join(', ')}`)
  return v
}

function termList(name, v, allowed = null) {
  if (!Array.isArray(v)) throw new ViewError(`filters.${name} must be a list`)
  if (v.length > MAX_LIST) throw new ViewError(`filters.${name} holds at most ${MAX_LIST} values`)
  return [...new Set(v.map((t) => {
    if (typeof t !== 'string' || !t.trim() || t.length > MAX_TERM) throw new ViewError(`filters.${name} values must be short text (1-${MAX_TERM} characters)`)
    if (allowed && !allowed.includes(t)) throw new ViewError(`filters.${name} values must be: ${allowed.join(', ')}`)
    return t.trim()
  }))]
}

function dateOrNull(name, v) {
  if (v === null || v === undefined || v === '') return null
  if (typeof v !== 'string' || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) throw new ViewError(`${name} must be an ISO date (2026-11-13) or date-time`)
  return v
}

/** Validate a patch against the allowlist. Unknown fields are refused, never ignored. */
export function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ViewError('state must be an object')
  const out = {}
  for (const [k, v] of Object.entries(patch)) {
    if (!FIELDS.has(k)) throw new ViewError(`unknown view field: ${k}`)
    if (k === 'mode') out.mode = oneOf('mode', v, VIEW_MODES)
    else if (k === 'layout') out.layout = oneOf('layout', v, VIEW_LAYOUTS)
    else if (k === 'lens') out.lens = oneOf('lens', v, VIEW_LENSES)
    else if (k === 'cameraPreset') out.cameraPreset = v === null ? null : oneOf('cameraPreset', v, CAMERA_PRESETS)
    else if (k === 'query') {
      if (typeof v !== 'string' || v.length > MAX_QUERY) throw new ViewError(`query must be text of at most ${MAX_QUERY} characters`)
      out.query = v.trim()
    } else if (k === 'filters') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ViewError('filters must be an object')
      const f = {}
      for (const [fk, fv] of Object.entries(v)) {
        if (!FILTER_FIELDS.has(fk)) throw new ViewError(`unknown filter: ${fk}`)
        f[fk] = termList(fk, fv, fk === 'layers' ? VAULT_LAYERS : null)
      }
      out.filters = f
    } else if (k === 'highlight') {
      if (!Array.isArray(v)) throw new ViewError('highlight must be a list of note ids')
      if (v.length > MAX_HIGHLIGHT) throw new ViewError(`highlight holds at most ${MAX_HIGHLIGHT} note ids`)
      out.highlight = [...new Set(v.map((id) => {
        if (typeof id !== 'string' || !ID_RE.test(id) || id.length > MAX_ID) throw new ViewError('highlight values must be note ids')
        return id
      }))]
    } else if (k === 'selection') {
      if (v !== null && (typeof v !== 'string' || !ID_RE.test(v))) throw new ViewError('selection must be a note id or null')
      out.selection = v
    } else if (k === 'timeRange') {
      if (v === null) { out.timeRange = null; continue }
      if (typeof v !== 'object' || Array.isArray(v)) throw new ViewError('timeRange must be {from, to} or null')
      for (const tk of Object.keys(v)) if (tk !== 'from' && tk !== 'to') throw new ViewError(`unknown timeRange field: ${tk}`)
      const from = dateOrNull('timeRange.from', v.from)
      const to = dateOrNull('timeRange.to', v.to)
      if (!from && !to) out.timeRange = null
      else {
        if (from && to && Date.parse(from) > Date.parse(to)) throw new ViewError('timeRange.from must not be after timeRange.to')
        out.timeRange = { from, to }
      }
    }
  }
  return out
}

/** Note ids from `ids` visible to the caller, in input order. */
export function visibleNoteIds(orgId, userId, ids) {
  if (!ids.length) return []
  const db = getDatabase()
  const { sql, params } = scopeClause(orgId, userId)
  const found = new Set()
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100)
    const rows = db.prepare(`SELECT id FROM notes WHERE ${sql} AND id IN (${chunk.map(() => '?').join(',')})`).all(...params, ...chunk)
    for (const r of rows) found.add(r.id)
  }
  return ids.filter((id) => found.has(id))
}

function rowFor(orgId, userId, key) {
  return getDatabase().prepare('SELECT state, version, updated_at, updated_by FROM brain_view_state WHERE org_id = ? AND user_id = ? AND session_key = ?').get(orgId, userId, key)
}

/** The caller's view (or the empty view, version 0). Ids that stopped being visible are left out. */
export function getView(orgId, userId, sessionKey) {
  const key = normaliseSessionKey(sessionKey)
  const row = rowFor(orgId, userId, key)
  if (!row) return { session: key, state: { ...EMPTY_VIEW, filters: { ...EMPTY_VIEW.filters } }, version: 0, updatedAt: null, updatedBy: null }
  const state = { ...EMPTY_VIEW, ...JSON.parse(row.state) }
  state.highlight = visibleNoteIds(orgId, userId, state.highlight || [])
  if (state.selection && !visibleNoteIds(orgId, userId, [state.selection]).length) state.selection = null
  return { session: key, state, version: row.version, updatedAt: row.updated_at, updatedBy: row.updated_by }
}

/**
 * Merge (or with replace, overwrite) the caller's view. Highlight and
 * selection ids are kept only when visible to the caller; the rest are
 * counted in `dropped`. `by` names who changed it (human/agent/cli), for the UI.
 */
export function putView(orgId, userId, sessionKey, patch, { replace = false, by = null } = {}) {
  const key = normaliseSessionKey(sessionKey)
  const clean = validatePatch(patch)
  let dropped = 0
  if (clean.highlight) {
    const vis = visibleNoteIds(orgId, userId, clean.highlight)
    dropped += clean.highlight.length - vis.length
    clean.highlight = vis
  }
  if (clean.selection) {
    if (!visibleNoteIds(orgId, userId, [clean.selection]).length) { dropped += 1; clean.selection = null }
  }
  const db = getDatabase()
  const now = new Date().toISOString()
  const write = db.transaction(() => {
    const row = rowFor(orgId, userId, key)
    const base = replace || !row ? { ...EMPTY_VIEW, filters: { ...EMPTY_VIEW.filters } } : { ...EMPTY_VIEW, ...JSON.parse(row.state) }
    const next = { ...base, ...clean, filters: clean.filters ? { ...base.filters, ...clean.filters } : base.filters }
    const version = (row ? row.version : 0) + 1
    db.prepare(`INSERT INTO brain_view_state (org_id, user_id, session_key, state, version, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(org_id, user_id, session_key) DO UPDATE SET state = excluded.state, version = excluded.version, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
      .run(orgId, userId, key, JSON.stringify(next), version, now, by ? String(by).slice(0, 80) : null)
    // Cap: keep the MAX_VIEWS_PER_USER most recently written views of this person in this org.
    db.prepare(`DELETE FROM brain_view_state WHERE org_id = ? AND user_id = ? AND session_key NOT IN (
      SELECT session_key FROM brain_view_state WHERE org_id = ? AND user_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?)`)
      .run(orgId, userId, orgId, userId, MAX_VIEWS_PER_USER)
    return version
  })
  const version = write()
  return { ...getView(orgId, userId, key), dropped }
}
