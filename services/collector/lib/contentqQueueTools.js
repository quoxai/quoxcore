'use strict';
/**
 * CO-P4 (docs/CONTENTQ_P4_CONTRACT.md "Chat"): HERALD's and the channel agents' ContentQ queue tools.
 *
 *   content_queue  queue a draft for X or the blog and ask for approval. ONE approval through the ONE shared gate
 *                  (approvalGate.withApprovalGate; content_queue is in AGENT_ALWAYS_PROPOSE_TOOLS and never in
 *                  DIRECT_REQUEST_OK_TOOLS, so even a person asking in chat gets the card). The only no-card path is a
 *                  standing grant the gate itself finds (approvalGate.checkApproval -> lib/contentq/grants.js), which
 *                  never covers an always-ask slot. Nothing in this file decides approval.
 *                  Steps: queue (in-process, org + person from ctx, initiated_by agent:<id>) -> gate input
 *                  { slot_id, payload_sha256 } (the hash from the store, never from the model) -> withApprovalGate ->
 *                  on the approved resume (or a grant) only: record the approval on the slot, bound to that hash.
 *                  The queue step is in-process because the approved resume runs with no bearer.
 *   content_slots  GET collector /api/v1/content/slots as the caller (ctx.token, OBO): read only.
 *
 * No agent tool approves a slot directly, schedules one, or creates or revokes a grant: those are a person's, on the
 * routes (lib/../routes/contentq.js).
 */

const { withApprovalGate } = require('./approvalGate');
const store = require('./contentq/store.js');
const { getDefaultQueue, payloadHash } = require('./contentq/queue.js');
const { reservationFor } = require('./contentq/grants.js');

const COLLECTOR_SELF = () => `http://127.0.0.1:${process.env.COLLECTOR_PORT || process.env.PORT || 9848}`;
const TIMEOUT_MS = 15000;
const MAX_REF = 128;
const MAX_LIMIT = 100;
const CHANNELS = Object.freeze(['x', 'blog']);

const CONTENTQ_QUEUE_TOOL_NAMES = Object.freeze(['content_queue', 'content_slots']);

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const refuse = (error, message, extra = {}) => ({ success: false, error, message, ...extra });

function slotSummary(s) {
  if (!s) return null;
  return {
    id: s.id, draft_id: s.draft_id, channel: s.channel, pillar: s.pillar || null, status: s.status, due_at: s.due_at || null,
    approved_by: s.approved_by || null, approval_basis: s.approval_basis || null, approval_id: s.approval_id || null,
    grant_id: s.grant_id || null, payload_sha256: s.payload_sha256, external_url: s.external_url || null,
    attempts: s.attempts, last_error: s.last_error || null,
  };
}

function normAt(at) {
  if (at === undefined || at === null || at === '') return null;
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '__invalid__';
}

/** Build the gate input for this call; queues a new slot (or reuses this agent's identical queued one) when needed. */
async function gateInputFor(input, ctx) {
  const orgId = ctx.orgId;
  const slotId = str(input && input.slot_id);
  if (slotId) {
    const slot = store.getSlot(orgId, slotId);
    if (!slot) return { refused: refuse('slot_not_found', 'No content slot with that id in this organisation.') };
    // The approved resume replays the exact stored input (withApprovalGate re-binds it by fingerprint).
    if (input._approvalId) return { gateInput: { ...input }, slot };
    if (slot.status !== 'queued') return { refused: refuse('not_queued', `That slot is already ${slot.status}; nothing to ask for.`, { slot: slotSummary(slot) }) };
    return { gateInput: { slot_id: slot.id, payload_sha256: slot.payload_sha256 }, slot };
  }
  const draftId = str(input && input.draft_id);
  if (!draftId || draftId.length > MAX_REF) return { refused: refuse('draft_id_required', 'Give the draft id (cdr_...) to queue; content_drafts lists them.') };
  const channel = str(input.channel);
  if (!CHANNELS.includes(channel)) return { refused: refuse('invalid_channel', `channel must be one of ${CHANNELS.join(', ')}.`) };
  const pillar = str(input.pillar);
  const at = normAt(input.at);
  const draft = store.getDraft(orgId, draftId);
  if (draft && draft.status !== 'discarded' && at !== '__invalid__') {
    const h = payloadHash(draft, channel);
    const same = store.listSlots(orgId, { draftId, status: 'queued', limit: 100 }).find((s) => s.channel === channel
      && (s.pillar || null) === pillar && (s.due_at || null) === at && s.payload_sha256 === h
      && String(s.initiated_by || '').startsWith('agent:'));
    if (same) return { gateInput: { slot_id: same.id, payload_sha256: same.payload_sha256 }, slot: same };
  }
  const agent = String(ctx.agentId || 'agent').trim().toLowerCase();
  const r = await getDefaultQueue().queue({ draft_id: draftId, channel, pillar, at: input.at }, {
    orgId, actor: `agent.${agent}`, userId: ctx.userId, initiatedBy: `agent:${agent}`,
  });
  if (r.status !== 201) return { refused: refuse(r.body.error, r.body.message) };
  const slot = r.body.slot;
  return { gateInput: { slot_id: slot.id, payload_sha256: slot.payload_sha256 }, slot };
}

async function call(url, ctx) {
  let resp;
  try {
    resp = await fetch(url, { headers: { Authorization: `Bearer ${ctx.token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    return { failed: refuse('request_failed', `GET ${new URL(url).pathname} failed: ${(err && err.message) || 'no answer'}`) };
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const code = (data && data.error) || `HTTP ${resp.status}`;
    let message = (data && data.message) || `ContentQ answered ${resp.status} (${code}).`;
    if (resp.status === 402 || code === 'LICENSE_REQUIRED') message = 'ContentQ is not licensed for this organisation.';
    if (resp.status === 401) message = 'Your session could not be used for this ContentQ request (it may have expired). Ask again to start a new turn.';
    return { failed: { success: false, status: resp.status, error: code, message } };
  }
  return { data };
}

const CONTENTQ_QUEUE_TOOLS = {
  content_queue: {
    name: 'content_queue',
    description: 'Queue one ContentQ draft to publish on X or as a blog post (a pull request on the website that a person merges), optionally under a content pillar and at a time, and ask for approval. It files ONE approval card showing the exact text; nothing is published until a person approves it (or a standing grant an admin made for exactly this brand, channel and pillar covers it; a grant never covers a failed or unchecked brand check, a price or claim, or a first post to a channel). After approval the slot publishes at its time. Never say it was published or scheduled before the result says so.',
    input_schema: {
      type: 'object',
      properties: {
        draft_id: { type: 'string', description: 'The draft id (cdr_...) from content_draft or content_drafts.' },
        channel: { type: 'string', enum: [...CHANNELS], description: 'x (an X post or thread from an x draft) or blog (a blog draft, opened as a website pull request).' },
        pillar: { type: 'string', description: 'The content pillar this belongs to (a short name), when the person named one.' },
        at: { type: 'string', description: 'When to publish, as an ISO time in the future (UTC). Omit when the person gave no time.' },
      },
      required: ['draft_id', 'channel'],
    },
    execute: async (input, ctx) => {
      if (!ctx || !ctx.orgId || !ctx.userId) return refuse('org_context_required', 'content_queue needs a signed-in person with organisation context.');
      const orgId = ctx.orgId;
      // The gate input is filled by preCardRefusal, which runs INSIDE the shared boundary (withApprovalGate) before
      // any card and before any resume: it queues (or finds) the slot and refuses there when it cannot. So the tool
      // reaches the one gate on every call, and checkApproval later reads this same object (fingerprint, grant).
      const gateInput = {};
      const preCardRefusal = async () => {
        let built;
        try {
          built = await gateInputFor(input || {}, ctx);
        } catch (err) {
          // A store that cannot be read refuses before any card is filed (a card for a slot that cannot exist is noise).
          console.error(`[contentq] content_queue could not read the queue org=${orgId}: ${err.message}`);
          return refuse('contentq_store_unavailable', 'The content queue could not be read right now, so nothing was queued and no approval was filed. Try again shortly.');
        }
        if (built.refused) return built.refused;
        Object.assign(gateInput, built.gateInput);
        return null;
      };

      const effect = async () => {
        const grant = reservationFor(gateInput);
        const claimed = ctx._claimedApproval || {};
        const approvalId = gateInput._approvalId || claimed.approval_id || null;
        if (!grant && !approvalId) return refuse('no_approval', 'No approval and no standing grant covers this slot, so nothing was approved.');
        const r = await getDefaultQueue().approve(gateInput.slot_id, {
          orgId, actor: `agent.${String(ctx.agentId || 'agent').toLowerCase()}`,
          basis: grant ? 'grant' : 'approval', grantId: grant ? grant.id : undefined, approvalId: grant ? undefined : approvalId,
          approvedBy: grant ? null : (ctx.approverId || claimed.approver || null), expectedHash: gateInput.payload_sha256,
          requestedBy: ctx.userId || null,
        });
        if (r.status !== 200) return refuse(r.body.error, r.body.message, { published: false, slot: slotSummary(store.getSlot(orgId, gateInput.slot_id)) });
        const s = r.body.slot;
        return {
          success: true, published: false, slot: slotSummary(s),
          message: s.status === 'scheduled'
            ? `Approved (${s.approval_basis}) and scheduled for ${s.due_at}; it has not been published yet.`
            : `Approved (${s.approval_basis}); not scheduled yet: a person schedules it with quox content schedule ${s.id} --at <time>.`,
        };
      };

      const res = await withApprovalGate('content_queue', gateInput, effect, ctx, { preCardRefusal });
      if (!gateInput.slot_id) return res;
      if (res && res.pending && res.approvalId) {
        store.transitionSlot(orgId, gateInput.slot_id, ['queued'], { approval_id: res.approvalId });
      }
      return { ...res, published: false, slot: slotSummary(store.getSlot(orgId, gateInput.slot_id)) };
    },
  },

  content_slots: {
    name: 'content_slots',
    description: "List this organisation's ContentQ publish queue (the same as `quox content slots`): each slot's draft, channel, pillar, status (queued, approved, scheduled, publishing, published, submitted, failed, cancelled), time, who approved it and how, and the published link. Read-only.",
    input_schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...store.SLOT_STATUSES], description: 'Only slots in this status.' },
        limit: { type: 'integer', description: `How many (max ${MAX_LIMIT}).` },
      },
      required: [],
    },
    execute: async (input, ctx) => {
      if (!ctx || !ctx.orgId || !ctx.token) return refuse('org_context_required', 'content_slots needs an authenticated user session with organisation context.');
      const sp = new URLSearchParams();
      if (input && input.status !== undefined && input.status !== null && input.status !== '') {
        if (!store.SLOT_STATUSES.includes(input.status)) return refuse('invalid_status', `status must be one of ${store.SLOT_STATUSES.join(', ')}.`);
        sp.set('status', input.status);
      }
      const lim = Number(input && input.limit);
      if (Number.isInteger(lim) && lim > 0) sp.set('limit', String(Math.min(lim, MAX_LIMIT)));
      const r = await call(`${COLLECTOR_SELF()}/api/v1/content/slots${sp.toString() ? `?${sp}` : ''}`, ctx);
      if (r.failed) return r.failed;
      if (!Array.isArray(r.data.slots)) return refuse('no_slot_list', 'GET /api/v1/content/slots returned no slot list');
      return { success: true, slots: r.data.slots.map(slotSummary) };
    },
  },
};

module.exports = { CONTENTQ_QUEUE_TOOLS, CONTENTQ_QUEUE_TOOL_NAMES, slotSummary };
