'use strict';

/**
 * nucleusTargetScope.js: per-org target scoping for RepoBrain (NUCLEUS),
 * quox#2090 / FND_01M90SBEQ85QB03H2QASH24N00.
 *
 * The bundled RepoBrain engine is shared by every org on an instance and has
 * no tenancy of its own: every target is visible to every caller. This module
 * is the collector-side gate, used by the /api/v1/nucleus/* proxy (server.js)
 * and the codebase_query agent tool (toolExecutors/codebase.js).
 *
 * Rule:
 *   1. RESTRICTED_TARGETS (claude-transcripts, chatgpt-uploads, quox-memory) are visible
 *      ONLY to the instance owner org (QUOX_INSTANCE_OWNER_ORG_ID, else
 *      DEFAULT_ORG_ID). No owner org configured = nobody sees them.
 *   2. A target with an owner row (nucleus_target_owners, written when an org
 *      registers it) is visible ONLY to that org. Default deny.
 *   3. A target with no owner row predates ownership recording. It is
 *      visible to the instance owner org, and to every org only when it is
 *      on PUBLIC_SHARED_TARGETS (public repos). Owner card 2026-12-13.
 *
 * A hidden target must be indistinguishable from one that does not exist:
 * path routes answer 404, the cross-repo query answers RepoBrain's own
 * "Unknown targets" 400 with the Available list cut to visible targets, list
 * and aggregate responses drop it, and the SSE feed drops its events.
 *
 * Only the bundled backend is scoped. An org's own RepoBrain connection holds
 * only that org's targets.
 */

const RESTRICTED_TARGETS = Object.freeze(['claude-transcripts', 'chatgpt-uploads', 'quox-memory']);
const RESTRICTED_SET = new Set(RESTRICTED_TARGETS);
// Unowned (legacy) targets are visible only to the instance owner org, except
// these public repos, which every org may read (owner card
// 01M9R2VTMTNBPT32TZ7YDQQCKD, answer a, 2026-12-13; FND_01M9R1VVWZ56X8CCEGWQZVQQVC).
const PUBLIC_SHARED_TARGETS = Object.freeze(['aee', 'aocl', 'volt', 'ward', 'quoxproof', 'skillrights']);
const PUBLIC_SHARED_SET = new Set(PUBLIC_SHARED_TARGETS);

// Path segments under /api/targets that are verbs, not target ids.
const TARGET_VERBS = new Set(['check-id', 'allowed-paths', 'setup', 'test-connection']);

// The engine lowercases every id it is given on create
// (repobrain/portal/routes/targets.py validate_target_id), so ids are keyed
// lowercased everywhere: ownership and the restricted list match the same
// way, and 'Repo' can never slip past an owner row for 'repo'.
function key(id) {
  return String(id == null ? '' : id).trim().toLowerCase();
}

function instanceOwnerOrgId(env = process.env) {
  return String(env.QUOX_INSTANCE_OWNER_ORG_ID || env.DEFAULT_ORG_ID || '').trim();
}

// ---------------------------------------------------------------------------
// Ownership store (DI: bound to a db handle, same shape as the other stores)
// ---------------------------------------------------------------------------

function createNucleusTargetOwnersStore({ getDb, now = () => new Date().toISOString() } = {}) {
  if (typeof getDb !== 'function') throw new Error('createNucleusTargetOwnersStore: getDb function is required');

  function db() {
    const handle = getDb();
    if (!handle) throw new Error('nucleusTargetOwnersStore: db not available');
    return handle;
  }

  /**
   * Called after the engine answered 2xx to a create. Never moves a row to a
   * different org: returns false (and changes nothing) when another org
   * already owns the id, so a create can never take a target from its owner.
   */
  function recordOwner({ targetId, orgId, addedBy = null } = {}) {
    const t = key(targetId);
    if (!t) throw new Error('recordOwner: targetId is required');
    if (!orgId) throw new Error('recordOwner: orgId is required');
    const info = db()
      .prepare(`INSERT INTO nucleus_target_owners (target_id, org_id, added_by, added_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(target_id) DO UPDATE SET added_by = excluded.added_by, added_at = excluded.added_at
                WHERE nucleus_target_owners.org_id = excluded.org_id`)
      .run(t, String(orgId), addedBy ? String(addedBy) : null, now());
    return info.changes === 1;
  }

  /** Drop the row after the engine confirmed the target was deleted. */
  function forgetOwner(targetId) {
    const t = key(targetId);
    if (!t) return false;
    return db().prepare('DELETE FROM nucleus_target_owners WHERE target_id = ?').run(t).changes === 1;
  }

  function ownerOf(targetId) {
    const row = db().prepare('SELECT org_id FROM nucleus_target_owners WHERE target_id = ?').get(key(targetId));
    return row ? row.org_id : null;
  }

  return { recordOwner, forgetOwner, ownerOf };
}

// Process-wide store, set once by server.js so the agent tool and the proxy
// share one source of truth.
let configuredStore = null;
function configureNucleusTargetOwners(store) { configuredStore = store || null; }
function getNucleusTargetOwners() { return configuredStore; }

// ---------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------

/**
 * Returns isVisible(targetId) for one caller. Fails closed: an ownership
 * lookup that throws hides the target.
 */
function makeTargetVisibility({ orgId, ownerOrgId = instanceOwnerOrgId(), ownerOf = null } = {}) {
  const caller = String(orgId || '');
  const owner = String(ownerOrgId || '');
  const lookup = typeof ownerOf === 'function'
    ? ownerOf
    : (configuredStore ? configuredStore.ownerOf : null);
  function isVisible(targetId) {
    const t = key(targetId);
    if (!t) return false;
    const isInstanceOwner = !!owner && !!caller && caller === owner;
    if (RESTRICTED_SET.has(t)) return isInstanceOwner;
    const unowned = isInstanceOwner || PUBLIC_SHARED_SET.has(t);
    if (!lookup) return unowned;
    let o;
    try { o = lookup(t); } catch { return false; }
    if (o) return !!caller && o === caller;
    return unowned;
  }
  isVisible.isCandidate = makeCandidateCheck(lookup);
  return isVisible;
}

/**
 * Is this string certainly a target id, with no engine target list to hand?
 * True for a restricted id or one with an owner row (a failing lookup counts
 * as an id, fail closed). A plain word ("status", "detail") is never one.
 */
function makeCandidateCheck(lookup) {
  return function isCandidate(s) {
    const t = key(s);
    if (!t) return false;
    if (RESTRICTED_SET.has(t)) return true;
    if (typeof lookup !== 'function') return false;
    try { return !!lookup(t); } catch { return true; }
  };
}

/**
 * Returns canWrite(targetId) for one caller: may it mutate (delete, resync,
 * clear cache, re-run eval, cancel a job of) this target? Restricted: the
 * instance owner org only. Owned: the owner org only. Unowned (legacy):
 * writable ONLY by the instance owner org, so a public shared index is
 * read-only to everyone else. Fails closed.
 */
function makeTargetWriteAccess({ orgId, ownerOrgId = instanceOwnerOrgId(), ownerOf = null } = {}) {
  const caller = String(orgId || '');
  const owner = String(ownerOrgId || '');
  const isInstanceOwner = !!owner && !!caller && caller === owner;
  const lookup = typeof ownerOf === 'function'
    ? ownerOf
    : (configuredStore ? configuredStore.ownerOf : null);
  return function canWrite(targetId) {
    const t = key(targetId);
    if (!t) return false;
    if (RESTRICTED_SET.has(t)) return isInstanceOwner;
    let o = null;
    if (lookup) {
      try { o = lookup(t); } catch { return false; }
    }
    if (o) return !!caller && o === caller;
    return isInstanceOwner;
  };
}

/**
 * Pre-check a create for one caller, before the engine sees it. A create may
 * not name a restricted id or an id another org owns. Returns the refusal
 * the engine itself gives for a taken id, or null to proceed. (An id that
 * exists upstream but has no owner row is refused by the engine's own
 * uniqueness check, which this reply copies.)
 */
function checkCreate(body, { orgId, ownerOf = null } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const raw = typeof b.target_id === 'string' ? b.target_id : (typeof b.id === 'string' ? b.id : null);
  if (raw == null || !key(raw)) return null; // engine derives the id; recordOwner guards the row
  const t = key(raw);
  const caller = String(orgId || '');
  const lookup = typeof ownerOf === 'function'
    ? ownerOf
    : (configuredStore ? configuredStore.ownerOf : null);
  let o = null;
  if (lookup) {
    try { o = lookup(t); } catch { return takenReply(t); }
  }
  if (RESTRICTED_SET.has(t) || (o && o !== caller)) return takenReply(t);
  return null;
}

function takenReply(t) {
  return { status: 400, body: { detail: `Target ID '${t}' already exists` } };
}

// ---------------------------------------------------------------------------
// Request classification (paths are RepoBrain paths, starting /api/)
// ---------------------------------------------------------------------------

/**
 * classifyNucleusRequest(method, apiPath, query)
 *   { kind: 'target', targetId }   route addresses one target
 *   { kind: 'job', jobId }         GET/DELETE /api/jobs/{id}
 *   { kind: 'create' }             POST /api/targets or /api/targets/setup
 *   { kind: 'query' }              POST /api/query (cross-repo)
 *   { kind: 'other' }              everything else (responses are scrubbed)
 */
function normalisePath(apiPath) {
  // Resolve dot segments (including %2e%2e) exactly as fetch()'s WHATWG URL
  // parser will before the request reaches the engine, so
  // /api/targets/../targets/<hidden> classifies as the target it really hits.
  const raw = String(apiPath || '').split('?')[0];
  try { return new URL(raw, 'http://nucleus.invalid').pathname; } catch { return raw; }
}

function classifyNucleusRequest(method, apiPath, query = {}) {
  const m = String(method || 'GET').toUpperCase();
  const p = normalisePath(apiPath).replace(/\/+$/, '');
  const seg = p.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
  // seg[0] === 'api'
  const [, a, b, c, d] = seg;

  if (a === 'targets') {
    if (!b) return m === 'POST' ? { kind: 'create' } : { kind: 'other' };
    if (b === 'setup' && !c && m === 'POST') return { kind: 'create' };
    // check-id answers "is this id free" over ONE global id namespace, so a
    // hidden id still reads as taken. Known limit (per-org id namespaces are
    // a RepoBrain engine change); its answer never carries target data.
    if (TARGET_VERBS.has(b) && !c) return { kind: 'other' };
    return { kind: 'target', targetId: b, sub: c ? (d ? `${c}/${d}` : c) : null, deleteTarget: m === 'DELETE' && !c && !d };
  }
  if (a === 'jobs') {
    if (b === 'target' && c) return { kind: 'target', targetId: c };
    const q = query && query.target_id;
    if (b === 'active' && q) {
      // A repeated ?target_id= arrives as an array; every value is checked.
      const ids = (Array.isArray(q) ? q : [q]).map(String);
      return { kind: 'target', targetId: ids[ids.length - 1], targetIds: ids };
    }
    if (b && b !== 'active' && b !== 'target') return { kind: 'job', jobId: b };
    return { kind: 'other' };
  }
  if (a === 'eval' && (b === 'results' || b === 'baselines') && c) {
    return { kind: 'target', targetId: c };
  }
  if (a === 'query' && !b && m === 'POST') return { kind: 'query' };
  return { kind: 'other' };
}

// ---------------------------------------------------------------------------
// Response scrubbing
// ---------------------------------------------------------------------------

function itemTargetId(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const v = item.target_id ?? item.targetId ?? item.target;
  return typeof v === 'string' ? v : null;
}

/**
 * Deep copy of `data` with every hidden target removed: array items that are
 * a hidden id or carry a hidden target_id/targetId/target, and object keys
 * equal to a hidden id. Returns { data, removed }.
 */
function scrubPayload(data, isVisible, knownIds = null, isCandidate = null) {
  let removed = 0;
  function walk(v) {
    if (Array.isArray(v)) {
      const out = [];
      for (const item of v) {
        if (typeof item === 'string' && looksHidden(item)) { removed++; continue; }
        const tid = itemTargetId(item);
        if (tid && !isVisible(tid)) { removed++; continue; }
        out.push(walk(item));
      }
      return out;
    }
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (looksHidden(k)) { removed++; continue; }
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  }
  // A key or array string is stripped only when it is really a target id
  // the caller may not see. Real ids: the engine's own list (knownIds, when
  // given) plus every restricted or owner-row id, so a stale list never lets
  // those through. A plain word ("targets", "status") is never stripped:
  // since unowned legacy ids became owner-only, isVisible is false for any
  // unknown word, so isVisible alone would empty every response.
  const candidate = typeof isCandidate === 'function' ? isCandidate : makeCandidateCheck(configuredStore ? configuredStore.ownerOf : null);
  function looksHidden(s) {
    if (typeof s !== 'string' || s.length === 0 || s.length > 200) return false;
    const isId = (knownIds && knownIds.has(key(s))) || candidate(s);
    return isId && !isVisible(s);
  }
  return { data: walk(data), removed };
}

function memo(fn) {
  const cache = new Map();
  return (id) => {
    if (cache.has(id)) return cache.get(id);
    const v = fn(id);
    cache.set(id, v);
    return v;
  };
}

/** Rebuild cache/stats top_questions from the visible per-target lists. */
function rebuildTopQuestions(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.top_questions)) return data;
  const perTarget = data.targets && typeof data.targets === 'object' ? Object.values(data.targets) : [];
  const merged = new Map();
  for (const t of perTarget) {
    for (const q of (t && Array.isArray(t.top_questions)) ? t.top_questions : []) {
      if (!q || typeof q.question !== 'string') continue;
      const prev = merged.get(q.question);
      if (prev) prev.hit_count = (prev.hit_count || 0) + (q.hit_count || 0);
      else merged.set(q.question, { ...q });
    }
  }
  const top = [...merged.values()].sort((x, y) => (y.hit_count || 0) - (x.hit_count || 0)).slice(0, 10);
  return { ...data, top_questions: top };
}

/** Recompute GET /api/cache/stats totals from the visible per-target stats. */
function rebuildCacheTotals(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  if (!data.targets || typeof data.targets !== 'object' || Array.isArray(data.targets)) return data;
  if (typeof data.cached_queries !== 'number' || typeof data.total_hits !== 'number') return data;
  const per = Object.values(data.targets);
  const sum = (k) => per.reduce((n, t) => n + ((t && typeof t[k] === 'number') ? t[k] : 0), 0);
  const out = { ...data, cached_queries: sum('cached_queries'), total_hits: sum('total_hits') };
  if (typeof data.cache_size_bytes === 'number') out.cache_size_bytes = sum('cache_size_bytes');
  if (typeof data.hit_rate_pct === 'number') {
    out.hit_rate_pct = Math.round(out.total_hits / Math.max(1, out.cached_queries + out.total_hits) * 1000) / 10;
  }
  return out;
}

/**
 * Scrub a parsed JSON response for one caller. knownIds (optional): a Set of
 * the engine's real target ids, lowercased, so a hidden legacy id used as a
 * key or array string is recognised as an id.
 * Returns { notFound: true } when the response is a single record that
 * belongs to a hidden target, else { data }.
 */
function scrubNucleusJson(data, isVisibleRaw, knownIds = null) {
  const isVisible = memo(isVisibleRaw);
  const isCandidate = typeof isVisibleRaw.isCandidate === 'function' ? memo(isVisibleRaw.isCandidate) : null;
  const tid = itemTargetId(data);
  if (tid && !isVisible(tid)) return { notFound: true };
  const { data: clean, removed } = scrubPayload(data, isVisible, knownIds, isCandidate);
  let out = clean;
  if (removed > 0 && out && typeof out === 'object' && !Array.isArray(out)) {
    // Aggregates computed upstream over hidden targets.
    if (Array.isArray(out.top_questions)) out = rebuildTopQuestions(out);
    out = rebuildCacheTotals(out);
    if (out.targets && typeof out.targets === 'object' && typeof out.target_count === 'number') {
      out = { ...out, target_count: Array.isArray(out.targets) ? out.targets.length : Object.keys(out.targets).length };
    }
    if (typeof out.detail === 'string') out = { ...out, detail: scrubAvailableList(out.detail, isVisible) };
  } else if (out && typeof out === 'object' && typeof out.detail === 'string') {
    out = { ...out, detail: scrubAvailableList(out.detail, isVisible) };
  }
  return { data: out };
}

/** "Unknown targets: x. Available: a, b" -> Available list cut to visible. */
function scrubAvailableList(text, isVisible) {
  return String(text).replace(/(Available:\s*)([^"}\n]*)/i, (_m, head, list) => {
    const kept = list.split(',').map((s) => s.trim()).filter(Boolean).filter((id) => isVisible(id));
    return head + kept.join(', ');
  });
}

/** Drop SSE events whose JSON data names a hidden target. */
function scrubNucleusSse(text, isVisible) {
  const events = String(text || '').split(/\n\n/);
  const kept = events.filter((ev) => {
    const dataLines = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    if (!dataLines.length) return true;
    let parsed;
    try { parsed = JSON.parse(dataLines.join('\n')); } catch { return true; }
    const tid = itemTargetId(parsed);
    return !(tid && !isVisible(tid));
  });
  return kept.join('\n\n');
}

/**
 * The exact 400 RepoBrain gives for a cross-repo query naming a target it
 * does not have (repobrain/portal/routes/query.py), with Available cut to
 * the caller's visible targets, so a hidden target reads as nonexistent.
 */
function unknownTargetsError(unknown, visibleIds) {
  return {
    detail: `Unknown targets: ${[...new Set(unknown)].join(', ')}. Available: ${[...new Set(visibleIds)].sort().join(', ')}`,
  };
}

/**
 * Plan a POST /api/query body for one caller, given every target id the
 * backend has. Returns { reject: { status, body } } (answer locally, never
 * forward) or { body }.
 */
function planCrossRepoQuery(body, allTargetIds, isVisible) {
  const visible = allTargetIds.filter((t) => isVisible(t));
  const visibleSet = new Set(visible);
  const b = body && typeof body === 'object' ? { ...body } : {};
  if (Array.isArray(b.targets) && b.targets.length) {
    const unknown = b.targets.filter((t) => !visibleSet.has(t));
    if (unknown.length) return { reject: { status: 400, body: unknownTargetsError(unknown, visible) } };
    return { body: b };
  }
  // No targets = "all targets" upstream: pin it to the visible set.
  if (visible.length !== allTargetIds.length) {
    if (!visible.length) {
      // An empty list would read as "all targets" upstream, so answer here
      // with the engine's own zero-target reply.
      return { reject: { status: 200, body: { question: b.question, targets_queried: [], snippets: [], notes: ['No targets available'] } } };
    }
    b.targets = [...visible].sort();
  }
  return { body: b };
}

module.exports = {
  RESTRICTED_TARGETS,
  PUBLIC_SHARED_TARGETS,
  instanceOwnerOrgId,
  createNucleusTargetOwnersStore,
  configureNucleusTargetOwners,
  getNucleusTargetOwners,
  makeTargetVisibility,
  makeTargetWriteAccess,
  checkCreate,
  classifyNucleusRequest,
  scrubNucleusJson,
  scrubNucleusSse,
  scrubAvailableList,
  normalisePath,
  planCrossRepoQuery,
  unknownTargetsError,
};
