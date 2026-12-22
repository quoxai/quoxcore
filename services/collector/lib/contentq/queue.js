'use strict';

/**
 * CO-P4 ContentQ queue core (docs/CONTENTQ_P4_CONTRACT.md "Slot lifecycle" + "Approval risk tiers").
 *
 * One governed queue. A slot is a draft attached to a channel (x | blog), optionally a pillar and a time:
 *   queued -> approved (payload hash frozen) -> scheduled (due_at set) -> publishing -> published | submitted | failed
 *   plus cancelled. Every move is a conditional store transition, so two callers never both move one slot.
 *
 * The payload hash is sha256 over { v, draft_id, channel, title, body }. A draft edit after approval drops every
 * approved or scheduled slot whose hash no longer matches back to queued with the approval cleared
 * (requeueAfterEdit, called by the draft edit path); the publish lane re-checks the hash at pre-flight as well.
 *
 * Approval: this file never decides whether something needs a human. It RECORDS an approval that was already given:
 *   basis 'direct'   a person approving their own queue from the CLI/route (the route requires a human)
 *   basis 'approval' the approved resume of the ONE shared gate (approvalGate.withApprovalGate, tool content_queue)
 *   basis 'grant'    the shared gate found a standing grant covering the slot (approvalGate.checkApproval, via
 *                    lib/contentq/grants.js); re-verified here before it is recorded
 * Always-ask rules (alwaysAskReasons) are what no grant can cover: brand check not passed / not_checked, a claim or
 * price pattern, a Facts-facet price, a first publish to that brand + channel. Grants match brand + channel + pillar
 * exactly.
 *
 * Evidence: quox.content.queue / approve / schedule / cancel / grant / grant.revoke envelopes, ids and hashes only,
 * never the body (publish and fail come from lib/contentq/publishLane.js).
 */

const nodeCrypto = require('node:crypto');
const defaultStore = require('./store.js');

const MAX_REF = 128;
const PILLAR_RE = /^[a-z0-9][a-z0-9 _-]{0,63}$/i;
const CHANNEL_FORMAT = Object.freeze({ x: 'x', blog: 'blog' });
const PRICE_FACT_KEY_RE = /price|pricing|cost|fee|rate|plan|tariff|quote/i;

const ALWAYS_ASK_TEXT = Object.freeze({
  brand_check_failed: 'the brand check failed on this draft',
  brand_check_not_checked: 'the brand check did not run on this draft',
  claim_or_price: 'the text makes a claim or names a price (a currency amount, a percentage, "guarantee", "free" or "best")',
  facts_price: 'the text names a price from the brand Facts',
  facts_unavailable: 'the brand Facts could not be read, so a price in the text cannot be ruled out',
  first_publish_to_channel_brand: 'nothing has been published to this channel for this brand before',
});

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const sha256 = (s) => nodeCrypto.createHash('sha256').update(String(s)).digest('hex');
const bad = (error, message, status = 400) => ({ status, body: { error, message } });
const notFound = () => ({ status: 404, body: { error: 'slot_not_found', message: 'No content slot with that id in this organisation.' } });

/** The exact payload a slot will publish, as hashed. */
function payloadOf(draft, channel) {
  return { v: 1, draft_id: draft.id, channel, title: draft.title || null, body: String(draft.body ?? '') };
}

function payloadHash(draft, channel) {
  const p = payloadOf(draft, channel);
  return sha256(JSON.stringify([p.v, p.draft_id, p.channel, p.title, p.body]));
}

const CLAIM_PATTERNS = [
  ['currency', /[$£€¥]\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:usd|gbp|eur|dollars?|pounds?|euros?|quid)\b/i],
  ['percent', /\d\s?%|\bper\s?cent\b|\bpercent\b/i],
  ['guarantee', /\bguarantee(?:s|d|ing)?\b/i],
  ['free', /\bfree\b/i],
  ['best', /\bbest\b/i],
];

/** Which claim/price patterns the text hits (kinds only). */
function claimOrPriceHits(text) {
  const t = String(text ?? '');
  return CLAIM_PATTERNS.filter(([, re]) => re.test(t)).map(([k]) => k);
}

function valueText(v) {
  const raw = v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, 'value') ? v.value : v;
  if (raw === null || raw === undefined) return '';
  if (Array.isArray(raw)) return raw.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(', ');
  if (typeof raw === 'object') return JSON.stringify(raw);
  return String(raw);
}

/** Default Facts reader: the brand's price-shaped Facts entries, from the same internal resolve drafting uses. */
async function defaultResolveFacts(orgId, brandRef) {
  const { resolveBrandState } = require('../brandCanonClient.js');
  const r = await resolveBrandState(orgId, { brand: brandRef });
  if (r.state !== 'brand') throw new Error(`brand facts unavailable (${r.state}${r.reason ? `: ${r.reason}` : ''})`);
  const facts = (r.effective && r.effective.facets && r.effective.facets.facts) || {};
  const prices = Object.entries(facts).filter(([k]) => PRICE_FACT_KEY_RE.test(k)).map(([, v]) => valueText(v).trim()).filter((s) => s.length >= 2);
  return { prices };
}

const brandRefsOf = (slot, draft) => [slot && slot.brand_id, draft && draft.receipt && draft.receipt.brand && draft.receipt.brand.slug]
  .filter((r) => typeof r === 'string' && r);

function validAt(at, now) {
  if (at === undefined || at === null || at === '') return { ok: true, iso: null };
  if (typeof at !== 'string') return { ok: false };
  const ms = Date.parse(at);
  if (!Number.isFinite(ms) || ms <= now) return { ok: false };
  return { ok: true, iso: new Date(ms).toISOString() };
}

/**
 * @param {object} [deps]
 * @param {object}   [deps.store]        lib/contentq/store.js
 * @param {Function} [deps.audit]        storeAuditEnvelope
 * @param {Function} [deps.resolveFacts] async (orgId, brandRef) -> { prices: string[] }; throws when unreadable
 * @param {Function} [deps.now]          () => ms
 */
function createContentQueue(deps = {}) {
  const store = deps.store || defaultStore;
  const resolveFacts = deps.resolveFacts || defaultResolveFacts;
  const now = deps.now || (() => Date.now());

  async function emit(orgId, actor, intent, payload, slotId) {
    if (typeof deps.audit !== 'function') return;
    try {
      await deps.audit({
        type: 'event', from: actor || 'service.contentq', to: 'audit.system', intent,
        corr: `CONTENT_SLOT_${slotId || 'none'}`, payload: { org_id: orgId || null, ...payload },
      });
    } catch (err) { console.error(`[contentq] evidence failed (${intent}): ${err.message}`); }
  }

  const slotEvidence = (s) => ({ slot_id: s.id, draft_id: s.draft_id, draft_revision: s.draft_revision, brand_id: s.brand_id, channel: s.channel, pillar: s.pillar || null, status: s.status });

  /** The always-ask reasons for this draft on this channel. Never throws: an unreadable Facts facet is a reason. */
  async function alwaysAskReasons(orgId, draft, slot) {
    const reasons = [];
    const check = (draft.receipt && draft.receipt.check) || {};
    if (check.status !== 'checked' || typeof check.pass !== 'boolean') reasons.push('brand_check_not_checked');
    else if (check.pass !== true) reasons.push('brand_check_failed');
    const text = [draft.title, draft.body].filter(Boolean).join('\n');
    if (claimOrPriceHits(text).length) reasons.push('claim_or_price');
    try {
      const facts = await resolveFacts(orgId, slot.brand_id);
      const low = text.toLowerCase();
      if ((facts && Array.isArray(facts.prices) ? facts.prices : []).some((p) => typeof p === 'string' && p.trim() && low.includes(p.trim().toLowerCase()))) {
        reasons.push('facts_price');
      }
    } catch (err) {
      console.warn(`[contentq] brand facts unreadable org=${orgId} brand=${slot.brand_id} (${err.message}); asking`);
      reasons.push('facts_unavailable');
    }
    if (!store.hasPublished(orgId, slot.brand_id, slot.channel)) reasons.push('first_publish_to_channel_brand');
    return reasons;
  }

  /** { grant, always_ask } for a slot as it stands. grant is null unless one matches exactly AND nothing asks. */
  async function coverageFor(orgId, slot, draft) {
    const always = await alwaysAskReasons(orgId, draft, slot);
    if (always.length || !slot.pillar) return { grant: null, always_ask: always };
    const grant = store.findGrant(orgId, { brandRefs: brandRefsOf(slot, draft), channel: slot.channel, pillar: slot.pillar });
    return { grant: grant || null, always_ask: always };
  }

  async function coverage(orgId, slotId) {
    const slot = store.getSlot(orgId, slotId);
    if (!slot) return { grant: null, always_ask: [], error: 'slot_not_found' };
    const draft = store.getDraft(orgId, slot.draft_id);
    if (!draft || draft.status === 'discarded') return { grant: null, always_ask: [], error: 'draft_unavailable' };
    return coverageFor(orgId, slot, draft);
  }

  async function queue(body, ctx = {}) {
    const { orgId, actor } = ctx;
    const b = body && typeof body === 'object' ? body : {};
    const draftId = str(b.draft_id);
    if (!draftId || draftId.length > MAX_REF) return bad('draft_id_required', 'Name the draft to queue (draft_id).');
    const channel = str(b.channel);
    if (!channel || !Object.prototype.hasOwnProperty.call(CHANNEL_FORMAT, channel)) return bad('invalid_channel', `channel must be one of ${Object.keys(CHANNEL_FORMAT).join(', ')}.`);
    const pillar = b.pillar === undefined || b.pillar === null || b.pillar === '' ? null : b.pillar;
    if (pillar !== null && (typeof pillar !== 'string' || !PILLAR_RE.test(pillar))) return bad('invalid_pillar', 'pillar must be a short name (letters, digits, space, - or _; up to 64 characters).');
    const at = validAt(b.at, now());
    if (!at.ok) return bad('invalid_at', 'at must be an ISO time in the future.');
    const draft = store.getDraft(orgId, draftId);
    if (!draft) return { status: 404, body: { error: 'draft_not_found', message: 'No draft with that id in this organisation.' } };
    if (draft.status === 'discarded') return { status: 409, body: { error: 'draft_discarded', message: 'That draft was discarded; it cannot be queued.' } };
    if (draft.format !== CHANNEL_FORMAT[channel]) {
      return bad('channel_format_mismatch', `A ${draft.format} draft cannot go to channel ${channel}; queue an ${CHANNEL_FORMAT[channel]} draft there.`);
    }
    const slot = store.createSlot({
      orgId, draftId, draftRevision: draft.revision, brandId: draft.brand_id, channel, pillar, dueAt: at.iso,
      payloadSha256: payloadHash(draft, channel), createdBy: ctx.userId || null, initiatedBy: ctx.initiatedBy || 'person',
    });
    await emit(orgId, actor, 'quox.content.queue', { ...slotEvidence(slot), payload_sha256: slot.payload_sha256, due_at: slot.due_at, initiated_by: slot.initiated_by }, slot.id);
    return { status: 201, body: { slot } };
  }

  /**
   * Record an approval already given (see the module header for the three bases).
   * @param {object} a  { orgId, actor, approvedBy, basis, approvalId?, grantId?, expectedHash? }
   */
  async function approve(slotId, a = {}) {
    const { orgId, actor } = a;
    const basis = a.basis;
    if (!['direct', 'approval', 'grant'].includes(basis)) return bad('invalid_basis', 'basis must be direct, approval or grant.');
    if (basis === 'direct' && !str(a.approvedBy)) return bad('approver_required', 'A direct approval needs the person approving.');
    if (basis === 'approval' && !str(a.approvalId)) return bad('approval_id_required', 'An approval-card approval needs the approval id.');
    if (basis === 'grant' && !str(a.grantId)) return bad('grant_id_required', 'A grant approval needs the grant id.');
    if (basis !== 'direct' && !str(a.expectedHash)) return bad('expected_hash_required', 'An approval on someone else\'s behalf must name the payload hash it approved.');
    const slot = store.getSlot(orgId, slotId);
    if (!slot) return notFound();
    if (slot.status !== 'queued') return { status: 409, body: { error: 'not_queued', status_now: slot.status, message: `That slot is ${slot.status}; only a queued slot can be approved.` } };
    const draft = store.getDraft(orgId, slot.draft_id);
    if (!draft || draft.status === 'discarded') return { status: 409, body: { error: 'draft_unavailable', message: 'The draft behind this slot is gone or discarded; nothing was approved.' } };
    const current = payloadHash(draft, slot.channel);
    if (current !== slot.payload_sha256 || (a.expectedHash && a.expectedHash !== current)) {
      // The draft moved since it was queued (or since the card was filed): refresh the slot's hash so a person can look
      // again, and approve nothing now. Never approve a payload other than the one that was looked at.
      store.transitionSlot(orgId, slot.id, ['queued'], { payload_sha256: current, draft_revision: draft.revision });
      return { status: 409, body: { error: 'payload_changed', message: 'The draft changed after it was queued or put in front of an approver, so nothing was approved. Look at it again (quox content show) and approve the slot again.' } };
    }
    const cov = await coverageFor(orgId, slot, draft);
    let grantId = null;
    if (basis === 'grant') {
      if (!cov.grant || cov.grant.id !== a.grantId) {
        return { status: 409, body: { error: 'grant_does_not_cover', always_ask: cov.always_ask, message: 'No standing grant covers this slot as it stands, so it needs a person to approve it.' } };
      }
      grantId = cov.grant.id;
    }
    const approvedAt = new Date(now()).toISOString();
    const approvedBy = basis === 'grant' ? `grant:${grantId}` : (str(a.approvedBy) || null);
    const receipt = {
      v: 1, slot_id: slot.id, draft_id: slot.draft_id, draft_revision: draft.revision, brand_id: slot.brand_id, channel: slot.channel,
      pillar: slot.pillar || null, payload_sha256: current, approved_by: approvedBy, basis,
      approval_id: basis === 'approval' ? a.approvalId : null, grant_id: grantId, approved_at: approvedAt, always_ask: cov.always_ask,
    };
    const next = slot.due_at && Date.parse(slot.due_at) > now() ? 'scheduled' : 'approved';
    const moved = store.transitionSlot(orgId, slot.id, ['queued'], {
      status: next, approval_id: receipt.approval_id, grant_id: grantId, approved_by: approvedBy, approval_basis: basis,
      approved_at: approvedAt, payload_sha256: current, draft_revision: draft.revision, receipt, last_error: null,
      ...(next === 'approved' ? { due_at: null } : {}),
    });
    if (!moved) return { status: 409, body: { error: 'not_queued', message: 'That slot moved while it was being approved; nothing changed.' } };
    await emit(orgId, actor, 'quox.content.approve', {
      ...slotEvidence(moved), payload_sha256: current, approved_by: approvedBy, basis, approval_id: receipt.approval_id, grant_id: grantId, always_ask: cov.always_ask,
      // The person who asked (content_queue's requester), beside the approver, when the caller knows it.
      ...(str(a.requestedBy) ? { requested_by: str(a.requestedBy) } : {}),
    }, moved.id);
    if (next === 'scheduled') await emit(orgId, actor, 'quox.content.schedule', { ...slotEvidence(moved), due_at: moved.due_at, payload_sha256: current }, moved.id);
    return { status: 200, body: { slot: moved } };
  }

  async function schedule(slotId, body, ctx = {}) {
    const { orgId, actor } = ctx;
    const at = validAt(body && body.at, now());
    if (!at.ok || !at.iso) return bad('invalid_at', 'at must be an ISO time in the future.');
    const slot = store.getSlot(orgId, slotId);
    if (!slot) return notFound();
    if (slot.status === 'queued') return { status: 409, body: { error: 'not_approved', message: 'That slot is not approved yet; approve it first (quox content approve), then schedule it.' } };
    const moved = store.transitionSlot(orgId, slot.id, ['approved', 'scheduled'], { status: 'scheduled', due_at: at.iso, next_attempt_at: null });
    if (!moved) return { status: 409, body: { error: 'not_schedulable', status_now: slot.status, message: `That slot is ${slot.status}; only an approved or scheduled slot can be (re)scheduled.` } };
    await emit(orgId, actor, 'quox.content.schedule', { ...slotEvidence(moved), due_at: moved.due_at, payload_sha256: moved.payload_sha256 }, moved.id);
    return { status: 200, body: { slot: moved } };
  }

  async function cancel(slotId, ctx = {}) {
    const { orgId, actor } = ctx;
    const slot = store.getSlot(orgId, slotId);
    if (!slot) return notFound();
    const moved = store.transitionSlot(orgId, slot.id, ['queued', 'approved', 'scheduled'], { status: 'cancelled' });
    if (!moved) return { status: 409, body: { error: 'not_cancellable', status_now: slot.status, message: `That slot is ${slot.status}; it can no longer be cancelled.` } };
    await emit(orgId, actor, 'quox.content.cancel', slotEvidence(moved), moved.id);
    return { status: 200, body: { slot: moved } };
  }

  /** After a draft edit: every approved/scheduled slot whose payload no longer matches goes back to queued. */
  async function requeueAfterEdit(orgId, draftId, ctx = {}) {
    const draft = store.getDraft(orgId, draftId);
    if (!draft) return [];
    const out = [];
    for (const slot of store.listSlots(orgId, { draftId, limit: defaultStore.LIST_MAX })) {
      const h = payloadHash(draft, slot.channel);
      if (h === slot.payload_sha256) continue;
      if (slot.status === 'queued') {
        store.transitionSlot(orgId, slot.id, ['queued'], { payload_sha256: h, draft_revision: draft.revision });
        continue;
      }
      const moved = store.transitionSlot(orgId, slot.id, ['approved', 'scheduled'], {
        status: 'queued', payload_sha256: h, draft_revision: draft.revision, approval_id: null, grant_id: null,
        approved_by: null, approval_basis: null, approved_at: null, receipt: null, next_attempt_at: null,
        last_error: 'The draft was edited after approval, so the approval no longer applies; approve it again.',
      });
      if (!moved) continue;
      out.push(moved);
      await emit(orgId, ctx.actor, 'quox.content.queue', { ...slotEvidence(moved), payload_sha256: h, previous_payload_sha256: slot.payload_sha256, reason: 'edited_after_approval' }, moved.id);
    }
    return out;
  }

  async function list(query = {}, { orgId } = {}) {
    const status = str(query.status);
    if (status && !defaultStore.SLOT_STATUSES.includes(status)) return bad('invalid_status', `status must be one of ${defaultStore.SLOT_STATUSES.join(', ')}.`);
    return { status: 200, body: { slots: store.listSlots(orgId, { status, limit: query.limit }) } };
  }

  async function get(slotId, { orgId } = {}) {
    const slot = store.getSlot(orgId, slotId);
    return slot ? { status: 200, body: { slot } } : notFound();
  }

  // ── grants (the route requires a person with ORG_MANAGE_SETTINGS; no agent tool reaches these) ────────────────

  async function createGrant(body, ctx = {}) {
    const { orgId, actor } = ctx;
    const b = body && typeof body === 'object' ? body : {};
    const brand = str(b.brand) || str(b.brand_id);
    if (!brand || brand.length > MAX_REF) return bad('brand_required', 'Name the brand the grant is for (brand id or slug).');
    const channel = str(b.channel);
    if (!channel || !defaultStore.SLOT_CHANNELS.includes(channel)) return bad('invalid_channel', `channel must be one of ${defaultStore.SLOT_CHANNELS.join(', ')}.`);
    const pillar = str(b.pillar);
    if (!pillar || !PILLAR_RE.test(pillar)) return bad('invalid_pillar', 'A grant covers exactly one pillar (letters, digits, space, - or _; up to 64 characters).');
    if (!str(ctx.userId)) return { status: 403, body: { error: 'person_required', message: 'Only a person can create a standing grant.' } };
    const grant = store.createGrant({ orgId, brandId: brand, channel, pillar, createdBy: ctx.userId });
    await emit(orgId, actor, 'quox.content.grant', { grant_id: grant.id, brand_id: brand, channel, pillar, created_by: ctx.userId }, grant.id);
    return { status: 201, body: { grant } };
  }

  async function listGrants(query = {}, { orgId } = {}) {
    return { status: 200, body: { grants: store.listGrants(orgId, { includeRevoked: query.all === true || query.all === 'true' || query.all === '1' }) } };
  }

  async function revokeGrant(grantId, ctx = {}) {
    const { orgId, actor } = ctx;
    const g = store.getGrant(orgId, grantId);
    if (!g) return { status: 404, body: { error: 'grant_not_found', message: 'No standing grant with that id in this organisation.' } };
    if (g.revoked_at) return { status: 200, body: { grant: g } };
    const r = store.revokeGrant(orgId, grantId, { revokedBy: ctx.userId || null });
    await emit(orgId, actor, 'quox.content.grant.revoke', { grant_id: grantId, brand_id: g.brand_id, channel: g.channel, pillar: g.pillar, revoked_by: ctx.userId || null }, grantId);
    return { status: 200, body: { grant: r || store.getGrant(orgId, grantId) } };
  }

  return { queue, approve, schedule, cancel, requeueAfterEdit, list, get, coverage, alwaysAskReasons, createGrant, listGrants, revokeGrant, emit };
}

// ── the module default (wired by server.js; used by the gate, the agent tool and the draft edit path) ───────────

let _defaultDeps = {};
let _default = null;
function setQueueDeps(deps) { _defaultDeps = { ...(deps || {}) }; _default = null; }
function getDefaultQueue() {
  if (!_default) _default = createContentQueue(_defaultDeps);
  return _default;
}

const mdEscape = (s) => String(s ?? '').replace(/[\\`*_[\]<>|#]/g, (c) => `\\${c}`);

/**
 * The approval card for an agent's content_queue (approvalGate.buildAgentGateProposal): the exact text that will be
 * published, where, when, the frozen hash and why it asks. Sync, from the store as it stands; refuses (throws) when the
 * slot cannot be described, so nothing is filed blind.
 */
function describeQueueProposal(input, ctx = {}) {
  const refuse = (why) => { throw new Error(`approval_undescribed: ${why} (refused before anything was filed)`); };
  const orgId = ctx && ctx.orgId;
  const slotId = input && typeof input.slot_id === 'string' ? input.slot_id : '';
  const slot = defaultStore.getSlot(orgId, slotId);
  if (!slot) refuse('no queued content slot of this organisation named');
  const draft = defaultStore.getDraft(orgId, slot.draft_id);
  if (!draft) refuse('the draft behind the slot is gone');
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  const where = slot.channel === 'blog' ? 'a pull request on quox-website (a person still merges it)' : 'the connected X account';
  const quoted = String(draft.body).split('\n').map((l) => `> ${mdEscape(l)}`).join('\n');
  const check = (draft.receipt && draft.receipt.check) || {};
  const checkLine = check.status === 'checked' && typeof check.pass === 'boolean' ? (check.pass ? 'passed' : 'FAILED') : 'NOT CHECKED';
  const reasons = [];
  if (checkLine !== 'passed') reasons.push(checkLine === 'FAILED' ? ALWAYS_ASK_TEXT.brand_check_failed : ALWAYS_ASK_TEXT.brand_check_not_checked);
  if (claimOrPriceHits([draft.title, draft.body].filter(Boolean).join('\n')).length) reasons.push(ALWAYS_ASK_TEXT.claim_or_price);
  if (!defaultStore.hasPublished(orgId, slot.brand_id, slot.channel)) reasons.push(ALWAYS_ASK_TEXT.first_publish_to_channel_brand);
  const bodyMd = [
    `**${agentLabel}** asks to publish this ${slot.channel === 'blog' ? 'blog post' : 'X post'} to ${where}${slot.due_at ? ` at \`${slot.due_at}\`` : ' (unscheduled: a person schedules it after approval)'}.`,
    '',
    draft.title ? `**${mdEscape(draft.title)}**\n` : '',
    quoted,
    '',
    `Brand check: ${checkLine}. Pillar: ${slot.pillar ? mdEscape(slot.pillar) : 'none'}. Draft \`${draft.id}\` revision ${draft.revision}, slot \`${slot.id}\`.`,
    `Payload hash \`${slot.payload_sha256}\`: approving this approves exactly this text; any edit afterwards needs a new approval.`,
    reasons.length ? `\nWhy this asks: ${reasons.join('; ')}.` : '',
  ].join('\n');
  return {
    targetId: slot.id,
    reason: '',
    title: `${agentLabel} proposes: publish ${slot.channel === 'blog' ? 'a blog post' : 'an X post'} (${mdEscape(String(draft.title || draft.body).replace(/\s+/g, ' ').slice(0, 60))})`,
    bodyMd,
  };
}

/**
 * CONTENT-OPS: the content_discard approval card (lib/contentqDiscardTool.js): the draft id, brand, format and the title
 * or first line, so no one approves blind. Refuses (before anything is filed) a draft this org does not hold.
 */
function describeDiscardProposal(input, ctx = {}) {
  const refuse = (why) => { throw new Error(`approval_undescribed: ${why} (refused before anything was filed)`); };
  const orgId = ctx && ctx.orgId;
  const draftId = input && typeof input.draft_id === 'string' ? input.draft_id.trim() : '';
  const draft = draftId ? defaultStore.getDraft(orgId, draftId) : null;
  if (!draft) refuse('no draft of this organisation named');
  const agentLabel = String((ctx && ctx.agentId) || 'agent').toUpperCase();
  const brand = (draft.receipt && draft.receipt.brand && draft.receipt.brand.slug) || draft.brand_id;
  const firstLine = String(draft.body || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const headline = draft.title || firstLine;
  const live = defaultStore.listSlots(orgId, { draftId: draft.id, limit: 100 }).filter((s) => ['queued', 'approved', 'scheduled'].includes(s.status));
  const bodyMd = [
    `**${agentLabel}** asks to discard this ContentQ draft.`,
    `Draft \`${draft.id}\` (revision ${draft.revision}), brand ${mdEscape(brand)}, format ${mdEscape(draft.format)}.`,
    draft.title ? `**${mdEscape(draft.title)}**` : '',
    firstLine ? `> ${mdEscape(firstLine.slice(0, 280))}` : '',
    'Discard is soft: the draft is marked discarded and stays on record, and it can no longer be queued or published.',
    live.length ? `${live.length} queued slot(s) of it will not publish: ${live.map((s) => `\`${s.id}\``).join(', ')}.` : '',
    'Deny it if you still want this draft.',
  ].filter(Boolean).join('\n\n');
  return {
    targetId: draft.id,
    reason: '',
    title: `${agentLabel} proposes: discard the ${mdEscape(draft.format)} draft (${mdEscape(String(headline).replace(/\s+/g, ' ').slice(0, 60))})`,
    bodyMd,
  };
}

module.exports = {
  createContentQueue, payloadOf, payloadHash, claimOrPriceHits, defaultResolveFacts,
  setQueueDeps, getDefaultQueue, describeQueueProposal, describeDiscardProposal, ALWAYS_ASK_TEXT, PILLAR_RE,
};
