'use strict';
/**
 * CONTENT-OPS (proof wp-co-content-discard): content_discard, SCRIBE's (and HERALD's) way to throw away a ContentQ draft
 * from chat. Same governance as content_queue (lib/contentqQueueTools.js):
 *
 *   - ONE approval through the ONE shared gate (approvalGate.withApprovalGate). content_discard is in
 *     AGENT_ALWAYS_PROPOSE_TOOLS and never in DIRECT_REQUEST_OK_TOOLS, so even a person asking in chat gets the card.
 *     There is no standing grant for a discard. Nothing in this file decides approval.
 *   - The card (approvalGate -> contentq/queue.js describeDiscardProposal) names the draft id, brand, format and the
 *     title or first line. Nothing is discarded until a person approves.
 *   - The gate input is { draft_id } only, normalised here and bound by the gate's input fingerprint.
 *   - Refusals happen INSIDE the boundary before any card (preCardRefusal) and again on the approved resume: not found
 *     (a draft of another organisation is not found), already discarded, already published (a slot of it is
 *     publishing, published or submitted).
 *   - The effect is the discard route's own handler (routes/contentq.js POST /drafts/:id/discard -> draft.js discard),
 *     run in-process with ctx.orgId: the approved resume from the inbox runs with no bearer (toolResume.js builds its
 *     ctx from the approval row: org, agent, user, approver), the same reason content_queue queues in-process. Discard
 *     is a soft status change ('discarded'): the draft and its revisions stay on record, and the publish lane refuses a
 *     slot whose draft is discarded.
 */

const { withApprovalGate } = require('./approvalGate');
const store = require('./contentq/store.js');

const MAX_REF = 128;
const PUBLISHED_SLOT = Object.freeze(['publishing', 'published', 'submitted']);
const LIVE_SLOT = Object.freeze(['queued', 'approved', 'scheduled']);

const CONTENTQ_DISCARD_TOOL_NAMES = Object.freeze(['content_discard']);

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const refuse = (error, message, extra = {}) => ({ success: false, discarded: false, error, message, ...extra });

function draftSummary(d) {
  if (!d) return null;
  return {
    id: d.id, status: d.status, format: d.format, brand: (d.receipt && d.receipt.brand && d.receipt.brand.slug) || d.brand_id,
    title: d.title || null, revision: d.revision,
  };
}

/** Why this draft cannot be discarded, or null. Read from the org's own store (a draft of another org is not found). */
function refusalFor(orgId, draftId) {
  const draft = store.getDraft(orgId, draftId);
  if (!draft) return refuse('draft_not_found', 'No ContentQ draft with that id in this organisation, so nothing was discarded and no approval was filed. content_drafts lists the drafts.');
  if (draft.status === 'discarded') return refuse('already_discarded', 'That draft is already discarded; nothing to do and no approval was filed.', { draft: draftSummary(draft) });
  const slots = store.listSlots(orgId, { draftId, limit: 100 });
  const out = slots.find((s) => PUBLISHED_SLOT.includes(s.status));
  if (out) {
    return refuse('draft_published', `That draft has already gone out (slot ${out.id} is ${out.status}${out.external_url ? ` at ${out.external_url}` : ''}), so it is not discarded here and no approval was filed.`, { draft: draftSummary(draft) });
  }
  return null;
}

const CONTENTQ_DISCARD_TOOLS = {
  content_discard: {
    name: 'content_discard',
    description: 'Discard (throw away, bin) one saved ContentQ draft the person no longer wants. It files ONE approval card naming the draft id, brand, format and title; nothing is discarded until a person approves it. Discard is soft: the draft is marked discarded and stays on record, it can no longer be queued or published, and any queued slot of it will not publish. It refuses a draft that is not found, already discarded or already published. Find the id first with content_drafts. Say it is waiting for approval; never say it was discarded before the result says discarded: true.',
    input_schema: {
      type: 'object',
      properties: {
        draft_id: { type: 'string', description: 'The draft id (cdr_...) from content_drafts or content_show.' },
      },
      required: ['draft_id'],
    },
    execute: async (input, ctx) => {
      if (!ctx || !ctx.orgId || !ctx.userId) return refuse('org_context_required', 'content_discard needs a signed-in person with organisation context.');
      const orgId = ctx.orgId;
      const draftId = str(input && input.draft_id);
      if (!draftId || draftId.length > MAX_REF) return refuse('draft_id_required', 'Give the draft id (cdr_...) to discard; content_drafts lists them.');
      // The gate input: the draft id only (plus the gate's own resume fields on the approved resume, which
      // withApprovalGate re-binds to the stored input by fingerprint). Never a model-supplied org.
      const gateInput = { draft_id: draftId };
      if (input._approvalId !== undefined) gateInput._approvalId = input._approvalId;
      if (input._resumeToken !== undefined) gateInput._resumeToken = input._resumeToken;

      // Inside the one boundary, before any card and before any resume runs: refuse what cannot be discarded.
      const preCardRefusal = async () => {
        try {
          return refusalFor(orgId, draftId);
        } catch (err) {
          console.error(`[contentq] content_discard could not read the draft org=${orgId}: ${err.message}`);
          return refuse('contentq_store_unavailable', 'The drafts could not be read right now, so nothing was discarded and no approval was filed. Try again shortly.');
        }
      };

      const effect = async () => {
        // Re-checked at the effect: the draft may have been discarded or published since the card was filed.
        const again = refusalFor(orgId, draftId);
        if (again) return again;
        const actor = `agent.${String(ctx.agentId || 'agent').trim().toLowerCase()}`;
        const claimed = ctx._claimedApproval || {};
        const approvedBy = ctx.approverId || claimed.approver || null;
        const r = await require('../routes/contentq.js').discardDraft(draftId, {
          orgId, actor, requestedBy: ctx.userId || null, approvedBy, approvalId: gateInput._approvalId || claimed.approval_id || null,
        });
        if (!r || r.status !== 200) {
          const body = (r && r.body) || {};
          return refuse(body.error || 'discard_failed', body.message || 'ContentQ could not discard the draft.');
        }
        const d = r.body.draft;
        const live = store.listSlots(orgId, { draftId, limit: 100 }).filter((s) => LIVE_SLOT.includes(s.status));
        return {
          success: true, discarded: true, draft: draftSummary(d),
          approved_by: approvedBy,
          message: `Discarded draft ${d.id}. It stays on record as discarded and can no longer be queued or published.`
            + (live.length ? ` ${live.length} queued slot(s) of it will not publish: ${live.map((s) => s.id).join(', ')}.` : ''),
        };
      };

      const res = await withApprovalGate('content_discard', gateInput, effect, ctx, { preCardRefusal });
      if (res && res.pending) return { ...res, discarded: false, draft: draftSummary(store.getDraft(orgId, draftId)) };
      return res;
    },
  },
};

module.exports = { CONTENTQ_DISCARD_TOOLS, CONTENTQ_DISCARD_TOOL_NAMES, draftSummary };
