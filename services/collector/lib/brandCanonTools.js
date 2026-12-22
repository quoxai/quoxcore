'use strict';
/**
 * CO P2 (docs/BRAND_CANON_P2_CONTRACT.md "Tools"): BRANDO's brand profile chat tools.
 *
 *   brand_list    GET  auth /api/orgs/:org/brands                          read
 *   brand_show    GET  auth /api/orgs/:org/brands/:brand/resolve           read (effective facets + rules, layers, sources)
 *   brand_gaps    GET  auth /api/orgs/:org/brands/:brand/coverage?depth=   read (coverage map + next questions)
 *   brand_history GET  auth /api/orgs/:org/brands/:brand/history           read (saved revisions, newest first; `quox brand history`)
 *   brand_check   POST auth /api/orgs/:org/brands/:brand/check             read (runs the checker; 429/422 in plain words)
 *   brand_ingest  POST collector /api/v1/brand/ingest                      proposals only, writes nothing
 *   brand_record  GET  auth /api/orgs/:org/brands/:brand + PUT .../definition   writes facet entries the PERSON stated
 *                                                                          or explicitly accepted, merged
 *   brand_create  POST auth /api/orgs/:org/brands                          creates a brand named in the person's own words
 *                                                                          (CONTENT-OPS follow-up: 'set up our brand' on an org with none)
 *
 * brand_record and brand_create are HELD for a person (VULCAN 2026-12-08): each call files ONE approval card through the
 * shared gate and writes only on the caller's next turn once a person approved it (see "the hold" below).
 *
 * Every call carries the caller's own bearer (ctx.token; on a Claude CLI turn the held session bearer, because
 * every name here is in OBO_TOOLS, lib/turnBearerStore.js). So the routes' own gates apply exactly as for
 * `quox brand`: brandq licence, org membership, ORG_MANAGE_SETTINGS on the write. No new service-key write path.
 *
 * The write rule (the governance line), enforced in brand_record before any call:
 *  - every entry carries a short quote of the person's words; one entry without one refuses the whole call;
 *  - basis 'stated'            -> confirmed:true, source { kind:'answer', ref: question id or 'chat', quote };
 *  - basis 'accepted_proposal' -> confirmed:false (a guess), keeping the proposal's own source (url|doc|text|posts|inferred);
 *  - a guess never replaces a confirmed entry or a plain P0 value (same rule as the CLI's mergeFacetEntries);
 *    a confirmed entry is replaced only by a new stated answer.
 * Rule changes (add / disable / enable, defaults) are deliberately absent: they stay CLI/admin actions in P2.
 */

const AUTH_BASE = () => process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
const COLLECTOR_SELF = () => `http://127.0.0.1:${process.env.COLLECTOR_PORT || process.env.PORT || 9848}`;
const TIMEOUT_MS = 15000;
const INGEST_TIMEOUT_MS = 120000; // fetch (3 hops x 10 s) + stylesheets + one model call
const FACETS = Object.freeze(['identity', 'market', 'personality', 'voice', 'visual', 'motion', 'channels', 'facts']);
const DEPTHS = Object.freeze(['quick', 'fine-tune', 'deep']);
const PROPOSAL_KINDS = Object.freeze(['url', 'doc', 'text', 'posts', 'inferred']);
const MAX_ENTRIES = 50;
const MAX_QUOTE = 280;
const MAX_KEY = 64;
const MAX_REF = 128;
const MAX_INGEST_TEXT = 200000;

const BRAND_TOOL_NAMES = Object.freeze(['brand_list', 'brand_show', 'brand_gaps', 'brand_check', 'brand_ingest', 'brand_record', 'brand_create', 'brand_history']);
const HISTORY_DEFAULT_LIMIT = 20;
const HISTORY_MAX_LIMIT = 100;
const REVISION_FIELDS = Object.freeze(['revision', 'created_at', 'created_by', 'change_reason', 'digest']);

function needOrgAndUser(ctx, tool) {
  if (!ctx || !ctx.orgId || !ctx.token) {
    return { success: false, error: 'org_context_required', message: `${tool} needs an authenticated user session with organization context.` };
  }
  return null;
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Plain words for the routes' refusal shapes. */
function plainError(status, body, { brand } = {}) {
  const code = (body && body.error) || `HTTP ${status}`;
  let message;
  if (status === 402 || code === 'LICENSE_REQUIRED') {
    message = 'BrandQ is not licensed for this organisation, so its brand profile cannot be read or changed here.';
  } else if (status === 401) {
    message = 'Your session could not be used for this brand request (it may have expired). Ask again to start a new turn.';
  } else if (code === 'insufficient_permissions') {
    message = 'You do not have permission to change the brand: it needs the manage-settings permission in this organisation. Reading and checking still work.';
  } else if (code === 'brand_not_found' || code === 'brand_or_revision_not_found') {
    message = `No brand called '${brand || '?'}' in this organisation. brand_list shows the brands there are.`;
  } else if (code === 'check_busy') {
    message = 'The brand checker is busy right now (too many checks are running for this organisation), so the text was not judged. Try again in a couple of seconds.';
  } else if (code === 'check_timeout') {
    message = 'The check timed out on one of the brand\'s pattern rules and failed closed, so the text was not judged on brand. A rule\'s pattern may need simplifying.';
  } else if (code === 'text_too_large') {
    message = `That text is too long to check in one go (the limit is ${body && body.max_chars ? body.max_chars : 'the route limit'} characters). Check it in parts.`;
  } else if (code === 'conflict') {
    message = `A brand with that name or short name already exists here${body && body.message ? ` (${body.message})` : ''}. brand_list shows it.`;
  } else if (code === 'invalid_brand') {
    const errs = Array.isArray(body && body.validation_errors) ? body.validation_errors.join('; ') : '';
    message = `The brand refused the change${errs ? `: ${errs}` : '.'}`;
  } else if (code === 'invalid_depth') {
    message = `Depth must be one of ${DEPTHS.join(', ')}.`;
  } else if (body && typeof body.message === 'string' && body.message) {
    message = body.message;
  } else {
    message = `The brand service answered ${status} (${code}).`;
  }
  return { success: false, status, error: code, message };
}

async function call(method, url, ctx, { body, timeoutMs = TIMEOUT_MS, brand } = {}) {
  const headers = { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { failed: { success: false, error: `${method} ${new URL(url).pathname} failed: ${(err && err.message) || 'no answer'}` } };
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) return { failed: plainError(resp.status, data, { brand }) };
  if (!data || typeof data !== 'object') return { failed: { success: false, status: resp.status, error: `${method} ${new URL(url).pathname} returned no body` } };
  return { data };
}

const orgPath = (ctx) => `${AUTH_BASE()}/api/orgs/${encodeURIComponent(ctx.orgId)}`;
const brandPath = (ctx, brand) => `${orgPath(ctx)}/brands/${encodeURIComponent(brand)}`;

/** The brand named in the input, else the org's default brand. */
async function pickBrand(input, ctx) {
  const named = str(input && input.brand);
  if (named) {
    if (named.length > MAX_REF) return { failed: { success: false, error: 'invalid_brand_ref', message: 'brand must be one brand slug or id from brand_list.' } };
    return { brand: named };
  }
  const r = await call('GET', `${orgPath(ctx)}/brands`, ctx);
  if (r.failed) return r;
  const brands = Array.isArray(r.data.brands) ? r.data.brands : [];
  const def = brands.find((b) => b && b.is_default) || null;
  if (!def) {
    return { failed: { success: false, error: 'no_brand', message: brands.length ? 'This organisation has brands but none is the default: name one (brand_list shows them).' : 'This organisation has no brand yet. Ask the person what the brand is called and create it with brand_create (their own words), then fill it in.' } };
  }
  return { brand: def.slug || def.id };
}

// ── facet entry merge (the CLI's rule, cli/lib/commands/brand.js mergeFacetEntries) ──
const isEntry = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  && Object.prototype.hasOwnProperty.call(v, 'value') && Object.prototype.hasOwnProperty.call(v, 'confirmed');
const isConfirmedValue = (v) => (v === undefined || v === null ? false : (isEntry(v) ? v.confirmed === true : true));

function mergeFacetEntries(definition, entries) {
  const def = structuredClone(definition && typeof definition === 'object' ? definition : {});
  if (!def.facets || typeof def.facets !== 'object' || Array.isArray(def.facets)) def.facets = {};
  let written = 0;
  const refused = [];
  for (const { facet, key, entry } of entries) {
    if (!def.facets[facet] || typeof def.facets[facet] !== 'object' || Array.isArray(def.facets[facet])) def.facets[facet] = {};
    const f = def.facets[facet];
    if (entry.confirmed !== true && isConfirmedValue(f[key])) { refused.push({ facet, key, reason: 'confirmed' }); continue; }
    f[key] = entry;
    written++;
  }
  return { definition: def, written, refused };
}

const hasValue = (v) => v !== undefined && v !== null && !(typeof v === 'string' && !v.trim());

/** Validate brand_record input and build the entries. Returns { entries } or { refused } (no call made). */
function buildRecordEntries(input, now = new Date().toISOString()) {
  const basis = input && input.basis;
  if (basis !== 'stated' && basis !== 'accepted_proposal') {
    return { refused: { success: false, error: 'invalid_basis', message: "basis must be 'stated' (the person typed it in this conversation) or 'accepted_proposal' (the person explicitly accepted a brand_ingest proposal)." } };
  }
  const raw = input && input.entries;
  if (!Array.isArray(raw) || raw.length === 0) return { refused: { success: false, error: 'entries_required', message: 'entries must list at least one facet entry.' } };
  if (raw.length > MAX_ENTRIES) return { refused: { success: false, error: 'too_many_entries', message: `At most ${MAX_ENTRIES} entries per call.` } };
  for (const [i, e] of raw.entries()) {
    const facet = e && e.facet;
    const key = e && typeof e.key === 'string' ? e.key.trim() : '';
    if (!FACETS.includes(facet) || !key || key.length > MAX_KEY || !hasValue(e.value)) {
      return { refused: { success: false, error: 'invalid_entry', message: `Entry ${i + 1} needs a facet (${FACETS.join(', ')}), a key and a value.` } };
    }
  }
  const unquoted = raw.filter((e) => !str(e.quote)).map((e) => `${e.facet}.${String(e.key).trim()}`);
  if (unquoted.length) {
    return { refused: { success: false, error: 'quote_required', message: `Nothing was written: every entry needs a short quote of the person's own words from this conversation. Missing for ${unquoted.join(', ')}.` } };
  }
  const entries = [];
  for (const e of raw) {
    const facet = e.facet;
    const key = e.key.trim();
    const quote = str(e.quote).slice(0, MAX_QUOTE);
    if (basis === 'stated') {
      const ref = (str(e.question_id) || 'chat').slice(0, MAX_REF);
      entries.push({ facet, key, entry: { value: e.value, source: { kind: 'answer', ref, quote }, confidence: 1, confirmed: true, updated_at: now } });
    } else {
      const s = e.source && typeof e.source === 'object' ? e.source : null;
      if (!s || !PROPOSAL_KINDS.includes(s.kind) || !str(s.ref)) {
        return { refused: { success: false, error: 'proposal_source_required', message: `An accepted proposal keeps the source brand_ingest gave it (kind ${PROPOSAL_KINDS.join(', ')} and its ref). Missing or wrong for ${facet}.${key}. If the person said it themselves, record it with basis 'stated'.` } };
      }
      const source = { kind: s.kind, ref: str(s.ref).slice(0, 2048) };
      if (str(s.quote)) source.quote = str(s.quote).slice(0, MAX_QUOTE);
      const c = Number(e.confidence);
      const confidence = Number.isFinite(c) && c >= 0 && c <= 1 ? c : 0.5;
      entries.push({ facet, key, entry: { value: e.value, source, confidence, confirmed: false, updated_at: now } });
    }
  }
  return { basis, entries, firstQuote: str(raw[0].quote) };
}

// CONTENT-OPS 2026-12-08 (VULCAN): always the server's own words, never an agent-supplied summary, which would sit
// outside what the person approved.
function changeReason(input, basis, firstQuote, n) {
  const summary = `${basis === 'stated' ? 'stated' : 'accepted'} ${n === 1 ? '1 entry' : `${n} entries`}: "${firstQuote}"`;
  return `chat: ${summary}`.slice(0, 200);
}

/** Every given value must appear in the person's own words (case-insensitive); a name BRANDO made up is refused. */
function notInQuote(quote, values) {
  const q = quote.toLowerCase();
  return values.filter((v) => !q.includes(String(v).toLowerCase()));
}

const MAX_NAME = 120;
const MAX_DOMAINS = 10;

/**
 * The brand_record write itself (validate, GET the brand, merge by the write rule, PUT the definition as the caller).
 * Exported so the write rule is pinned on its own (test/brandCanonTools.test.js).
 */
async function writeBrandRecord(input, ctx) {
  const refused = needOrgAndUser(ctx, 'brand_record');
  if (refused) return refused;
  const built = buildRecordEntries(input);
  if (built.refused) return built.refused;
  const p = await pickBrand(input, ctx);
  if (p.failed) return p.failed;
  const cur = await call('GET', brandPath(ctx, p.brand), ctx, { brand: p.brand });
  if (cur.failed) return cur.failed;
  const merged = mergeFacetEntries(cur.data.definition, built.entries);
  if (!merged.written) {
    return {
      success: false,
      error: 'nothing_written',
      refused: merged.refused,
      message: 'Nothing was written: each of those already has a confirmed answer, and a guess never replaces a confirmed answer. Only a new answer the person states can replace it.',
    };
  }
  const put = await call('PUT', `${brandPath(ctx, p.brand)}/definition`, ctx, {
    body: { definition: merged.definition, change_reason: changeReason(input, built.basis, built.firstQuote, merged.written) },
    brand: p.brand,
  });
  if (put.failed) return put.failed;
  return {
    success: true,
    brand: p.brand,
    basis: built.basis,
    written: merged.written,
    refused: merged.refused,
    revision: put.data.revision ?? (put.data.brand && put.data.brand.current_revision),
    digest: put.data.digest,
  };
}

/** brand_create's own-words check. Returns { name, slug, domains, quote } or { refused } (no call made). */
function validateCreate(input) {
  const quote = str(input && input.quote);
  if (!quote) return { refused: { success: false, error: 'quote_required', message: "Nothing was created: give a short quote of the person's own words naming the brand." } };
  const name = str(input.name);
  if (!name || name.length > MAX_NAME) return { refused: { success: false, error: 'name_required', message: 'Ask the person what the brand is called; a brand needs a name.' } };
  const slug = str(input.slug);
  const domains = Array.isArray(input.domains) ? input.domains.map(str).filter(Boolean).slice(0, MAX_DOMAINS) : [];
  const missing = notInQuote(quote, [name, ...(slug ? [slug] : []), ...domains]);
  if (missing.length) {
    return { refused: { success: false, error: 'not_in_quote', message: `Nothing was created: ${missing.map((m) => `'${m}'`).join(', ')} is not in the person's own words. Use the name (and domains) exactly as they said them, or ask them.` } };
  }
  return { name, slug, domains, quote };
}

/** The brand_create write itself (POST auth brands as the caller). Exported so the own-words rule is pinned on its own. */
async function writeBrandCreate(input, ctx) {
  const refused = needOrgAndUser(ctx, 'brand_create');
  if (refused) return refused;
  const v = validateCreate(input);
  if (v.refused) return v.refused;
  const body = { name: v.name, change_reason: `chat: created "${v.quote}"`.slice(0, 200) };
  if (v.slug) body.slug = v.slug.slice(0, MAX_REF);
  if (v.domains.length) body.domains = v.domains;
  const r = await call('POST', `${orgPath(ctx)}/brands`, ctx, { body, brand: v.slug || v.name });
  if (r.failed) return r.failed;
  return { success: true, brand: r.data.brand, revision: r.data.revision, digest: r.data.digest };
}

// ── the hold (VULCAN 2026-12-08, owner rule "no agent changes the brand; a person decides") ──
// brand_record and brand_create are in AGENT_ALWAYS_PROPOSE_TOOLS (never DIRECT_REQUEST_OK_TOOLS): every call files ONE
// approval card through the shared boundary (approvalGate.withApprovalGate), the same one content_queue uses. Nothing in
// this file decides approval. The brand routes need the caller's own bearer (ORG_MANAGE_SETTINGS on the write), which
// only their live turn carries, so the tools are CALLER_SESSION_RESUME_TOOLS (toolApprovalStore.js): the inbox resume
// records the person's yes and the write runs on the caller's next turn, re-invoked with _approvalId, once, bound by
// the gate to the approved input (fingerprint), the tool, the org and (checked here) the person who asked.

const mdEscape = (s) => String(s ?? '').replace(/[\\`*_[\]<>|#]/g, (c) => `\\${c}`);
const clipText = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const showValue = (v) => clipText(typeof v === 'string' ? v : JSON.stringify(v), 300);

/** The gate input for brand_record: the fields being written, in a fixed shape (so a re-call fingerprints the same). */
async function recordGateInput(input, ctx) {
  const built = buildRecordEntries(input);
  if (built.refused) return { refused: built.refused };
  const p = await pickBrand(input, ctx);
  if (p.failed) return { refused: p.failed };
  const entries = input.entries.map((e) => {
    const out = { facet: e.facet, key: e.key.trim(), value: e.value, quote: str(e.quote) };
    if (built.basis === 'stated') {
      if (str(e.question_id)) out.question_id = str(e.question_id);
    } else {
      const s = e.source;
      out.source = { kind: s.kind, ref: str(s.ref), ...(str(s.quote) ? { quote: str(s.quote) } : {}) };
      const c = Number(e.confidence);
      if (Number.isFinite(c) && c >= 0 && c <= 1) out.confidence = c;
    }
    return out;
  });
  const gi = { brand: p.brand, basis: built.basis, entries };
  // CONTENT-OPS 2026-12-08: no agent free text in what the person approves; the revision reason is the server's own
  // (changeReason), so a resume that re-sends the same entries matches the approval (ev_mxervlhw_c87200).
  return { gateInput: gi };
}

/** The gate input for brand_create: name, short name, domains and the quoted words. */
function createGateInput(input) {
  const v = validateCreate(input);
  if (v.refused) return { refused: v.refused };
  const gi = { name: v.name, quote: v.quote };
  if (v.slug) gi.slug = v.slug;
  if (v.domains.length) gi.domains = v.domains;
  return { gateInput: gi };
}

/**
 * An approval id presented on a call must be this person's own card for this tool in this org. Checked before the gate
 * (so another person's call cannot burn the asker's approval) and again in the effect. null when it is.
 */
function approvalNotTheirs(tool, approvalId, ctx) {
  if (!approvalId) return null;
  const row = require('./toolApprovalStore.js').getByApprovalId(String(approvalId));
  if (!row) return null; // an unknown id is answered by the gate itself
  if (row.tool_name !== tool || String(row.org_id || '') !== String(ctx.orgId)
    || !row.user_id || String(row.user_id) !== String(ctx.userId || '')) {
    return { success: false, error: 'approval_user_mismatch', written: false, message: `Nothing was written: that approval was given for another person's ${tool} request; it runs only in their own session.` };
  }
  return null;
}

/** Run one held brand write through the shared gate. */
async function heldBrandWrite(tool, input, ctx, buildGateInput, write) {
  const gateInput = {};
  const approvalId = input && typeof input._approvalId === 'string' && input._approvalId ? input._approvalId : null;
  // Runs INSIDE withApprovalGate before any card and before any approved run: it can only refuse.
  const preCardRefusal = async () => {
    const refused = needOrgAndUser(ctx, tool);
    if (refused) return refused;
    if (!ctx.userId) return { success: false, error: 'org_context_required', message: `${tool} needs a signed-in person with organisation context.` };
    const theirs = approvalNotTheirs(tool, approvalId, ctx);
    if (theirs) return theirs;
    const built = await buildGateInput(input || {}, ctx);
    if (built.refused) return built.refused;
    Object.assign(gateInput, built.gateInput, approvalId ? { _approvalId: approvalId } : {});
    return null;
  };
  const effect = async () => {
    const claimed = (ctx && ctx._claimedApproval) || {};
    const id = gateInput._approvalId || claimed.approval_id || null;
    if (!id) return { success: false, error: 'no_approval', written: false, message: 'Nothing was written: no approval from a person covers this brand change.' };
    const theirs = approvalNotTheirs(tool, id, ctx);
    if (theirs) return theirs;
    const { _approvalId, ...fields } = gateInput;
    return write(fields, ctx);
  };
  const res = await require('./approvalGate').withApprovalGate(tool, gateInput, effect, ctx || {}, { preCardRefusal });
  if (res && res.pending) {
    const verb = tool === 'brand_create' ? 'create it' : 'write it';
    return {
      ...res,
      written: false,
      message: `${res.message || 'Approval required.'} Nothing has been written to the brand. A person decides: once they approve the card, call ${tool} again with the same input plus _approvalId to ${verb} once, as you.`,
    };
  }
  return res;
}

/** The approval card for brand_record / brand_create: what would be written, to which brand, in the person's words. */
function describeBrandProposal(toolName, input = {}, ctx = {}) {
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  if (toolName === 'brand_create') {
    const name = str(input.name);
    if (!name || !str(input.quote)) throw new Error('approval_undescribed: brand_create names no brand or quote (refused before anything was filed)');
    const lines = [
      `**${agentLabel}** asks to create a brand in this organisation (it becomes the default if it is the first).`,
      '',
      `- Name: ${mdEscape(name)}`,
      ...(str(input.slug) ? [`- Short name: ${mdEscape(input.slug)}`] : []),
      ...(Array.isArray(input.domains) && input.domains.length ? [`- Domains: ${input.domains.map(mdEscape).join(', ')}`] : []),
      '',
      'In the person\'s own words:',
      `> ${mdEscape(str(input.quote))}`,
      '',
      'Approving this creates exactly this brand once; any other name needs a new approval.',
    ];
    return {
      targetId: `brand:${name}`,
      reason: '',
      title: `${agentLabel} proposes: create the brand ${clipText(name, 60)}`,
      bodyMd: lines.join('\n'),
      what: { action: 'create a brand', target: `brand ${name}`, summary: clipText(`create the brand ${name}`, 200) },
    };
  }
  const brand = str(input.brand);
  const entries = Array.isArray(input.entries) ? input.entries : [];
  if (!brand || !entries.length) throw new Error('approval_undescribed: brand_record names no brand or entries (refused before anything was filed)');
  const basisText = input.basis === 'stated' ? 'answers the person stated (written as confirmed)' : 'proposals the person accepted (written as guesses, keeping their source)';
  const lines = [
    `**${agentLabel}** asks to write ${entries.length === 1 ? '1 entry' : `${entries.length} entries`} to the brand **${mdEscape(brand)}**: ${basisText}.`,
    '',
  ];
  for (const e of entries) {
    lines.push(`- ${mdEscape(`${e.facet}.${e.key}`)} = ${mdEscape(showValue(e.value))}`);
    lines.push(`  > ${mdEscape(clipText(String(e.quote || ''), MAX_QUOTE))}`);
    if (e.source && e.source.ref) lines.push(`  source: ${mdEscape(e.source.kind)} ${mdEscape(clipText(String(e.source.ref), 200))}`);
  }
  lines.push('', 'Approving this writes exactly these values once; any other value needs a new approval. A guess never replaces a confirmed answer.');
  const paths = entries.map((e) => `${e.facet}.${e.key}`).join(', ');
  return {
    targetId: `brand:${brand}`,
    reason: '',
    title: `${agentLabel} proposes: change the brand ${clipText(brand, 40)} (${clipText(paths, 80)})`,
    bodyMd: lines.join('\n'),
    what: { action: 'write brand facet entries', target: `brand ${brand}`, summary: clipText(`write ${paths} to the brand ${brand}`, 200) },
  };
}

const BRAND_PARAM = { brand: { type: 'string', description: "The brand's slug or id (from brand_list). Omit for the organisation's default brand." } };

const BRAND_CANON_TOOLS = {
  brand_list: {
    name: 'brand_list',
    description: "List this organisation's brands: id, slug, name, domains, which one is the default, current revision and when it changed. Read-only.",
    input_schema: { type: 'object', properties: {}, required: [] },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'brand_list');
      if (refused) return refused;
      const r = await call('GET', `${orgPath(ctx)}/brands`, ctx);
      if (r.failed) return r.failed;
      if (!Array.isArray(r.data.brands)) return { success: false, error: 'GET brands returned no brand list' };
      return { success: true, brands: r.data.brands };
    },
  },

  brand_show: {
    name: 'brand_show',
    description: "Show a brand as it applies: the effective facets (identity, market, personality, voice, visual, motion, channels, facts) with the layer each value came from, each entry's source and whether it is confirmed or a guess, and the rules in force with their layer (default, brand, audience, channel) plus any disabled. Optionally for one audience and/or channel. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        ...BRAND_PARAM,
        audience: { type: 'string', description: 'Apply this audience layer (an audience id the brand defines).' },
        channel: { type: 'string', description: 'Apply this channel layer (a channel id the brand defines).' },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'brand_show');
      if (refused) return refused;
      const p = await pickBrand(input, ctx);
      if (p.failed) return p.failed;
      const sp = new URLSearchParams();
      for (const k of ['audience', 'channel']) if (str(input && input[k])) sp.set(k, str(input[k]).slice(0, MAX_REF));
      const qs = sp.toString() ? `?${sp.toString()}` : '';
      const r = await call('GET', `${brandPath(ctx, p.brand)}/resolve${qs}`, ctx, { brand: p.brand });
      if (r.failed) return r.failed;
      return { success: true, brand: p.brand, ...r.data };
    },
  },

  brand_history: {
    name: 'brand_history',
    description: "A brand's saved versions (revisions), newest first: revision number, when it was saved, who saved it, the change reason and the content digest, plus the total count of saved versions. Use this for 'how many versions', 'what changed when' or 'who last changed the brand'; brand_show only shows the current one. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        brand: { type: 'string', description: "The brand's slug or id (from brand_list)." },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_MAX_LIMIT, description: `How many of the newest revisions to return (default ${HISTORY_DEFAULT_LIMIT}, max ${HISTORY_MAX_LIMIT}). The total count is always given.` },
      },
      required: ['brand'],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'brand_history');
      if (refused) return refused;
      const brand = str(input && input.brand);
      if (!brand) return { success: false, error: 'brand_required', message: 'Name the brand whose versions to list (brand_list shows the brands there are).' };
      if (brand.length > MAX_REF) return { success: false, error: 'invalid_brand_ref', message: 'brand must be one brand slug or id from brand_list.' };
      const rawLimit = input && input.limit;
      let limit = HISTORY_DEFAULT_LIMIT;
      if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > HISTORY_MAX_LIMIT) {
          return { success: false, error: 'invalid_limit', message: `limit must be a whole number from 1 to ${HISTORY_MAX_LIMIT}.` };
        }
        limit = rawLimit;
      }
      const r = await call('GET', `${brandPath(ctx, brand)}/history`, ctx, { brand });
      if (r.failed) return r.failed;
      if (!Array.isArray(r.data.revisions)) return { success: false, error: 'GET history returned no revision list' };
      const all = r.data.revisions;
      const revisions = all.slice(0, limit).map((rev) => {
        const o = {};
        for (const k of REVISION_FIELDS) o[k] = rev && rev[k] !== undefined ? rev[k] : null;
        return o;
      });
      return { success: true, brand, total: all.length, revisions, truncated: all.length > revisions.length };
    },
  },

  brand_gaps: {
    name: 'brand_gaps',
    description: "What is missing from a brand: per facet how many entries are known (confirmed), guessed (unconfirmed) and missing for the depth, an overall percentage, and the next three questions to ask (with pick options where the question has them). Depth quick (default), fine-tune or deep. Read-only.",
    input_schema: {
      type: 'object',
      properties: { ...BRAND_PARAM, depth: { type: 'string', enum: [...DEPTHS], description: 'quick (default), fine-tune or deep.' } },
      required: [],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'brand_gaps');
      if (refused) return refused;
      const depth = input && input.depth !== undefined && input.depth !== null && input.depth !== '' ? input.depth : 'quick';
      if (!DEPTHS.includes(depth)) return { success: false, error: 'invalid_depth', message: `Depth must be one of ${DEPTHS.join(', ')}.` };
      const p = await pickBrand(input, ctx);
      if (p.failed) return p.failed;
      const r = await call('GET', `${brandPath(ctx, p.brand)}/coverage?depth=${encodeURIComponent(depth)}`, ctx, { brand: p.brand });
      if (r.failed) return r.failed;
      return { success: true, brand: p.brand, ...r.data };
    },
  },

  brand_check: {
    name: 'brand_check',
    description: "Check a piece of text against a brand's rules (the same checker as `quox brand check`): pass or fail, hard and soft failures, and per rule its status (pass, fail, not_evaluated for judgement rules) with where each match is. Optionally for one audience and/or channel. Read-only. If the checker is busy or times out, the text was NOT judged: say so, never call it on brand.",
    input_schema: {
      type: 'object',
      properties: {
        ...BRAND_PARAM,
        text: { type: 'string', description: 'The text to check, exactly as written.' },
        audience: { type: 'string', description: 'Apply this audience layer.' },
        channel: { type: 'string', description: 'Apply this channel layer.' },
      },
      required: ['text'],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'brand_check');
      if (refused) return refused;
      if (!input || typeof input.text !== 'string' || !input.text.trim()) return { success: false, error: 'text_required', message: 'Give the text to check.' };
      const p = await pickBrand(input, ctx);
      if (p.failed) return p.failed;
      const body = { text: input.text };
      for (const k of ['audience', 'channel']) if (str(input[k])) body[k] = str(input[k]).slice(0, MAX_REF);
      const r = await call('POST', `${brandPath(ctx, p.brand)}/check`, ctx, { body, brand: p.brand });
      if (r.failed) return r.failed;
      return { success: true, brand: p.brand, ...r.data };
    },
  },

  brand_ingest: {
    name: 'brand_ingest',
    description: "Read a public web page (url) or a block of text the person pasted (text) and PROPOSE brand facts from it: proposals per facet and key with a confidence and a supporting quote, plus colours and fonts found on the page. Writes nothing. Show the proposals as guesses with where each came from and ask which to keep; only the ones the person explicitly accepts may then be recorded (brand_record, basis accepted_proposal, keeping each proposal's source).",
    input_schema: {
      type: 'object',
      properties: {
        ...BRAND_PARAM,
        url: { type: 'string', description: 'A public http(s) page to read (one page, same site; private addresses are refused).' },
        text: { type: 'string', description: "Text the person pasted (their own words about the brand, an about page, a brief)." },
        hint: { type: 'string', description: 'Optional short hint about what the source is.' },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'brand_ingest');
      if (refused) return refused;
      const url = str(input && input.url);
      const text = input && typeof input.text === 'string' && input.text.trim() ? input.text : null;
      if ((url ? 1 : 0) + (text ? 1 : 0) !== 1) return { success: false, error: 'one_source_required', message: 'Give exactly one source: a url or the text.' };
      if (text && text.length > MAX_INGEST_TEXT) return { success: false, error: 'text_too_large', message: `That text is too long to read in one go (the limit is ${MAX_INGEST_TEXT} characters).` };
      const body = url ? { url } : { text };
      const brand = str(input.brand);
      if (brand) body.brand = brand.slice(0, MAX_REF);
      if (str(input.hint)) body.hint = str(input.hint).slice(0, 500);
      const r = await call('POST', `${COLLECTOR_SELF()}/api/v1/brand/ingest`, ctx, { body, timeoutMs: INGEST_TIMEOUT_MS, brand });
      if (r.failed) return r.failed;
      return { success: true, written: false, note: 'Proposals only: nothing was written to the brand.', ...r.data };
    },
  },

  brand_record: {
    name: 'brand_record',
    description: "Write facet entries to a brand, ONLY for what the person said or explicitly accepted in this conversation. basis 'stated': answers the person typed (written confirmed, source answer). basis 'accepted_proposal': brand_ingest proposals the person explicitly said to keep (written as guesses, keeping the proposal's source). Every entry needs quote: a short quote of the person's own words (their answer, or their words accepting the proposal); without it nothing is written. Never record your own suggestions or inferences. A guess never replaces a confirmed entry; a new stated answer does. Rules cannot be changed here. Every call files ONE approval card a person decides (even when the person asked you): nothing is written until they approve it; then call again with the same input plus _approvalId to write it once. Never say it was written before the result says so.",
    input_schema: {
      type: 'object',
      properties: {
        ...BRAND_PARAM,
        basis: { type: 'string', enum: ['stated', 'accepted_proposal'], description: "'stated' = the person typed it; 'accepted_proposal' = the person explicitly accepted a brand_ingest proposal." },
        entries: {
          type: 'array',
          description: 'The facet entries to write.',
          items: {
            type: 'object',
            properties: {
              facet: { type: 'string', enum: [...FACETS] },
              key: { type: 'string', description: "The facet key (the question bank key, e.g. values, purpose, tone, palette)." },
              value: { description: 'The value: text, a number, a list or an object.' },
              quote: { type: 'string', description: "A short quote of the person's own words from this conversation." },
              question_id: { type: 'string', description: "stated only: the brand_gaps question id this answers, if any." },
              source: {
                type: 'object',
                description: "accepted_proposal only: the proposal's source as brand_ingest returned it (kind url|doc|text|posts|inferred, ref, optional quote).",
                properties: { kind: { type: 'string' }, ref: { type: 'string' }, quote: { type: 'string' } },
              },
              confidence: { type: 'number', description: "accepted_proposal only: the proposal's confidence 0..1." },
            },
            required: ['facet', 'key', 'value', 'quote'],
          },
        },
        _approvalId: { type: 'string', description: 'After a person approved the card: its approval id, to write the approved entries once.' },
      },
      required: ['basis', 'entries'],
    },
    execute: async (input, ctx) => heldBrandWrite('brand_record', input, ctx, recordGateInput, writeBrandRecord),
  },

  brand_create: {
    name: 'brand_create',
    description: "Create a brand for this organisation, when it has none yet or the person asks for another. Use only what the person said: the name (and any website domains or short name) must appear in their own words, given as quote; never invent a name. The first brand becomes the default. Starts empty; then ask your first 2 or 3 questions or offer to read their site. Every call files ONE approval card a person decides (even when the person asked you): nothing is created until they approve it; then call again with the same input plus _approvalId to create it once. Never say it was created before the result says so.",
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The brand name exactly as the person said it.' },
        slug: { type: 'string', description: 'A short name, only if the person gave one (otherwise it is made from the name).' },
        domains: { type: 'array', items: { type: 'string' }, description: "The brand's website domains, only those the person named." },
        quote: { type: 'string', description: "A short quote of the person's own words naming the brand (and any domains or short name)." },
        _approvalId: { type: 'string', description: 'After a person approved the card: its approval id, to create the approved brand once.' },
      },
      required: ['name', 'quote'],
    },
    execute: async (input, ctx) => heldBrandWrite('brand_create', input, ctx, async (i) => createGateInput(i), writeBrandCreate),
  },
};

module.exports = { BRAND_CANON_TOOLS, BRAND_TOOL_NAMES, mergeFacetEntries, buildRecordEntries, writeBrandRecord, writeBrandCreate, describeBrandProposal };
