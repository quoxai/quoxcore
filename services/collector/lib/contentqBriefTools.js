'use strict';
/**
 * CO-P3b (docs/CONTENTQ_P3_CONTRACT.md "SCRIBE and briefs"): the content_brief chat tool, SCRIBE's way to store a
 * structured brief before drafting (the same as `quox content brief`).
 *
 *   content_brief   POST collector /api/v1/content/briefs   store a brief; no model call, nothing published
 *
 * Like the other ContentQ tools it carries the caller's own bearer (ctx.token; on a Claude CLI turn the held session
 * bearer, because the name is in OBO_TOOLS, lib/turnBearerStore.js), so the route's own gates apply as for the CLI:
 * the contentq licence and the caller's org. The brief id it returns goes to content_draft { brief_id }.
 */

const COLLECTOR_SELF = () => `http://127.0.0.1:${process.env.COLLECTOR_PORT || process.env.PORT || 9848}`;
const TIMEOUT_MS = 15000;
const FORMATS = Object.freeze(['x', 'linkedin', 'blog', 'newsletter']);
const LENGTHS = Object.freeze(['short', 'medium', 'long']);

const CONTENTQ_BRIEF_TOOL_NAMES = Object.freeze(['content_brief']);

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function plainError(status, body) {
  const code = (body && body.error) || `HTTP ${status}`;
  let message;
  if (status === 402 || code === 'LICENSE_REQUIRED' || code === 'LICENSE_LAPSED_READ_ONLY') {
    message = 'ContentQ is not licensed for this organisation, so briefs cannot be stored here.';
  } else if (status === 401) {
    message = 'Your session could not be used for this ContentQ request (it may have expired). Ask again to start a new turn.';
  } else if (body && typeof body.message === 'string' && body.message) {
    message = body.message;
  } else {
    message = `ContentQ answered ${status} (${code}).`;
  }
  return { success: false, status, error: code, message };
}

const CONTENTQ_BRIEF_TOOLS = {
  content_brief: {
    name: 'content_brief',
    description: "Store a structured content brief (ContentQ, the same as `quox content brief`): the topic, and when the person gave them the brand, format (x, linkedin, blog or newsletter), channel, audience, their human ingredient (their own story, number or opinion, as they said it), keywords, length (short, medium or long) and a call to action. No model call and nothing is published. Returns the brief with its id; draft from it with content_draft and brief_id. Never invent an ingredient, keyword or call to action the person did not give.",
    input_schema: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'What the piece is about, in the person\'s words (up to 500 characters).' },
        brand: { type: 'string', description: "The brand's slug or id. Omit for the organisation's default brand." },
        format: { type: 'string', enum: [...FORMATS], description: 'x | linkedin | blog | newsletter, when known.' },
        channel: { type: 'string', description: 'A channel layer the brand defines, when the person named one.' },
        audience: { type: 'string', description: 'An audience layer the brand defines, when the person named one.' },
        ingredient: { type: 'string', description: 'The human ingredient the person supplied. Omit if they gave none.' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Keywords to work in (up to 20), from the person or an SEO read.' },
        length: { type: 'string', enum: [...LENGTHS], description: 'short | medium | long within the format.' },
        cta: { type: 'string', description: 'The call to action, in the person\'s words (up to 300 characters).' },
      },
      required: ['topic'],
    },
    execute: async (input, ctx) => {
      if (!ctx || !ctx.orgId || !ctx.token) {
        return { success: false, error: 'org_context_required', message: 'content_brief needs an authenticated user session with organization context.' };
      }
      const i = input && typeof input === 'object' ? input : {};
      const topic = str(i.topic);
      if (!topic) return { success: false, error: 'topic_required', message: 'Say what the piece is about (topic).' };
      if (i.format !== undefined && i.format !== null && i.format !== '' && !FORMATS.includes(i.format)) {
        return { success: false, error: 'invalid_format', message: `format must be one of ${FORMATS.join(', ')}.` };
      }
      if (i.length !== undefined && i.length !== null && i.length !== '' && !LENGTHS.includes(i.length)) {
        return { success: false, error: 'invalid_length', message: `length must be one of ${LENGTHS.join(', ')}.` };
      }
      const body = { topic };
      for (const k of ['brand', 'format', 'channel', 'audience', 'ingredient', 'length', 'cta']) if (str(i[k])) body[k] = str(i[k]);
      if (Array.isArray(i.keywords) && i.keywords.length) body.keywords = i.keywords;
      let resp;
      try {
        resp = await fetch(`${COLLECTOR_SELF()}/api/v1/content/briefs`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (err) {
        return { success: false, error: `POST /api/v1/content/briefs failed: ${(err && err.message) || 'no answer'}` };
      }
      const data = await resp.json().catch(() => null);
      if (!resp.ok) return plainError(resp.status, data);
      if (!data || !data.brief) return { success: false, error: 'POST /api/v1/content/briefs returned no brief' };
      const out = { success: true, published: false, brief: data.brief };
      if (!data.brief.ingredient) {
        out.ingredient_missing = true;
        out.message = 'No human ingredient in this brief. Ask the person for a story, number or opinion of their own before drafting.';
      }
      return out;
    },
  },
};

module.exports = { CONTENTQ_BRIEF_TOOLS, CONTENTQ_BRIEF_TOOL_NAMES };
