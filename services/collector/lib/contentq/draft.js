'use strict';

/**
 * CO-P3 ContentQ drafting (docs/CONTENTQ_P3_CONTRACT.md "Brand receipt" and "Generation").
 *
 * One draft = resolve the effective brand (auth internal resolve, uncached: lib/brandCanonClient.js
 * resolveBrandState, with audience/channel) -> ONE model call on the org's own Anthropic key (same key path as brand
 * ingest: getClaudeKeys, then getProviderKeys) -> the P0 checker on the body (auth user route
 * POST /api/orgs/:orgId/brands/:brand/check with the CALLER's bearer, so the route's own membership + brandq gates
 * apply) -> if any hard rule failed, ONE revision call naming the failed rules and where, then the check again.
 * Never more than one retry. The draft is saved with a brand receipt and one quox.content.draft envelope.
 *
 * A check that did not run (429 busy, 422 timeout, 500, unreachable, no caller bearer) is recorded as
 * check.status 'not_checked' with the reason and pass:false. It is never shown as passing.
 *
 * Not-slop: an empty ingredient still drafts, but the receipt says ingredient_present:false and the answer asks for
 * one; the prompt forbids inventing facts, numbers or quotes beyond the brand's Facts facet and the brief.
 */

const nodeCrypto = require('node:crypto');
const { resolveModelSource, callSource, costUsdMicroFor, refusalMessage } = require('../contentModelSource.js');
const { resolveBrandState } = require('../brandCanonClient.js');
const defaultStore = require('./store.js');
const PUBLISHED_SLOT_STATUSES = Object.freeze(['publishing', 'published', 'submitted']);
const { composeBriefText } = require('./brief.js');

const DEFAULT_MODEL = 'claude-sonnet-4-6';
const CHECK_TIMEOUT_MS = 15000;
const MAX_BRIEF = 4000;
const MAX_INGREDIENT = 4000;
const MAX_REF = 128;
const MAX_TITLE = 300;
const MAX_BODY = 100000; // the auth check route's own limit
const MAX_REASON = 500;
const WRITING_FACETS = Object.freeze(['identity', 'market', 'personality', 'voice', 'facts']);
const THREAD_MAX_POSTS = 6;

const FORMAT_SPECS = Object.freeze({
  x: 'A single X post of at most 280 characters. No title.',
  linkedin: 'A LinkedIn post of up to 1,300 characters. No title.',
  blog: 'A blog post of 600 to 1,200 words, with a title.',
  newsletter: 'A newsletter section of 150 to 300 words, with a title.',
});
const THREAD_SPEC = `An X thread of up to ${THREAD_MAX_POSTS} posts, each at most 280 characters. Start each post with its number like 1/4 and separate posts with a blank line. No title.`;
const TITLED = new Set(['blog', 'newsletter']);

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const sha256 = (s) => nodeCrypto.createHash('sha256').update(String(s)).digest('hex');
const clip = (s, n) => String(s ?? '').slice(0, n);
const bad = (error, message, status = 400) => ({ status, body: { error, message } });

// ── prompt ───────────────────────────────────────────────────────────────────

/** A facet value as prompt text; a P1 entry { value, confirmed, source } renders its value. */
function valueText(v) {
  const raw = v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : v;
  if (raw === null || raw === undefined) return '';
  if (Array.isArray(raw)) return raw.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(', ');
  if (typeof raw === 'object') return JSON.stringify(raw);
  return String(raw);
}

function facetLines(facets) {
  const out = [];
  for (const f of WRITING_FACETS) {
    const entries = Object.entries((facets && facets[f]) || {}).map(([k, v]) => [k, valueText(v)]).filter(([, t]) => t);
    if (!entries.length) continue;
    out.push(`${f.toUpperCase()}:`);
    for (const [k, t] of entries) out.push(`- ${k}: ${t}`);
  }
  return out;
}

const activeRules = (effective) => (Array.isArray(effective && effective.rules) ? effective.rules : [])
  .filter((r) => r && r.id && r.enabled !== false);

// CONTENT-OPS P3b: a brand spelling (default.spelling) is an instruction to the writer, not a text to avoid.
const SPELLING_LINE = {
  'en-GB': 'British English spelling (en-GB) throughout, e.g. colour, organise, centre',
  'en-US': 'American English spelling (en-US) throughout, e.g. color, organize, center',
};

function ruleLine(r) {
  const what = r.message || r.id;
  const lit = r.match && r.match.type !== 'regex' && r.match.type !== 'judgement' && r.match.value !== undefined
    ? ` (the text "${String(r.match.value)}")` : '';
  if (r.kind === 'spelling_variant') return `- Write in ${SPELLING_LINE[r.match && r.match.value] || `${r.match && r.match.value} spelling throughout`} [${r.id}]`;
  if (r.kind === 'channel_limit') return `- MUST stay within ${Number(r.match && r.match.value)} characters: ${what} [${r.id}]`;
  if (r.kind === 'require') return `- ${r.severity === 'hard' ? 'MUST' : 'Should'} include${lit}: ${what} [${r.id}]`;
  if (r.severity === 'hard') return `- MUST NOT: ${what}${lit} [${r.id}]`;
  return `- Avoid: ${what}${lit} [${r.id}]`;
}

function channelOverride(effective, format, channel) {
  const ch = (effective && effective.facets && effective.facets.channels) || {};
  for (const key of [channel, format]) {
    if (key && Object.prototype.hasOwnProperty.call(ch, key)) {
      const t = valueText(ch[key]);
      if (t) return t;
    }
  }
  return null;
}

/**
 * @returns {{ context: string, task: string }}
 */
function buildDraftPrompt({ effective, brand, format, brief, ingredient = null, audience = null, channel = null, length = null }) {
  const name = valueText(effective && effective.facets && effective.facets.identity && effective.facets.identity.name)
    || (brand && (brand.slug || brand.id)) || 'the brand';
  const titled = TITLED.has(format);
  const context = [
    `You are ContentQ, writing one on-brand ${format} draft for ${name}.`,
    `Reply with ONLY a JSON object: ${titled ? '{"title": "...", "body": "..."}' : '{"body": "..."}'}. No commentary, no code fences.`,
    'Never invent facts, numbers, names, dates or quotes beyond the brand Facts below, the brief and the human ingredient. If a claim is not supported there, leave it out.',
  ].join('\n');

  const lines = [];
  const facets = facetLines(effective && effective.facets);
  if (facets.length) lines.push('THE BRAND', ...facets, '');
  const rules = activeRules(effective);
  if (rules.length) {
    lines.push('BRAND RULES (hard rules are absolute):');
    for (const r of rules.filter((x) => x.severity === 'hard')) lines.push(ruleLine(r));
    for (const r of rules.filter((x) => x.severity !== 'hard')) lines.push(ruleLine(r));
    lines.push('');
  }
  if (audience || channel) lines.push(`LAYERS: audience ${audience || '(none)'}, channel ${channel || '(none)'}`, '');
  lines.push('FORMAT', format === 'x' && length === 'thread' ? THREAD_SPEC : FORMAT_SPECS[format]);
  const override = channelOverride(effective, format, channel);
  if (override) lines.push(`Brand channel guidance (this overrides the default format spec above): ${override}`);
  lines.push('', 'THE BRIEF (what the person asked for):', brief, '');
  if (ingredient) {
    lines.push(
      'THE HUMAN INGREDIENT (the person\'s own story, number or opinion). It is the heart of the piece: use it verbatim in substance, do not change its facts or numbers, and do not add to it:',
      ingredient,
    );
  } else {
    lines.push('No human ingredient was given. Do not invent a story, number, customer or opinion to stand in for one; write from the brief and the brand Facts only.');
  }
  return { context, task: lines.join('\n') };
}

function buildRevisionTask(task, prev, check) {
  const failed = (check.results || []).filter((r) => r && r.status === 'fail' && r.severity === 'hard');
  const lines = [task, '', 'YOUR PREVIOUS DRAFT:', '<<<', prev.title ? `TITLE: ${prev.title}` : null, prev.body, '>>>', '',
    'The brand checker FAILED it on these hard rules:'].filter((l) => l !== null);
  for (const r of failed) {
    const where = (r.matches || []).slice(0, 5).map((m) => `"${m.text}" at character ${m.index}`).join('; ');
    lines.push(`- ${r.ruleId}: ${r.message || ''}${where ? ` (found ${where})` : ''}`);
  }
  lines.push('Rewrite the draft fixing ONLY these failures. Keep everything else, keep the human ingredient, and reply with the same JSON shape.');
  return lines.join('\n');
}

/** The model's JSON to { title, body }; null when there is no object with a non-empty string body. */
function parseDraftJson(raw) {
  const cleaned = String(raw ?? '').replace(/^```(?:json)?/m, '').replace(/```\s*$/m, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const p = JSON.parse(cleaned.slice(start, end + 1));
    if (!p || typeof p.body !== 'string' || !p.body.trim()) return null;
    return { body: p.body.trim().slice(0, MAX_BODY), title: typeof p.title === 'string' && p.title.trim() ? p.title.trim().slice(0, MAX_TITLE) : null };
  } catch { return null; }
}

// ── check ────────────────────────────────────────────────────────────────────

/**
 * The P0 check answer as the receipt's check block. Only a 2xx with a results array and pass === true is a pass;
 * everything else is either a checked fail or not_checked with the reason.
 * @param {{ ok?: boolean, status?: number, body?: object, error?: string }} resp
 */
function normaliseCheck(resp) {
  if (!resp || resp.error) return { status: 'not_checked', pass: false, reason: (resp && resp.error) || 'check_unreachable' };
  const b = resp.body;
  if (!resp.ok) {
    return { status: 'not_checked', pass: false, reason: (b && typeof b.error === 'string' && b.error) || `HTTP ${resp.status}`, http_status: resp.status };
  }
  if (!b || typeof b !== 'object' || !Array.isArray(b.results)) return { status: 'not_checked', pass: false, reason: 'malformed_check', http_status: resp.status };
  return {
    status: 'checked',
    pass: b.pass === true,
    hardFails: Number(b.hardFails) || 0,
    softFails: Number(b.softFails) || 0,
    results: b.results,
    brand_revision: b.revision ?? null,
    brand_digest: b.digest ?? null,
  };
}

// ── the service ──────────────────────────────────────────────────────────────

/**
 * @param {object} deps
 * @param {Function} deps.getClaudeKeys / deps.getProviderKeys  async (orgId) -> { anthropic_api_key? }
 * @param {Function} deps.invokeAnthropic  server.js attemptAnthropicApiInvoke -> { result, usage }
 * @param {Function} deps.isPluginLicensed async (orgId, pluginId) -> bool (lib/licenseGate.js)
 * @param {Function} [deps.audit]          storeAuditEnvelope
 * @param {object}   [deps.store]          lib/contentq/store.js
 * @param {Function} [deps.fetchImpl]      transport for the auth resolve + check
 * @param {string}   [deps.authBase] [deps.serviceKey] [deps.model]
 */
function createContentDrafting(deps = {}) {
  const store = deps.store || defaultStore;
  const model = deps.model || DEFAULT_MODEL;
  const fetchImpl = deps.fetchImpl || ((...a) => fetch(...a));
  const authBase = () => deps.authBase || process.env.AUTH_SERVICE_URL || 'http://quox-auth:3101';
  const counts = { ok: 0, invalid: 0, refused: 0, no_keys: 0, failed: 0, not_checked: 0, revised: 0 };

  async function emit(orgId, actor, payload, corr, intent = 'quox.content.draft') {
    if (typeof deps.audit !== 'function') return;
    try {
      await deps.audit({
        type: 'event', from: actor || 'service.contentq', to: 'audit.system', intent,
        corr: corr || `CONTENT_DRAFT_${orgId || 'noorg'}`, payload: { org_id: orgId || null, ...payload },
      });
    } catch (err) { console.error(`[contentq] evidence failed: ${err.message}`); }
  }

  async function orgKey(orgId) {
    const claude = (typeof deps.getClaudeKeys === 'function' ? await deps.getClaudeKeys(orgId).catch(() => null) : null) || {};
    if (claude.anthropic_api_key) return claude.anthropic_api_key;
    const prov = (typeof deps.getProviderKeys === 'function' ? await deps.getProviderKeys(orgId).catch(() => null) : null) || {};
    return prov.anthropic_api_key || null;
  }

  // Owner card 01M8RXFAGPA9ACN5DCA2ZHPTC2: the org key first; with none, the instance's own Claude subscription through
  // the route chat uses (lib/contentModelSource.js), else a refusal naming both fixes.
  const pickSource = (orgId) => resolveModelSource(orgId, { orgKey, resolveSubscriptionRoute: deps.resolveSubscriptionRoute, invokeSubscription: deps.invokeSubscription });

  async function runCheck({ orgId, brandRef, text, audience, channel, token }) {
    if (!token) return { status: 'not_checked', pass: false, reason: 'no_caller_token' };
    const body = { text };
    if (audience) body.audience = audience;
    if (channel) body.channel = channel;
    let out;
    try {
      const resp = await fetchImpl(`${authBase()}/api/orgs/${encodeURIComponent(orgId)}/brands/${encodeURIComponent(brandRef)}/check`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      const data = await resp.json().catch(() => null);
      out = normaliseCheck({ ok: resp.ok, status: resp.status, body: data });
    } catch (err) {
      out = normaliseCheck({ error: 'check_unreachable' });
      out.detail = clip(err && err.message, 120);
    }
    if (out.status === 'not_checked') {
      counts.not_checked++;
      console.warn(`[contentq] brand check NOT RUN org=${orgId} brand=${brandRef} (${out.reason}); draft saved as not_checked`);
    }
    return out;
  }

  async function callModel(source, context, task, format) {
    const resp = await callSource(source, { invokeAnthropic: deps.invokeAnthropic, invokeSubscription: deps.invokeSubscription },
      { candidate: { model }, agentId: 'contentq-draft', context, task, maxTokens: format === 'blog' ? 4096 : 2048 });
    const u = (resp && resp.usage) || {};
    return { parsed: parseDraftJson(resp && resp.result), model: String(u.model || model), inTok: Number(u.input_tokens) || 0, outTok: Number(u.output_tokens) || 0 };
  }

  function validateDraftBody(b) {
    if (!b || typeof b !== 'object') return bad('invalid_body', 'Send a JSON body.');
    if (!defaultStore.FORMATS.includes(b.format)) return bad('invalid_format', `format must be one of ${defaultStore.FORMATS.join(', ')}.`);
    if (!str(b.brief)) return bad('brief_required', 'Say what the draft is about (brief).');
    if (b.brief.length > MAX_BRIEF) return bad('brief_too_long', `The brief is limited to ${MAX_BRIEF} characters.`);
    if (b.ingredient !== undefined && b.ingredient !== null && typeof b.ingredient !== 'string') return bad('invalid_ingredient', 'ingredient must be text.');
    if (typeof b.ingredient === 'string' && b.ingredient.length > MAX_INGREDIENT) return bad('ingredient_too_long', `The ingredient is limited to ${MAX_INGREDIENT} characters.`);
    for (const k of ['brand', 'audience', 'channel']) {
      if (b[k] !== undefined && b[k] !== null && (typeof b[k] !== 'string' || b[k].length > MAX_REF)) return bad(`invalid_${k}`, `${k} must be a short name (max ${MAX_REF} characters).`);
    }
    if (b.length !== undefined && b.length !== null && !(b.length === 'thread' && b.format === 'x')) return bad('invalid_length', "length 'thread' is the only option, and only for format x.");
    return null;
  }

  /**
   * CO-P3b: a request naming brief_id drafts from that stored brief (this org's only). The brief fills every field the
   * request did not set; its topic, keywords, length and call to action become the brief text (a brief text in the
   * request is appended as extra direction). A brief channel that is
   * a format name (x, linkedin, blog, newsletter) stands in for a missing format.
   */
  function fromBrief(body, orgId) {
    if (!body || typeof body !== 'object' || body.brief_id === undefined || body.brief_id === null) return { body };
    if (typeof body.brief_id !== 'string' || !body.brief_id.trim() || body.brief_id.length > MAX_REF) {
      return { error: bad('invalid_brief_id', 'brief_id must be a brief id (cbr_...).') };
    }
    const b = typeof store.getBrief === 'function' ? store.getBrief(orgId, body.brief_id.trim()) : null;
    if (!b) return { error: { status: 404, body: { error: 'brief_not_found', message: 'No brief with that id in this organisation.' } } };
    const pick = (k, fallback) => (body[k] !== undefined && body[k] !== null && body[k] !== '' ? body[k] : fallback);
    const format = pick('format', b.format || (defaultStore.FORMATS.includes(b.channel) ? b.channel : undefined));
    // A brief text sent with brief_id is extra direction on top of the stored brief, never a replacement for it.
    const extra = str(body.brief);
    const merged = { ...body, brief: extra ? `${composeBriefText(b)}\nAlso: ${extra}` : composeBriefText(b) };
    if (format !== undefined) merged.format = format;
    for (const k of ['brand', 'audience', 'channel', 'ingredient']) {
      const v = pick(k, b[k] || undefined);
      if (v !== undefined) merged[k] = v;
    }
    return { body: merged, briefId: b.id };
  }

  async function draft(rawBody, { orgId, actor, token } = {}) {
    const fb = fromBrief(rawBody, orgId);
    if (fb.error) { counts.invalid++; return fb.error; }
    const body = fb.body;
    const briefId = fb.briefId || null;
    const invalid = validateDraftBody(body);
    if (invalid) { counts.invalid++; return invalid; }
    const format = body.format;
    const brief = body.brief.trim();
    const ingredient = str(body.ingredient);
    const audience = str(body.audience);
    const channel = str(body.channel);
    const length = body.length === 'thread' ? 'thread' : null;

    let brandq;
    try { brandq = await deps.isPluginLicensed(orgId, 'brandq'); } catch (err) {
      counts.failed++;
      console.error(`[contentq] brandq licence check failed org=${orgId}: ${err.message}`);
      return { status: 503, body: { error: 'licence_check_failed', message: 'The BrandQ licence could not be checked, so nothing was drafted. Try again shortly.' } };
    }
    const noBrandq = { status: 409, body: { error: 'no_brand', reason: 'brandq_unlicensed', plugin: 'brandq', message: 'Drafting writes to a brand, and this organisation does not hold BrandQ. Add BrandQ, create the brand (quox brand create), then draft again.' } };
    if (!brandq) { counts.refused++; return noBrandq; }

    const source = await pickSource(orgId);
    if (!source.ok) {
      counts.no_keys++;
      await emit(orgId, actor, { ok: false, format, error: 'no_keys', subscription_reason: source.reason });
      return { status: 422, body: { error: 'no_keys', reason: 'no_org_model_key', subscription_reason: source.reason, message: refusalMessage('drafting', source.reason) } };
    }

    const named = str(body.brand);
    const r = await resolveBrandState(orgId, { brand: named, audience, channel }, { fetchImpl, authBase: authBase(), serviceKey: deps.serviceKey });
    if (r.state === 'unlicensed') { counts.refused++; return noBrandq; }
    if (r.state === 'no_brand') {
      counts.refused++;
      return { status: 409, body: { error: 'no_brand', reason: 'no_brand', message: named
        ? `There is no brand called '${named}' in this organisation (quox brand list shows them). Create it with quox brand create, then draft again.`
        : 'This organisation has no default brand yet. Create one with quox brand create (or name one with --brand), then draft again.' } };
    }
    if (r.state === 'archived') {
      counts.refused++;
      const slug = r.slug || named;
      return { status: 409, body: { error: 'brand_archived', reason: 'brand_archived', brand: slug, message:
        `The brand '${slug}' is archived, so nothing was drafted. Unarchive it with quox brand unarchive ${slug}, or draft for another brand.` } };
    }
    if (r.state !== 'brand') {
      counts.failed++;
      return { status: 503, body: { error: 'brand_unavailable', reason: r.reason || null, message: 'The brand could not be read right now, so nothing was drafted. Try again shortly.' } };
    }
    const brand = { id: r.brand.id, slug: r.brand.slug, revision: r.brand.revision, digest: r.brand.digest };
    const effective = r.effective;
    const brandRef = brand.slug || brand.id;

    const { context, task } = buildDraftPrompt({ effective, brand, format, brief, ingredient, audience, channel, length });
    let first;
    try { first = await callModel(source, context, task, format); } catch (err) {
      counts.failed++;
      await emit(orgId, actor, { ok: false, format, brand_id: brand.id, brand_revision: brand.revision, error: 'draft_failed', reason: 'model_call_failed' });
      return { status: 502, body: { error: 'draft_failed', reason: 'model_call_failed', message: `The drafting model call failed: ${clip(err && err.message, 120)}` } };
    }
    let usedModel = first.model;
    let inTok = first.inTok;
    let outTok = first.outTok;
    const costNow = () => costUsdMicroFor(source, inTok, outTok, usedModel);
    if (!first.parsed) {
      counts.failed++;
      await emit(orgId, actor, { ok: false, format, brand_id: brand.id, brand_revision: brand.revision, error: 'draft_failed', reason: 'unparseable_model_output', model: usedModel, input_tokens: inTok, output_tokens: outTok, cost_usd_micro: costNow(), model_source: source.source });
      return { status: 502, body: { error: 'draft_failed', reason: 'unparseable_model_output', message: 'The drafting model did not return the expected JSON; nothing was saved.' } };
    }

    let out = first.parsed;
    let check = await runCheck({ orgId, brandRef, text: out.body, audience, channel, token });
    let revised = false;
    let revisionFailed = null;
    if (check.status === 'checked' && check.hardFails > 0) {
      revised = true;
      counts.revised++;
      try {
        const second = await callModel(source, context, buildRevisionTask(task, out, check), format);
        inTok += second.inTok;
        outTok += second.outTok;
        usedModel = second.model || usedModel;
        if (second.parsed) {
          out = second.parsed;
          check = await runCheck({ orgId, brandRef, text: out.body, audience, channel, token });
        } else revisionFailed = 'unparseable_model_output';
      } catch (err) {
        revisionFailed = 'model_call_failed';
        console.warn(`[contentq] revision call failed org=${orgId}: ${err.message}; keeping the first draft and its failing check`);
      }
    }
    if (!TITLED.has(format)) out = { ...out, title: null };

    const receipt = {
      v: 1,
      brand,
      layers: { audience, channel },
      rules_applied: activeRules(effective).map((x) => x.id),
      check,
      ingredient_present: Boolean(ingredient),
      ...(briefId ? { brief_id: briefId } : {}),
      revised,
      ...(revisionFailed ? { revision_failed: revisionFailed } : {}),
      model: { provider: 'anthropic', model: usedModel, input_tokens: inTok, output_tokens: outTok, cost_usd_micro: costNow(), model_source: source.source },
      body_sha256: sha256(out.body),
      created_at: new Date().toISOString(),
    };
    const saved = store.createDraft({
      orgId, brandId: brand.id, brandRevision: Number(brand.revision), format, audience, channel, brief, ingredient,
      body: out.body, title: out.title, receipt, createdBy: actor || null,
    });
    counts.ok++;
    await emit(orgId, actor, {
      ok: true, draft_id: saved.id, ...(briefId ? { brief_id: briefId } : {}), brand_id: brand.id, brand_revision: brand.revision, brand_digest: brand.digest, format,
      check_pass: check.pass === true, check_status: check.status, revised, ingredient_present: receipt.ingredient_present,
      model: usedModel, input_tokens: inTok, output_tokens: outTok, cost_usd_micro: receipt.model.cost_usd_micro, model_source: source.source,
    }, `CONTENT_DRAFT_${saved.id}`);
    const res = { draft: saved };
    if (!ingredient) {
      res.ingredient_missing = true;
      res.message = 'Drafted without a human ingredient. Add a story, number or opinion of your own and draft again: it is what makes the piece yours.';
    }
    return { status: 201, body: res };
  }

  async function list(query = {}, { orgId } = {}) {
    const format = str(query.format);
    if (format && !defaultStore.FORMATS.includes(format)) return bad('invalid_format', `format must be one of ${defaultStore.FORMATS.join(', ')}.`);
    const brand = str(query.brand);
    if (brand && brand.length > MAX_REF) return bad('invalid_brand', 'brand must be a short name.');
    return { status: 200, body: { drafts: store.listDrafts(orgId, { brand, format, limit: query.limit }) } };
  }

  async function get(id, { orgId } = {}) {
    const d = store.getDraft(orgId, id);
    if (!d) return { status: 404, body: { error: 'draft_not_found', message: 'No draft with that id in this organisation.' } };
    return { status: 200, body: { draft: d, revisions: store.listRevisions(orgId, id) } };
  }

  async function edit(id, body, { orgId, actor, token } = {}) {
    const b = body && typeof body === 'object' ? body : {};
    const reason = str(b.change_reason);
    if (!reason) return bad('change_reason_required', 'Say why the draft changed (change_reason).');
    if (reason.length > MAX_REASON) return bad('change_reason_too_long', `change_reason is limited to ${MAX_REASON} characters.`);
    const newBody = b.body === undefined ? undefined : b.body;
    const newTitle = b.title === undefined ? undefined : b.title;
    if (newBody === undefined && newTitle === undefined) return bad('nothing_to_change', 'Send a new body or title.');
    if (newBody !== undefined && (typeof newBody !== 'string' || !newBody.trim() || newBody.length > MAX_BODY)) return bad('invalid_body_text', `body must be non-empty text up to ${MAX_BODY} characters.`);
    if (newTitle !== undefined && newTitle !== null && (typeof newTitle !== 'string' || newTitle.length > MAX_TITLE)) return bad('invalid_title', `title must be text up to ${MAX_TITLE} characters.`);
    const cur = store.getDraft(orgId, id);
    if (!cur) return { status: 404, body: { error: 'draft_not_found', message: 'No draft with that id in this organisation.' } };
    if (cur.status === 'discarded') return { status: 409, body: { error: 'draft_discarded', message: 'That draft was discarded; it cannot be edited.' } };
    const text = newBody !== undefined ? newBody : cur.body;
    const check = await runCheck({ orgId, brandRef: cur.brand_id, text, audience: cur.audience, channel: cur.channel, token });
    const now = new Date().toISOString();
    const receipt = { ...(cur.receipt || {}), check, body_sha256: sha256(text), edited: true, edited_at: now, edited_by: actor || null };
    const next = store.addRevision(orgId, id, { body: newBody, title: newTitle, receipt, changeReason: reason, createdBy: actor || null });
    if (!next) return { status: 404, body: { error: 'draft_not_found', message: 'No draft with that id in this organisation.' } };
    await emit(orgId, actor, {
      draft_id: id, revision: next.revision, brand_id: next.brand_id, format: next.format,
      check_pass: check.pass === true, check_status: check.status, title_only: newBody === undefined,
    }, `CONTENT_DRAFT_${id}`, 'quox.content.edit');
    // CO-P4: an approved or scheduled slot whose payload this edit changed goes back to queued (approval cleared).
    let requeued = [];
    try {
      const requeue = typeof deps.requeueAfterEdit === 'function'
        ? deps.requeueAfterEdit
        : (o, d, c) => require('./queue.js').createContentQueue({ store, audit: deps.audit }).requeueAfterEdit(o, d, c);
      requeued = await requeue(orgId, id, { actor });
    } catch (err) {
      // The publish lane re-checks the hash at pre-flight, so a slot this missed still never publishes the old text.
      console.error(`[contentq] requeue after edit failed org=${orgId} draft=${id}: ${err.message}`);
    }
    const res = { draft: next, revision: next.revision };
    if (requeued.length) res.requeued_slots = requeued.map((s) => s.id);
    return { status: 200, body: res };
  }

  async function discard(id, { orgId, actor, requestedBy, approvedBy, approvalId } = {}) {
    const cur = store.getDraft(orgId, id);
    if (!cur) return { status: 404, body: { error: 'draft_not_found', message: 'No draft with that id in this organisation.' } };
    if (cur.status === 'discarded') return { status: 200, body: { draft: cur } };
    // A draft that has gone out (a slot of it is publishing, published or submitted) is not discarded by any caller:
    // the same refusal the content_discard chat tool makes (lib/contentqDiscardTool.js), held here so the route holds it too.
    const out = typeof store.listSlots === 'function'
      ? store.listSlots(orgId, { draftId: id, limit: 100 }).find((s) => PUBLISHED_SLOT_STATUSES.includes(s.status))
      : null;
    if (out) {
      return { status: 409, body: { error: 'draft_published', slot_id: out.id, slot_status: out.status, message: `That draft has already gone out (slot ${out.id} is ${out.status}), so it was not discarded.` } };
    }
    const d = store.discardDraft(orgId, id);
    // Who asked and who approved, when the discard came through an approval card (content_discard), not only the agent.
    const who = {};
    if (str(requestedBy)) who.requested_by = str(requestedBy);
    if (str(approvedBy)) who.approved_by = str(approvedBy);
    if (str(approvalId)) who.approval_id = str(approvalId);
    await emit(orgId, actor, { draft_id: id, revision: d.revision, brand_id: d.brand_id, format: d.format, status: d.status, ...who }, `CONTENT_DRAFT_${id}`, 'quox.content.discard');
    return { status: 200, body: { draft: d } };
  }

  return { draft, list, get, edit, discard, stats: () => ({ ...counts }) };
}

module.exports = {
  createContentDrafting, buildDraftPrompt, buildRevisionTask, parseDraftJson, normaliseCheck,
  FORMAT_SPECS, THREAD_SPEC, WRITING_FACETS, DEFAULT_MODEL,
};
