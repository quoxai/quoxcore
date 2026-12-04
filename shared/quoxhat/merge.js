/**
 * QUOXHAT merge-upgrade (2026-10-19): 3-way merge of a hat definition.
 *
 *   base   = the template snapshot the org's hat branched from (vM)
 *   ours   = the org's current hat definition
 *   theirs = the new template definition (vN)
 *
 * Rules:
 * - A template addition or removal the org did not touch is applied.
 * - The org's own additions and removals are kept.
 * - A true conflict (both sides changed the same thing differently, e.g. the
 *   org removed a bundle the template changed) keeps the org's choice and is
 *   recorded in `conflicts`.
 * - A template change to the authz block that would WIDEN authorization
 *   (a deny entry dropped, an allow entry added, restrictive -> permissive,
 *   an allow list removed) is never applied silently: it is held, the org's
 *   value stays, and it is recorded in `held`. Narrowing authz changes apply.
 *   Template removals of tools from presentation (explicit, bundles, reads)
 *   only narrow what is offered and are applied.
 *
 * Pure: no I/O. The store validates the result before writing it.
 */

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]));
  return v;
}
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const arr = (v) => (Array.isArray(v) ? v : []);

/**
 * 3-way merge of a string set. Template order first, then org additions. Records org changes against base.
 */
function mergeSet(path, base, ours, theirs, out) {
  const B = new Set(arr(base)); const O = new Set(arr(ours)); const T = new Set(arr(theirs));
  for (const x of O) if (!B.has(x)) out.org_changes.push({ path, item: x, change: 'added' });
  for (const x of B) if (!O.has(x)) out.org_changes.push({ path, item: x, change: 'removed' });
  // Template order first (so an untouched hat merges to exactly the template), then org additions.
  const result = [];
  for (const x of arr(theirs)) {
    if (result.includes(x)) continue;
    if (B.has(x) && !O.has(x)) continue; // org removal kept
    if (!B.has(x) && !O.has(x)) out.template_added.push({ path, item: x });
    result.push(x);
  }
  for (const x of arr(ours)) {
    if (result.includes(x)) continue;
    if (B.has(x) && !T.has(x)) { out.template_removed.push({ path, item: x }); continue; } // template removal, org untouched
    result.push(x); // org addition
  }
  return result;
}

/** 3-way merge of a scalar or opaque value. */
function mergeValue(path, base, ours, theirs, out) {
  const oursChanged = !same(base, ours);
  const theirsChanged = !same(base, theirs);
  if (oursChanged) out.org_changes.push({ path, change: 'changed', from: clone(base), to: clone(ours) });
  if (!theirsChanged) return clone(ours);
  if (!oursChanged) { out.template_changed.push({ path, from: clone(base), to: clone(theirs) }); return clone(theirs); }
  if (same(ours, theirs)) return clone(ours);
  out.conflicts.push({ path, base: clone(base), ours: clone(ours), theirs: clone(theirs), resolution: 'kept_org' });
  return clone(ours);
}

function mergeBundles(base, ours, theirs, out) {
  const byKey = (list) => new Map(arr(list).filter(b => b && b.key).map(b => [b.key, b]));
  const B = byKey(base); const O = byKey(ours); const T = byKey(theirs);
  const result = [];
  const order = [...arr(theirs).map(b => b?.key), ...arr(ours).map(b => b?.key)].filter(Boolean);
  const seen = new Set();
  for (const key of order) {
    if (seen.has(key)) continue;
    seen.add(key);
    const b = B.get(key); const o = O.get(key); const t = T.get(key);
    const path = `tools.bundles.${key}`;
    if (b && o && t) {
      const merged = { ...clone(t), ...clone(o) };
      merged.name = mergeValue(`${path}.name`, b.name, o.name, t.name, out);
      merged.tools = mergeSet(`${path}.tools`, b.tools, o.tools, t.tools, out);
      result.push(merged);
    } else if (b && o && !t) {
      if (same(b, o)) { out.template_removed.push({ path, item: key }); continue; }
      out.conflicts.push({ path, base: clone(b), ours: clone(o), theirs: null, resolution: 'kept_org', reason: 'template removed a bundle the org edited' });
      result.push(clone(o));
    } else if (b && !o && t) {
      out.org_changes.push({ path, item: key, change: 'removed' });
      if (!same(b, t)) out.conflicts.push({ path, base: clone(b), ours: null, theirs: clone(t), resolution: 'kept_org', reason: 'org removed a bundle the template changed' });
      // org removal kept either way
    } else if (b && !o && !t) {
      out.org_changes.push({ path, item: key, change: 'removed' });
    } else if (!b && o && t) {
      out.org_changes.push({ path, item: key, change: 'added' });
      if (!same(o, t)) out.conflicts.push({ path, base: null, ours: clone(o), theirs: clone(t), resolution: 'kept_org', reason: 'org and template both added this bundle differently' });
      result.push(clone(o));
    } else if (!b && o && !t) {
      out.org_changes.push({ path, item: key, change: 'added' });
      result.push(clone(o));
    } else if (!b && !o && t) {
      out.template_added.push({ path, item: key });
      result.push(clone(t));
    }
  }
  return result;
}

/**
 * The authz block. Never widen silently: compute the 3-way result, then
 * compare it with ours; any widening that came from the template is held.
 */
function mergeAuthz(base, ours, theirs, out) {
  const mergedFields = {};
  const b = base || null; const o = ours || null; const t = theirs || null;
  if (!b && !o && !t) return undefined;
  const g = (x, k) => (x ? x[k] : undefined);
  const mode = mergeValue('authz.mode', g(b, 'mode'), g(o, 'mode'), g(t, 'mode'), out);
  const listOrUndef = (path, k) => {
    const anyHas = [b, o, t].some(x => x && x[k] !== undefined);
    if (!anyHas) return undefined;
    const presence = mergeValue(`${path}#present`, g(b, k) !== undefined, g(o, k) !== undefined, g(t, k) !== undefined, { org_changes: [], conflicts: [], template_changed: [] });
    if (!presence) return undefined;
    return mergeSet(path, g(b, k), g(o, k), g(t, k), out);
  };
  const allow = listOrUndef('authz.allow', 'allow');
  const deny = listOrUndef('authz.deny', 'deny');
  if (mode !== undefined) mergedFields.mode = mode;
  if (allow !== undefined) mergedFields.allow = allow;
  if (deny !== undefined) mergedFields.deny = deny;
  if (o) for (const k of Object.keys(o)) if (!['mode', 'allow', 'deny'].includes(k)) mergedFields[k] = clone(o[k]);

  // Widening check against ours (the org's live authorization).
  const restrictive = (x) => !!x && x.mode === 'restrictive';
  const widened = [];
  if (restrictive(o) && !restrictive(mergedFields)) widened.push('authz.mode');
  const oDeny = arr(g(o, 'deny')); const mDeny = arr(mergedFields.deny);
  const droppedDeny = oDeny.filter(x => !mDeny.includes(x));
  if (droppedDeny.length) widened.push('authz.deny');
  if (Array.isArray(g(o, 'allow'))) {
    if (!Array.isArray(mergedFields.allow)) widened.push('authz.allow');
    else if (mergedFields.allow.some(x => !g(o, 'allow').includes(x))) widened.push('authz.allow');
  }
  if (widened.length) {
    out.held.push({ path: 'authz', fields: widened, ours: clone(o), theirs: clone(t), resolution: 'kept_org', reason: 'template change would widen authorization' });
    for (const list of ['template_changed', 'template_added', 'template_removed']) {
      out[list] = out[list].filter(e => !String(e.path).startsWith('authz'));
    }
    return o ? clone(o) : undefined;
  }
  return Object.keys(mergedFields).length ? mergedFields : undefined;
}

const TOOL_SET_KEYS = ['explicit', 'on_demand_reads', 'connector_families'];

export function mergeHatDefinitions({ base, ours, theirs }) {
  const out = { org_changes: [], template_added: [], template_removed: [], template_changed: [], conflicts: [], held: [] };
  const b = base || {}; const o = ours || {}; const t = theirs || {};
  const result = {};
  const keys = new Set([...Object.keys(t), ...Object.keys(o), ...Object.keys(b)]);
  for (const k of keys) {
    if (k === 'tools') {
      const bt = b.tools || {}; const ot = o.tools || {}; const tt = t.tools || {};
      const tools = {};
      const tkeys = new Set([...Object.keys(tt), ...Object.keys(ot), ...Object.keys(bt)]);
      for (const tk of tkeys) {
        let v;
        if (TOOL_SET_KEYS.includes(tk)) {
          if (bt[tk] === undefined && ot[tk] === undefined && tt[tk] === undefined) continue;
          v = mergeSet(`tools.${tk}`, bt[tk], ot[tk], tt[tk], out);
        } else if (tk === 'bundles') {
          v = mergeBundles(bt.bundles, ot.bundles, tt.bundles, out);
        } else {
          v = mergeValue(`tools.${tk}`, bt[tk], ot[tk], tt[tk], out);
        }
        if (v !== undefined) tools[tk] = v;
      }
      result.tools = tools;
    } else if (k === 'agents') {
      const ba = b.agents || {}; const oa = o.agents || {}; const ta = t.agents || {};
      const agents = {};
      for (const ak of new Set([...Object.keys(ta), ...Object.keys(oa), ...Object.keys(ba)])) {
        const v = ak === 'specialists'
          ? mergeSet('agents.specialists', ba[ak], oa[ak], ta[ak], out)
          : mergeValue(`agents.${ak}`, ba[ak], oa[ak], ta[ak], out);
        if (v !== undefined) agents[ak] = v;
      }
      result.agents = agents;
    } else if (k === 'authz') {
      const v = mergeAuthz(b.authz, o.authz, t.authz, out);
      if (v !== undefined) result.authz = v;
    } else if (k === 'budgets' || k === 'selection' || k === 'transitions') {
      const bo = b[k] || {}; const oo = o[k]; const to = t[k] || {};
      if (oo === undefined && b[k] !== undefined) {
        // org dropped the whole block: keep that choice
        out.org_changes.push({ path: k, change: 'removed' });
        continue;
      }
      const obj = {};
      for (const sk of new Set([...Object.keys(to), ...Object.keys(oo || {}), ...Object.keys(bo)])) {
        const v = mergeValue(`${k}.${sk}`, bo[sk], (oo || {})[sk], to[sk], out);
        if (v !== undefined) obj[sk] = v;
      }
      if (Object.keys(obj).length || oo !== undefined || t[k] !== undefined) result[k] = obj;
    } else {
      const v = mergeValue(k, b[k], o[k], t[k], out);
      if (v !== undefined) result[k] = v;
    }
  }
  return { definition: result, ...out };
}
