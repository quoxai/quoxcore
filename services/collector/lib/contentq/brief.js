'use strict';

/**
 * CO-P3b ContentQ briefs (docs/CONTENTQ_P3_CONTRACT.md "SCRIBE and briefs").
 *
 * A brief is the structured ask a draft is written from: topic (required), brand, format, channel, audience, the
 * human ingredient, keywords, length (short | medium | long) and a call to action. Storing one costs no model call.
 * `POST /api/v1/content/drafts { brief_id }` (lib/contentq/draft.js) drafts from it: the brief's fields fill whatever
 * the draft request did not set, and composeBriefText() turns topic, keywords, length and call to action into the
 * draft's brief text. Every store read filters on the caller's org, so another org's brief id is simply not found.
 * One quox.content.brief envelope per stored brief; it records which fields were set, never the ingredient text.
 */

const defaultStore = require('./store.js');

const MAX_TOPIC = 500;
const MAX_REF = 128;
const MAX_INGREDIENT = 4000;
const MAX_CTA = 300;
const MAX_KEYWORDS = 20;
const MAX_KEYWORD = 80;

const LENGTH_GUIDANCE = Object.freeze({
  short: 'short (keep to the short end of the format)',
  medium: 'medium (the middle of the format range)',
  long: 'long (use the full length the format allows)',
});

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const bad = (error, message, status = 400) => ({ status, body: { error, message } });

/** keywords as an array or a comma string -> trimmed, de-duplicated, non-empty strings; null when malformed. */
function normaliseKeywords(v) {
  if (v === undefined || v === null || v === '') return [];
  const raw = typeof v === 'string' ? v.split(',') : Array.isArray(v) ? v : null;
  if (!raw) return null;
  const out = [];
  for (const k of raw) {
    if (typeof k !== 'string') return null;
    const t = k.trim();
    if (!t) continue;
    if (t.length > MAX_KEYWORD) return null;
    if (!out.includes(t)) out.push(t);
  }
  return out.length > MAX_KEYWORDS ? null : out;
}

/** @returns {{ fields: object } | { error: { status, body } }} */
function validateBrief(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { error: bad('invalid_body', 'Send a JSON body.') };
  const topic = str(b.topic);
  if (!topic) return { error: bad('topic_required', 'Say what the piece is about (topic).') };
  if (topic.length > MAX_TOPIC) return { error: bad('topic_too_long', `The topic is limited to ${MAX_TOPIC} characters.`) };
  const fields = { topic };
  for (const k of ['brand', 'channel', 'audience']) {
    if (b[k] === undefined || b[k] === null || b[k] === '') continue;
    if (typeof b[k] !== 'string' || b[k].length > MAX_REF) return { error: bad(`invalid_${k}`, `${k} must be a short name (max ${MAX_REF} characters).`) };
    if (str(b[k])) fields[k] = str(b[k]);
  }
  if (b.format !== undefined && b.format !== null && b.format !== '') {
    if (!defaultStore.FORMATS.includes(b.format)) return { error: bad('invalid_format', `format must be one of ${defaultStore.FORMATS.join(', ')}.`) };
    fields.format = b.format;
  }
  if (b.ingredient !== undefined && b.ingredient !== null) {
    if (typeof b.ingredient !== 'string') return { error: bad('invalid_ingredient', 'ingredient must be text.') };
    if (b.ingredient.length > MAX_INGREDIENT) return { error: bad('ingredient_too_long', `The ingredient is limited to ${MAX_INGREDIENT} characters.`) };
    if (str(b.ingredient)) fields.ingredient = str(b.ingredient);
  }
  const kw = normaliseKeywords(b.keywords);
  if (kw === null) return { error: bad('invalid_keywords', `keywords must be up to ${MAX_KEYWORDS} short words or phrases (each up to ${MAX_KEYWORD} characters).`) };
  fields.keywords = kw;
  if (b.length !== undefined && b.length !== null && b.length !== '') {
    if (!defaultStore.BRIEF_LENGTHS.includes(b.length)) return { error: bad('invalid_length', `length must be one of ${defaultStore.BRIEF_LENGTHS.join(', ')}.`) };
    fields.length = b.length;
  }
  if (b.cta !== undefined && b.cta !== null && b.cta !== '') {
    if (typeof b.cta !== 'string' || b.cta.length > MAX_CTA) return { error: bad('invalid_cta', `cta must be text up to ${MAX_CTA} characters.`) };
    if (str(b.cta)) fields.cta = str(b.cta);
  }
  return { fields };
}

/** The draft's brief text from a stored brief: the topic, then keywords, length and call to action when set. */
function composeBriefText(brief) {
  const lines = [`Topic: ${brief.topic}`];
  if (Array.isArray(brief.keywords) && brief.keywords.length) lines.push(`Keywords to use naturally: ${brief.keywords.join(', ')}`);
  if (brief.length && LENGTH_GUIDANCE[brief.length]) lines.push(`Length: ${LENGTH_GUIDANCE[brief.length]}`);
  if (brief.cta) lines.push(`Call to action: ${brief.cta}`);
  return lines.join('\n');
}

/**
 * @param {object} [deps]
 * @param {object} [deps.store] lib/contentq/store.js
 * @param {Function} [deps.audit] storeAuditEnvelope
 */
function createContentBriefs(deps = {}) {
  const store = deps.store || defaultStore;

  async function create(body, { orgId, actor } = {}) {
    const v = validateBrief(body);
    if (v.error) return v.error;
    const brief = store.createBrief({ orgId, ...v.fields, createdBy: actor || null });
    if (typeof deps.audit === 'function') {
      try {
        await deps.audit({
          type: 'event', from: actor || 'service.contentq', to: 'audit.system', intent: 'quox.content.brief',
          corr: `CONTENT_BRIEF_${brief.id}`,
          payload: {
            org_id: orgId, brief_id: brief.id, brand: brief.brand || null, format: brief.format || null,
            channel: brief.channel || null, audience: brief.audience || null, length: brief.length || null,
            keyword_count: brief.keywords.length, cta_present: Boolean(brief.cta), ingredient_present: Boolean(brief.ingredient),
          },
        });
      } catch (err) { console.error(`[contentq] brief evidence failed: ${err.message}`); }
    }
    return { status: 201, body: { brief } };
  }

  async function list(query = {}, { orgId } = {}) {
    return { status: 200, body: { briefs: store.listBriefs(orgId, { limit: query.limit }) } };
  }

  async function get(id, { orgId } = {}) {
    const b = store.getBrief(orgId, id);
    if (!b) return { status: 404, body: { error: 'brief_not_found', message: 'No brief with that id in this organisation.' } };
    return { status: 200, body: { brief: b } };
  }

  return { create, list, get };
}

module.exports = { createContentBriefs, validateBrief, composeBriefText, normaliseKeywords, LENGTH_GUIDANCE, MAX_TOPIC };
