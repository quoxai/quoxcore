'use strict';
/**
 * CO-P3 (docs/CONTENTQ_P3_CONTRACT.md "HERALD in chat"): HERALD's ContentQ chat tools.
 *
 *   content_draft   POST collector /api/v1/content/drafts       one on-brand draft with its brand receipt (one model call)
 *   content_drafts  GET  collector /api/v1/content/drafts       list (brand, format, limit)
 *   content_show    GET  collector /api/v1/content/drafts/:id   one draft with its receipt and revisions
 *   content_edit    PATCH collector /api/v1/content/drafts/:id  a human edit: new revision, brand check re-run, receipt updated
 *
 * Every call carries the caller's own bearer (ctx.token; on a Claude CLI turn the held session bearer, because every
 * name here is in OBO_TOOLS, lib/turnBearerStore.js). So the routes' own gates apply exactly as for `quox content`:
 * the contentq licence, the brandq brand (409 no_brand), the org's own model key; and the route forwards that same
 * bearer to the P0 brand check. Reads, drafts and edits only: no publish or discard tool in P3. content_edit (added
 * 2026-11-23 so chat can do what `quox content edit` does without a local file) is a write classed like content_draft.
 * The ask-for-an-ingredient behaviour lives in HERALD's prompt; the route records ingredient_present either way.
 */

const COLLECTOR_SELF = () => `http://127.0.0.1:${process.env.COLLECTOR_PORT || process.env.PORT || 9848}`;
const TIMEOUT_MS = 15000;
const DRAFT_TIMEOUT_MS = 180000; // brand resolve + up to two model calls + two checks
const FORMATS = Object.freeze(['x', 'linkedin', 'blog', 'newsletter']);
const MAX_REF = 128;
const MAX_LIMIT = 100;
const EDIT_TIMEOUT_MS = 60000; // one brand check, no model call
// The PATCH route's own caps (lib/contentq/draft.js edit()); refused here before any call, never truncated.
const MAX_BODY = 100000;
const MAX_TITLE = 300;
const MAX_REASON = 500;

const CONTENTQ_TOOL_NAMES = Object.freeze(['content_draft', 'content_drafts', 'content_show', 'content_edit']);

function needOrgAndUser(ctx, tool) {
  if (!ctx || !ctx.orgId || !ctx.token) {
    return { success: false, error: 'org_context_required', message: `${tool} needs an authenticated user session with organization context.` };
  }
  return null;
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** Plain words for the routes' refusal shapes. */
function plainError(status, body) {
  const code = (body && body.error) || `HTTP ${status}`;
  let message;
  if (status === 402 || code === 'LICENSE_REQUIRED' || code === 'LICENSE_LAPSED_READ_ONLY') {
    message = 'ContentQ is not licensed for this organisation, so drafts cannot be written or read here.';
  } else if (status === 401) {
    message = 'Your session could not be used for this ContentQ request (it may have expired). Ask again to start a new turn.';
  } else if (code === 'draft_not_found') {
    message = 'No draft with that id in this organisation. content_drafts lists the drafts there are.';
  } else if (body && typeof body.message === 'string' && body.message) {
    message = body.message;
  } else {
    message = `ContentQ answered ${status} (${code}).`;
  }
  const out = { success: false, status, error: code, message };
  if (body && body.reason) out.reason = body.reason;
  return out;
}

async function call(method, url, ctx, { body, timeoutMs = TIMEOUT_MS } = {}) {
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
  if (!resp.ok) return { failed: plainError(resp.status, data) };
  if (!data || typeof data !== 'object') return { failed: { success: false, status: resp.status, error: `${method} ${new URL(url).pathname} returned no body` } };
  return { data };
}

const base = () => `${COLLECTOR_SELF()}/api/v1/content/drafts`;

/**
 * The receipt in a form the model can say in plain words. 'passed' only when the check really ran and passed;
 * a not_checked check (busy, timed out, unreachable, no caller token) is never 'passed', whatever its pass field says.
 */
function receiptSummary(receipt) {
  if (!receipt || typeof receipt !== 'object') {
    return { check: 'not_checked', not_checked_reason: 'no_receipt', note: 'This draft has no brand receipt, so it was not checked against the brand.' };
  }
  const b = receipt.brand || {};
  const c = receipt.check || {};
  const ran = c.status === 'checked' && typeof c.pass === 'boolean';
  const out = {
    brand: b.slug || b.id || null,
    brand_revision: b.revision ?? null,
    check: ran ? (c.pass ? 'passed' : 'failed') : 'not_checked',
    ingredient_present: receipt.ingredient_present === true,
    revised: receipt.revised === true,
    cost_usd_micro: receipt.model && Number.isFinite(Number(receipt.model.cost_usd_micro)) ? Number(receipt.model.cost_usd_micro) : null,
  };
  if (ran) {
    out.hard_fails = Number(c.hardFails) || 0;
    out.soft_fails = Number(c.softFails) || 0;
    out.failed_rules = (Array.isArray(c.results) ? c.results : [])
      .filter((r) => r && r.status === 'fail')
      .map((r) => ({ rule: r.ruleId, severity: r.severity === 'hard' ? 'hard' : 'soft', message: r.message || null }));
  } else {
    out.not_checked_reason = c.reason || 'the brand check did not run';
    out.note = 'Not checked: the brand check did not run on this draft, so it must not be described as on brand or passing.';
  }
  return out;
}

const withSummary = (d) => (d && typeof d === 'object' ? { ...d, receipt_summary: receiptSummary(d.receipt) } : d);

const CONTENTQ_TOOLS = {
  content_draft: {
    name: 'content_draft',
    description: "Write one on-brand draft (ContentQ, the same as `quox content draft`) for X (280 characters, or a thread of up to 6 posts), LinkedIn (up to 1,300 characters), a blog post (600 to 1,200 words with a title) or a newsletter section (150 to 300 words with a title), using the organisation's brand, and save it with a brand receipt: the brand revision used, the rules applied, the brand check result (passed, failed with the rules that failed, or not_checked), whether a human ingredient was used, and the cost. One model call on the organisation's own key (a second only if the first fails a hard rule). It saves a draft and never publishes anything. Give the person's own story, number or opinion as ingredient whenever they gave one; never invent one.",
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: [...FORMATS], description: 'x | linkedin | blog | newsletter.' },
        brief: { type: 'string', description: 'What the piece is about, in the person\'s words.' },
        ingredient: { type: 'string', description: 'The human ingredient the person supplied: their story, number or opinion, as they said it. Omit if they gave none.' },
        brand: { type: 'string', description: "The brand's slug or id. Omit for the organisation's default brand." },
        audience: { type: 'string', description: 'Apply this audience layer (an audience id the brand defines).' },
        channel: { type: 'string', description: 'Apply this channel layer (a channel id the brand defines).' },
        thread: { type: 'boolean', description: 'X only: write a thread (up to 6 posts) instead of one post.' },
        brief_id: { type: 'string', description: 'CO-P3b: draft from this stored brief (cbr_..., from content_brief). Its topic, keywords, length, call to action, brand, layers and ingredient are used; brief here then adds extra direction.' },
      },
      required: ['format', 'brief'],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'content_draft');
      if (refused) return refused;
      const format = input && input.format;
      // CO-P3b: with a stored brief the route fills format and brief from it, so both may be left out here.
      const fromBrief = Boolean(str(input && input.brief_id));
      const formatGiven = format !== undefined && format !== null && format !== '';
      if ((formatGiven || !fromBrief) && !FORMATS.includes(format)) return { success: false, error: 'invalid_format', message: `format must be one of ${FORMATS.join(', ')}.` };
      const brief = str(input.brief);
      if (!brief && !fromBrief) return { success: false, error: 'brief_required', message: 'Say what the draft is about (brief).' };
      if (input.thread === true && format !== 'x') return { success: false, error: 'invalid_length', message: 'A thread is only for format x.' };
      const body = {};
      if (formatGiven) body.format = format;
      if (brief) body.brief = brief;
      const ingredient = str(input.ingredient);
      if (ingredient) body.ingredient = ingredient;
      for (const k of ['brand', 'audience', 'channel']) if (str(input[k])) body[k] = str(input[k]).slice(0, MAX_REF);
      if (input.thread === true) body.length = 'thread';
      const briefId = str(input.brief_id);
      if (briefId) {
        if (briefId.length > MAX_REF) return { success: false, error: 'invalid_brief_id', message: 'brief_id must be a brief id (cbr_...).' };
        body.brief_id = briefId;
      }
      const r = await call('POST', base(), ctx, { body, timeoutMs: DRAFT_TIMEOUT_MS });
      if (r.failed) return r.failed;
      if (!r.data.draft) return { success: false, error: 'POST /api/v1/content/drafts returned no draft' };
      const out = { success: true, published: false, draft: r.data.draft, receipt_summary: receiptSummary(r.data.draft.receipt) };
      if (r.data.ingredient_missing) out.ingredient_missing = true;
      if (r.data.message) out.message = r.data.message;
      return out;
    },
  },

  content_drafts: {
    name: 'content_drafts',
    description: "List this organisation's ContentQ drafts, newest first (the same as `quox content drafts`): id, format, status, body, title and each draft's brand receipt with a plain summary of its check. Optionally for one brand or format. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        brand: { type: 'string', description: "Only this brand's drafts (slug or id)." },
        format: { type: 'string', enum: [...FORMATS], description: 'Only this format.' },
        limit: { type: 'integer', description: `How many (default the route's, max ${MAX_LIMIT}).` },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'content_drafts');
      if (refused) return refused;
      const sp = new URLSearchParams();
      if (str(input && input.brand)) sp.set('brand', str(input.brand).slice(0, MAX_REF));
      if (input && input.format !== undefined && input.format !== null && input.format !== '') {
        if (!FORMATS.includes(input.format)) return { success: false, error: 'invalid_format', message: `format must be one of ${FORMATS.join(', ')}.` };
        sp.set('format', input.format);
      }
      const lim = Number(input && input.limit);
      if (Number.isInteger(lim) && lim > 0) sp.set('limit', String(Math.min(lim, MAX_LIMIT)));
      const qs = sp.toString() ? `?${sp.toString()}` : '';
      const r = await call('GET', `${base()}${qs}`, ctx);
      if (r.failed) return r.failed;
      if (!Array.isArray(r.data.drafts)) return { success: false, error: 'GET /api/v1/content/drafts returned no draft list' };
      return { success: true, drafts: r.data.drafts.map(withSummary) };
    },
  },

  content_show: {
    name: 'content_show',
    description: "Show one ContentQ draft (the same as `quox content show`): its body and title, its brand receipt (brand revision, rules applied, the check result per rule, whether a human ingredient was used, model and cost) with a plain summary, and its revisions. Read-only.",
    input_schema: {
      type: 'object',
      properties: { draft_id: { type: 'string', description: 'The draft id (cdr_...), from content_draft or content_drafts.' } },
      required: ['draft_id'],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'content_show');
      if (refused) return refused;
      const id = str(input && input.draft_id);
      if (!id || id.length > MAX_REF) return { success: false, error: 'draft_id_required', message: 'Give the draft id (content_drafts lists them).' };
      const r = await call('GET', `${base()}/${encodeURIComponent(id)}`, ctx);
      if (r.failed) return r.failed;
      if (!r.data.draft) return { success: false, error: 'GET /api/v1/content/drafts/:id returned no draft' };
      return { success: true, draft: r.data.draft, receipt_summary: receiptSummary(r.data.draft.receipt), revisions: Array.isArray(r.data.revisions) ? r.data.revisions : [] };
    },
  },
  content_edit: {
    name: 'content_edit',
    description: "Edit a saved ContentQ draft (the same as `quox content edit`): replace its body and/or title with the person's new text and the reason they gave. This is a human edit: it saves a new revision, re-runs the brand check on the new text and updates the brand receipt (passed, failed with the rules that failed, or not_checked). No model call; it never publishes anything. If the draft was already queued and approved, the edit sends that slot back for a new approval. Pass the person's text exactly as they want it; do not rewrite it.",
    input_schema: {
      type: 'object',
      properties: {
        draft_id: { type: 'string', description: 'The draft id (cdr_...), from content_draft or content_drafts.' },
        body: { type: 'string', description: `The new body text, whole (up to ${MAX_BODY} characters). Omit to change only the title.` },
        title: { type: 'string', description: `The new title (up to ${MAX_TITLE} characters). Omit to keep the current one.` },
        change_reason: { type: 'string', description: `Why the draft changed, in the person's words (up to ${MAX_REASON} characters).` },
      },
      required: ['draft_id', 'change_reason'],
    },
    execute: async (input, ctx) => {
      const refused = needOrgAndUser(ctx, 'content_edit');
      if (refused) return refused;
      const i = input && typeof input === 'object' ? input : {};
      const id = str(i.draft_id);
      if (!id || id.length > MAX_REF) return { success: false, error: 'draft_id_required', message: 'Give the draft id (content_drafts lists them).' };
      const reason = str(i.change_reason);
      if (!reason) return { success: false, error: 'change_reason_required', message: 'Say why the draft changed (change_reason).' };
      if (reason.length > MAX_REASON) return { success: false, error: 'change_reason_too_long', message: `change_reason is limited to ${MAX_REASON} characters.` };
      const hasBody = i.body !== undefined && i.body !== null;
      const hasTitle = i.title !== undefined && i.title !== null;
      if (!hasBody && !hasTitle) return { success: false, error: 'nothing_to_change', message: 'Give a new body or a new title.' };
      if (hasBody && (typeof i.body !== 'string' || !i.body.trim() || i.body.length > MAX_BODY)) {
        return { success: false, error: 'invalid_body_text', message: `body must be non-empty text up to ${MAX_BODY} characters.` };
      }
      if (hasTitle && (typeof i.title !== 'string' || i.title.length > MAX_TITLE)) {
        return { success: false, error: 'invalid_title', message: `title must be text up to ${MAX_TITLE} characters.` };
      }
      const body = {};
      if (hasBody) body.body = i.body;
      if (hasTitle) body.title = i.title;
      body.change_reason = reason;
      const r = await call('PATCH', `${base()}/${encodeURIComponent(id)}`, ctx, { body, timeoutMs: EDIT_TIMEOUT_MS });
      if (r.failed) return r.failed;
      if (!r.data.draft) return { success: false, error: 'PATCH /api/v1/content/drafts/:id returned no draft' };
      const out = {
        success: true, published: false, draft: r.data.draft,
        revision: r.data.revision ?? r.data.draft.revision ?? null,
        receipt_summary: receiptSummary(r.data.draft.receipt),
      };
      if (Array.isArray(r.data.requeued_slots) && r.data.requeued_slots.length) {
        out.requeued_slots = r.data.requeued_slots;
        out.message = 'This draft was queued and approved; the edit sent those slots back to the queue, so they need a new approval before anything publishes.';
      }
      return out;
    },
  },
};

module.exports = { CONTENTQ_TOOLS, CONTENTQ_TOOL_NAMES, receiptSummary };
