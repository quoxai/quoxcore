'use strict';

/**
 * blogDraftTools.js: the chat tool for BLOG-DRAFT.
 *
 *   blog_draft_submit   save a blog draft as a NotesQ note and hand it to the blog publisher.
 *
 * There is deliberately NO chat tool that publishes, merges or marks a draft published: chat can
 * only submit. Publishing stays the publisher's governed pipeline after the owner's yes.
 * The origin conversation comes from the verified turn (ctx), never from tool input; the org and
 * user likewise. blogDrafts is injected at boot (server.js); unwired it refuses.
 */

let _drafts = null;
function setBlogDraftsForTools(d) { _drafts = d && typeof d.submit === 'function' ? d : null; }
/** The wired service (null before boot), for the chat route's published-draft note. */
function getBlogDrafts() { return _drafts; }

function baseCtx(ctx) {
  if (!ctx || !ctx.orgId) throw new Error('org_context_required: blog draft tools need an authenticated org context.');
  return { orgId: ctx.orgId, userId: ctx.userId || null, isAdmin: false, actor: 'agent', agentId: ctx.agentId || 'quox' };
}

const BLOG_DRAFT_TOOLS = {
  blog_draft_submit: {
    name: 'blog_draft_submit',
    description: 'Submit a blog DRAFT to the blog publisher. Saves the post as a revisioned note in the blog-drafts collection, posts a hand-off to the publisher\'s slot and files an inbox item "Blog draft ready for review". It does NOT publish: nothing goes live, no website change, the publisher publishes only after the owner approves. Use it for "submit it to the blog publisher" / "publish to the blog" (a publish request means submit the draft). Pass the full post as markdown, written from what the user asked for. Returns the note id and the hand-off id; report both, and say plainly it is a draft.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'The post title.' },
        markdown: { type: 'string', description: 'The full post body in markdown.' },
        hero: { type: 'string', description: 'Optional hero image path or URL.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
        objective_id: { type: 'string', description: 'Optional: the objective this draft belongs to, so its publication is reported back to it.' },
      },
      required: ['title', 'markdown'],
    },
    execute: async (input, ctx) => {
      const c = baseCtx(ctx);
      if (!_drafts) return { success: false, error: 'blog_draft_unavailable: the blog draft service is not wired. Nothing was saved.' };
      const { title, markdown, hero, tags, objective_id: objectiveId } = input || {};
      const r = await _drafts.submit(c, {
        title, markdown, hero, tags,
        origin: { conversationId: ctx.conversationId || ctx.session_id || undefined, objectiveId: objectiveId || ctx.objectiveId || undefined },
      });
      if (!r.success) return r;
      return {
        ...r,
        executed: true,
        result: `DONE: saved as blog draft note ${r.note_id} and handed to the publisher slot ${r.slot} (hand-off ${r.handoff_id}). Not published: the publisher publishes only after the owner approves, then reports the URL back here.`,
      };
    },
  },
};

module.exports = { BLOG_DRAFT_TOOLS, setBlogDraftsForTools, getBlogDrafts };
