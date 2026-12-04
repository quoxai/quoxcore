/**
 * BROWSERQ-P2 S7 (PHASE2_DESIGN section 4 "Approval card", D2-2, D2-6): bind a browser write's
 * approval to the exact element it will act on.
 *
 * Before a browser write is held for a human, its target is resolved read-only through ScreenCap's
 * browser_target_describe, under the VERIFIED caller org (never model input). The card then shows
 * the resolved target: ref, role, the page name only as {len, sha256, trace_ref}, origin, revision,
 * doc_id, snapshot_id and the masked crop screenshot id, plus the session trace_ref. The crop is
 * mandatory: a target ScreenCap cannot crop is refused target_crop_unavailable and no card is filed.
 *
 * The approval binds that target: the input that is stored (and approved, and later replayed by the
 * resume) names the resolved ref and expect_rev, so the approval fingerprint covers them. If the page
 * navigates or the element changes after approval, ScreenCap refuses the replay with stale_ref and
 * the next attempt needs a new card. A locator is pinned to the ref it resolved to, so it can never
 * re-target onto another element. A write that names its target only by selector, text or
 * description cannot be bound and is refused before anything is filed.
 */

'use strict';

const { digestPageString } = require('./browserBoundary.js');

const BROWSER_TARGET_WRITES = new Set(['browser_click', 'browser_type', 'browser_select', 'browser_fill_form']);

const REF_RE = /^e[1-9][0-9]{0,6}$/;
const LOCATOR_RE = /^(?:role|label|testid|text)=/;
const TRACE_REF_RE = /^btr_[0-9a-f]{8,64}$/;
const ID_RE = /^[A-Za-z0-9_.:%-]{1,256}$/;
const ROLE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

const has = (v) => v !== undefined && v !== null && v !== '';
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function bindError(code, message) {
  const e = new Error(`${code}: ${message}`);
  e.code = code;
  return e;
}

// Through the org-scoped browser_target_describe TOOL_DEF (withBrowserCallerOrg), the one ScreenCap call path:
// the session id is namespaced to the verified org from ctx, never chosen by the input.
function defaultDescribe(args, { orgId, agentId, userId }) {
  const def = require('./agentTools.js').TOOL_DEFS.browser_target_describe;
  if (!def || typeof def.execute !== 'function' || def.execute.browserCallerOrgScoped !== true) {
    throw new Error('browser_target_describe is not available as an org-scoped tool');
  }
  return def.execute(args, { orgId, agentId, userId });
}

function originOf(url) {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}

/**
 * Resolve one ref or locator. -> {target (card form), trace_ref}. Throws a coded error on anything
 * but one exact, well-formed target.
 */
async function resolveOne(spec, input, opts) {
  const args = {};
  if (has(input.session_id)) args.session_id = input.session_id;
  Object.assign(args, spec);
  if (has(input.snapshot_id)) args.snapshot_id = input.snapshot_id;
  let res;
  try {
    res = await opts.describe(args, { orgId: opts.orgId, agentId: opts.agentId || null, userId: opts.userId || null });
  } catch (err) {
    throw bindError('approval_target_unresolved', `the target could not be described (${(err && err.message) || 'error'}); nothing was filed.`);
  }
  if (!isObj(res) || res.success !== true) {
    const code = isObj(res) && typeof (res.code || res.error_code) === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(res.code || res.error_code)
      ? (res.code || res.error_code) : 'approval_target_unresolved';
    if (code === 'target_crop_unavailable') {
      throw bindError(code, 'no masked crop of the target could be taken, so the approval card would be blind; scroll the element into view and ask again. Nothing was filed.');
    }
    throw bindError(code, 'the browser target could not be resolved for the approval card; take a new snapshot and ask again. Nothing was filed.');
  }
  // The describe result went through the untrusted boundary: the target object is under
  // untrusted.fields. Only strictly shaped ids are read from it; the name only ever as a digest.
  const t = (isObj(res.untrusted) && isObj(res.untrusted.fields) && isObj(res.untrusted.fields.target))
    ? res.untrusted.fields.target : (isObj(res.target) ? res.target : null);
  const trace_ref = typeof res.trace_ref === 'string' && TRACE_REF_RE.test(res.trace_ref) ? res.trace_ref : null;
  const origin = originOf(res.url);
  if (!t || typeof t.ref !== 'string' || !REF_RE.test(t.ref) || !Number.isInteger(t.rev) || t.rev < 0
    || typeof t.doc_id !== 'string' || !ID_RE.test(t.doc_id) || !origin) {
    throw bindError('approval_target_unresolved', 'the browser target description was incomplete, so the approval cannot be bound to it. Nothing was filed.');
  }
  if (t.match_level !== 'exact' || (spec.ref && t.ref !== spec.ref)) {
    throw bindError('stale_ref', 'the element changed since it was seen; take a new snapshot and ask again. Nothing was filed.');
  }
  // VULCAN 6: the card names the element only as sha256(name), so the masked crop is what the human
  // actually looks at. No crop, no card: fail closed rather than file a card the human approves blind.
  const screenshot_id = typeof res.screenshot_id === 'string' && ID_RE.test(res.screenshot_id) ? res.screenshot_id : null;
  if (!screenshot_id) {
    throw bindError('target_crop_unavailable', 'no masked crop of the target could be taken, so the approval card would be blind; scroll the element into view and ask again. Nothing was filed.');
  }
  const target = {
    ref: t.ref,
    role: typeof t.role === 'string' && ROLE_RE.test(t.role) ? t.role : digestPageString(typeof t.role === 'string' ? t.role : '', trace_ref || undefined),
    name: digestPageString(typeof t.name === 'string' ? t.name : '', trace_ref || undefined),
    origin,
    rev: t.rev,
    doc_id: t.doc_id,
    tab_id: typeof t.tab_id === 'string' && ID_RE.test(t.tab_id) ? t.tab_id : null,
    snapshot_id: has(input.snapshot_id) && ID_RE.test(String(input.snapshot_id)) ? String(input.snapshot_id) : null,
    match_level: 'exact',
    screenshot_id,
  };
  return { target, trace_ref };
}

/**
 * -> { input: the input to store and approve (pinned to the resolved ref and revision),
 *      browser_target, trace_ref }
 * opts: { orgId (verified), agentId, userId, describe? (tests) }. Throws a coded Error.
 */
async function bindApprovalTarget(toolName, input, opts = {}) {
  const inp = isObj(input) ? input : {};
  if (!opts.orgId) throw bindError('org_required', 'a browser approval needs the verified caller organisation. Nothing was filed.');
  const o = { ...opts, describe: typeof opts.describe === 'function' ? opts.describe : defaultDescribe };

  if (toolName === 'browser_fill_form') {
    const fields = isObj(inp.fields) ? inp.fields : {};
    const keys = Object.keys(fields);
    if (!keys.length) throw bindError('approval_target_unbound', 'browser_fill_form names no fields. Nothing was filed.');
    const pinnedFields = {};
    const targets = [];
    let trace_ref = null;
    for (const k of keys) {
      let spec;
      if (REF_RE.test(k)) spec = { ref: k };
      else if (LOCATOR_RE.test(k)) spec = { locator: k };
      else throw bindError('approval_target_unbound', 'every field of a browser write that needs approval must be named by a ref (e42) or a locator (label="..."), so the approval binds the exact element. Nothing was filed.');
      const one = await resolveOne(spec, inp, o);
      if (Object.prototype.hasOwnProperty.call(pinnedFields, one.target.ref)) {
        throw bindError('ambiguous', 'two fields resolve to the same element. Nothing was filed.');
      }
      pinnedFields[one.target.ref] = fields[k];
      targets.push(one.target);
      trace_ref = trace_ref || one.trace_ref;
    }
    const origins = new Set(targets.map((t) => t.origin));
    if (origins.size !== 1) throw bindError('approval_target_unresolved', 'the fields resolved on different origins. Nothing was filed.');
    // S7 D2-2: one form, one page revision. The approval binds it (expect_rev) as well as the field refs.
    if (new Set(targets.map((t) => `${t.doc_id}#${t.rev}`)).size !== 1) {
      throw bindError('stale_ref', 'the page changed while the fields were being resolved; take a new snapshot and ask again. Nothing was filed.');
    }
    const rev = targets[0].rev;
    if (has(inp.expect_rev) && inp.expect_rev !== rev) {
      throw bindError('stale_ref', 'the page changed since the refs were taken (expect_rev is not the current revision); take a new snapshot and ask again. Nothing was filed.');
    }
    return {
      input: { ...inp, fields: pinnedFields, expect_rev: rev },
      browser_target: { tool: toolName, origin: targets[0].origin, rev, doc_id: targets[0].doc_id, snapshot_id: targets[0].snapshot_id, targets },
      trace_ref,
    };
  }

  const hasRef = has(inp.ref);
  const hasLoc = has(inp.locator);
  const otherTarget = has(inp.selector) || has(inp.description) || (toolName === 'browser_click' && has(inp.text));
  if (!hasRef && !hasLoc) {
    throw bindError('approval_target_unbound', `${toolName} that needs approval must name its element by ref (from browser_a11y_snapshot) or locator, so the approval binds that exact element. Nothing was filed.`);
  }
  if ((hasRef && hasLoc) || otherTarget) {
    throw bindError('locator_conflict', 'give one target: a ref or a locator, not several. Nothing was filed.');
  }
  if (hasRef && !REF_RE.test(String(inp.ref))) throw bindError('bad_ref', 'malformed ref. Nothing was filed.');
  const { target, trace_ref } = await resolveOne(hasRef ? { ref: String(inp.ref) } : { locator: String(inp.locator) }, inp, o);
  if (has(inp.expect_rev) && inp.expect_rev !== target.rev) {
    throw bindError('stale_ref', 'the page changed since the ref was taken (expect_rev is not the current revision); take a new snapshot and ask again. Nothing was filed.');
  }
  const pinned = { ...inp, ref: target.ref, expect_rev: target.rev };
  delete pinned.locator;
  return { input: pinned, browser_target: { tool: toolName, ...target }, trace_ref };
}

/** Card body lines: ids, origin and the name digest only (D2-6). */
function renderBrowserTargetMarkdown(bt, traceRef) {
  if (!isObj(bt)) return '';
  const line = (t) => {
    const role = typeof t.role === 'string' ? t.role : 'element';
    const name = isObj(t.name) ? `name sha256 ${String(t.name.sha256).slice(0, 12)} (${t.name.len} chars, page text kept in the trace)` : 'no name';
    return `- ${role} \`${t.ref}\` on ${t.origin}, revision ${t.rev}${t.snapshot_id ? `, snapshot ${t.snapshot_id}` : ''}; ${name}${t.screenshot_id ? `; masked crop ${t.screenshot_id}` : ''}`;
  };
  const targets = Array.isArray(bt.targets) ? bt.targets : [bt];
  return `\n\n**Browser target** (the approval runs only on this exact element at this revision; if the page changes it fails and asks again)\n${targets.map(line).join('\n')}${traceRef ? `\nTrace: \`${traceRef}\`` : ''}`;
}

module.exports = { bindApprovalTarget, renderBrowserTargetMarkdown, BROWSER_TARGET_WRITES };
