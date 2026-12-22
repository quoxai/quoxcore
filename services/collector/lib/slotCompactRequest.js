'use strict';

/**
 * slotCompactRequest.js - DEVSUITE-SLOTS-22 compact requests (owner order 2026-12-20).
 *
 * The session HOLDING a slot asks the owner, by ONE y/n approval card, to compact it:
 * `quox slot compact-request <slot> --reason "..."` -> POST /api/v1/slots/:name/compact-request.
 *
 * Shape reuses the Qlarity ask-to-grant flow (lib/qlarityGrantRequest.js): the card is minted with
 * lib/inboxMint.js and carries payload.callback_url; auth's inbox respond route dispatches it
 * (services/auth/lib/approvalCallback.js) to POST /api/internal/slots/compact-request/decide.
 *
 * HARD RULES
 *  - Only the verified current holder files: the caller names the slot's holder_session, is never a service
 *    key, and an agent must BE the one holding the slot: an attach agent (holder_identity agent:<id>) or a
 *    resident session on the hold's own host (holder_identity resident:<host>).
 *  - The filer only FILES. The compact control row is created ONLY by decide, behind req.service, and only for
 *    an approve bound to the REAL stored inbox item (same org, our action, resolved, approve-shaped, decided by
 *    a human users row whose active role in the org is owner or admin). The control is the existing `slot control <slot> compact` row (lib/slotControl.js
 *    store.create + the quox.slot.control witness), requested by the approving human, via 'approval', with the
 *    approval id in the envelope. Deny or expiry: nothing is created.
 *  - One open request per slot: a second while one is open is a 409 naming the open card. An open row whose card
 *    is no longer open (resolved, cancelled, expired, gone) is closed on the next filing.
 */

const crypto = require('crypto');
const { deriveActorType } = require('../utils/actorType.js');
const { residentIdentityFor } = require('./devSessionOwners.js');

const CALLBACK_URL = '/api/internal/slots/compact-request/decide';
const COMPACT_ACTION = 'slot_compact';
const SOURCE = 'quoxslots';
const REASON_MAX = 500;
// The card is a steering surface (VULCAN review): the filer's words are shown inert, on one line, capped.
const REASON_SHOWN_MAX = 280;
const CARD_SESSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
// C0/C1 controls, DEL, and the bidi / format characters (LRM, RLM, ALM, embeddings, overrides, isolates,
// zero-width and other Cf) that can reorder or hide text on the card.
const UNSAFE_CHARS_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const TOKENS_MAX = 100000000;
const APPROVE_ACTIONS = new Set(['approve', 'approved', 'yes', 'y']);
const NON_HUMAN_PROOFS = new Set(['service', 'agent_driven_test', 'human_unproven']);
const OPEN_ITEM_STATES = new Set(['open', 'pending', 'snoozed']);
const DECIDER_ROLES = new Set(['owner', 'admin']);

function createSlotCompactRequestStore({ getDb }) {
  const db = () => getDb();
  const now = () => new Date().toISOString();
  return {
    create({ orgId, slotId, slotName, holderSession, filedBy, reason, tokens }) {
      const id = `ccr_${crypto.randomBytes(10).toString('hex')}`;
      db().prepare(`INSERT INTO dev_slot_compact_requests
        (id, org_id, slot_id, slot_name, holder_session, filed_by, reason, tokens, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
        .run(id, orgId, slotId, slotName, holderSession, filedBy || null, reason, tokens === undefined ? null : tokens, now());
      return id;
    },
    setItem({ id, itemId }) {
      db().prepare('UPDATE dev_slot_compact_requests SET item_id = ? WHERE id = ?').run(itemId, id);
    },
    setControl({ id, controlId }) {
      db().prepare('UPDATE dev_slot_compact_requests SET control_id = ? WHERE id = ?').run(controlId, id);
    },
    remove({ id }) {
      db().prepare('DELETE FROM dev_slot_compact_requests WHERE id = ?').run(id);
    },
    openForSlot({ orgId, slotName }) {
      return db().prepare(`SELECT * FROM dev_slot_compact_requests WHERE org_id = ? AND slot_name = ? AND status = 'open'
        ORDER BY created_at DESC, rowid DESC`).all(orgId, slotName);
    },
    byItem({ orgId, itemId }) {
      return db().prepare('SELECT * FROM dev_slot_compact_requests WHERE org_id = ? AND item_id = ?').get(orgId, itemId) || null;
    },
    // CAS open -> status, exactly once.
    close({ id, status, decidedBy, controlId }) {
      const info = db().prepare(`UPDATE dev_slot_compact_requests SET status = ?, decided_by = ?, control_id = ?, decided_at = ?
        WHERE id = ? AND status = 'open'`).run(status, decidedBy || null, controlId || null, now(), id);
      return info.changes === 1;
    },
  };
}

/**
 * The filer's reason as inert card text: one line (every whitespace run, newlines included, becomes one space),
 * no control or bidi characters, no backticks (it is rendered inside a code span, so markdown headings, links
 * and a fake "Owner note:" stay literal), capped at REASON_SHOWN_MAX characters.
 */
function inertReason(raw) {
  const flat = String(raw).replace(/\s+/gu, ' ').replace(UNSAFE_CHARS_RE, '').replace(/`/g, '').replace(/ {2,}/g, ' ').trim();
  const chars = Array.from(flat);
  if (chars.length <= REASON_SHOWN_MAX) return flat;
  return `${chars.slice(0, REASON_SHOWN_MAX - 3).join('').trimEnd()}...`;
}

function fmtTokens(n) {
  return `${Math.round(n / 1000)}k tokens (${Number(n).toLocaleString('en-GB')})`;
}

function createSlotCompactRequestHandlers({ devSlots, controlStore, store, resolveOrgId, audit, mintInboxItem, fetchItem }) {
  // POST /api/v1/slots/:name/compact-request  { holder_session, reason, tokens? }
  const file = async (req, res) => {
    try {
      const orgId = resolveOrgId(req);
      if (!orgId) return res.status(400).json({ error: 'org could not be resolved' });
      const actor = deriveActorType(req);
      if (actor !== 'human' && actor !== 'agent') {
        return res.status(403).json({ error: 'only the session holding this slot may ask to compact it' });
      }
      const slot = devSlots.getSlot({ orgId, name: req.params.name });
      if (!slot) return res.status(404).json({ error: 'unknown slot' });
      const body = req.body || {};
      const session = typeof body.holder_session === 'string' && body.holder_session ? body.holder_session : null;
      const u = req.user || {};
      const notHolder = () => res.status(403).json({ error: 'only the session holding this slot may ask to compact it' });
      if (slot.state !== 'held' || !slot.holder_session || !session || session !== slot.holder_session) return notHolder();
      // The session name is printed on the owner card: only a plain name gets there.
      if (!CARD_SESSION_RE.test(session)) {
        return res.status(400).json({ error: 'this session name cannot be shown on an approval card (letters, digits, . _ - only, 64 max); compact it with slot control instead' });
      }
      if (actor === 'agent') {
        // An agent must be the very agent holding the slot: an attach caller (holder_identity agent:<id>), or a
        // resident session (`quox --as self`, no attach lease) whose host-bound identity took the hold
        // (holder_identity resident:<host>, the rule slot say uses). A resident on another host never matches.
        const resident = residentIdentityFor(req);
        const attachHolder = !!(u.attach_lease_id && u.agent_id && slot.holder_identity === `agent:${u.agent_id}`);
        const residentHolder = !!(resident && slot.holder_identity === resident);
        if (!attachHolder && !residentHolder) return notHolder();
      }
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > REASON_MAX) {
        return res.status(400).json({ error: `reason is required (1 to ${REASON_MAX} characters)` });
      }
      const shownReason = inertReason(reason);
      if (!shownReason) return res.status(400).json({ error: 'reason has no printable text' });
      let tokens;
      if (body.tokens !== undefined && body.tokens !== null) {
        if (!Number.isInteger(body.tokens) || body.tokens < 0 || body.tokens > TOKENS_MAX) {
          return res.status(400).json({ error: 'tokens must be a whole number of context tokens' });
        }
        tokens = body.tokens;
      }

      // One open request per slot. A row whose card is no longer open is closed here.
      for (const open of store.openForSlot({ orgId, slotName: slot.name })) {
        let item = null;
        try {
          item = open.item_id ? await fetchItem({ orgId, itemId: open.item_id }) : null;
        } catch (err) {
          return res.status(409).json({
            error: `a compact request for slot ${slot.name} is already open (card ${open.item_id}) and its state could not be checked: ${err.message}`,
            item_id: open.item_id, request_id: open.id,
          });
        }
        if (item && OPEN_ITEM_STATES.has(item.status)) {
          return res.status(409).json({
            error: `a compact request for slot ${slot.name} is already open: card ${open.item_id}; wait for the owner's answer`,
            item_id: open.item_id, request_id: open.id,
          });
        }
        store.close({ id: open.id, status: 'closed' });
      }

      const filedBy = actor === 'agent' ? `agent:${u.agent_id}` : (u.userId || u.id || u.email || 'human');
      const requestId = store.create({
        orgId, slotId: slot.id, slotName: slot.name, holderSession: session, filedBy, reason, tokens,
      });
      const ctx = tokens === undefined ? 'not reported' : fmtTokens(tokens);
      const minted = await mintInboxItem({
        orgId,
        title: `Compact the Claude session on slot ${slot.name}${tokens === undefined ? '' : ` at ${Math.round(tokens / 1000)}k tokens`}?`,
        bodyMd: [
          `The session holding slot **${slot.name}** (session \`${session}\`) asks you to compact its context.`,
          '',
          `- Context now: ${ctx}`,
          `- Reason it gave: \`${shownReason}\``,
          '',
          `Yes: the slot keeper sends /compact to that session (the same as \`quox slot control ${slot.name} compact\`), then tells it to carry on.`,
          'No: nothing happens; the session keeps running as it is.',
        ].join('\n'),
        kind: 'approval',
        priority: 'normal',
        payload: {
          source: SOURCE,
          what: {
            action: 'compact a Claude session',
            target: `slot ${slot.name}`,
            summary: `send /compact to the session holding slot ${slot.name} (${ctx})`,
          },
          action: COMPACT_ACTION,
          action_params: { org_id: orgId, slot: slot.name, request_id: requestId },
          callback_url: CALLBACK_URL,
          tokens: tokens === undefined ? null : tokens,
          reason: shownReason,
        },
      });
      if (!minted || !minted.ok || !minted.itemId) {
        store.remove({ id: requestId });
        return res.status(502).json({ error: `the approval card could not be filed: ${(minted && minted.error) || 'no card id returned'}` });
      }
      store.setItem({ id: requestId, itemId: minted.itemId });
      audit({
        type: 'intent', from: actor === 'agent' ? `agent.${u.agent_id}` : `session.${session}`, to: 'audit.system',
        intent: 'quox.slot.compact_request', corr: slot.id,
        payload: { org_id: orgId, name: slot.name, request_id: requestId, item_id: minted.itemId, tokens: tokens === undefined ? null : tokens, holder_session: session },
      });
      return res.status(201).json({ request_id: requestId, item_id: minted.itemId });
    } catch (err) {
      console.error('[DevSlots] compact request failed:', err.message);
      return res.status(500).json({ error: 'compact request failed' });
    }
  };

  // POST /api/internal/slots/compact-request/decide (auth's approval callback). Service only.
  const decide = async (req, res) => {
    try {
      if (!req.service) return res.status(401).json({ error: 'This endpoint requires internal service authentication' });
      const { inbox_item_id: itemId, action, action_params: params } = req.body || {};
      if (action !== 'approve' && action !== 'deny') return res.status(400).json({ error: 'action must be "approve" or "deny"' });
      const orgId = params && typeof params.org_id === 'string' ? params.org_id : null;
      const refuse = (why, status = 403) => {
        audit({
          type: 'event', from: 'system.collector', to: 'audit.system', intent: 'quox.slot.compact_request.refused',
          corr: itemId || null, payload: { org_id: orgId, item_id: itemId || null, reason: why },
        });
        return res.status(status).json({ error: 'compact_request_not_verified', detail: why });
      };
      if (!itemId || !orgId) return refuse('inbox_item_id and action_params.org_id are required');
      const row = store.byItem({ orgId, itemId });
      if (!row) return refuse('no compact request was filed with that card in that org');
      if (params.request_id !== row.id || params.slot !== row.slot_name) return refuse('the callback does not match the filed request');

      if (action === 'deny') {
        const closed = store.close({ id: row.id, status: 'denied', decidedBy: req.body.approver || null });
        audit({
          type: 'event', from: req.body.approver ? `human.${req.body.approver}` : 'system.inbox', to: 'audit.system',
          intent: 'quox.slot.compact_request.denied', corr: row.slot_id,
          payload: { org_id: orgId, name: row.slot_name, request_id: row.id, approval_id: itemId },
        });
        return res.json({ denied: true, request_id: row.id, already_closed: !closed });
      }

      let item;
      try {
        item = await fetchItem({ orgId, itemId });
      } catch (err) {
        return refuse(`could not verify the approval: ${err && err.message}`);
      }
      if (!item) return refuse('inbox item not found in that org');
      if (item.org_id !== orgId) return refuse('inbox item belongs to a different org');
      if (item.kind !== 'approval') return refuse('inbox item is not an approval');
      const payload = item.payload && typeof item.payload === 'object' ? item.payload : {};
      if (payload.source !== SOURCE || payload.action !== COMPACT_ACTION) return refuse('inbox item is not a slot compact request');
      const stored = payload.action_params && typeof payload.action_params === 'object' ? payload.action_params : {};
      if (stored.request_id !== row.id || stored.slot !== row.slot_name || stored.org_id !== orgId) return refuse('card does not match the filed request');
      if (item.status !== 'resolved') return refuse(`inbox item is not decided (status=${item.status})`);
      const recorded = item.response && typeof item.response.action === 'string' ? item.response.action.trim().toLowerCase() : '';
      if (!APPROVE_ACTIONS.has(recorded)) return refuse(`recorded decision is '${recorded || 'missing'}', not an approval`);
      const proof = item.response && typeof item.response.decision_proof === 'string' ? item.response.decision_proof : null;
      if (proof && NON_HUMAN_PROOFS.has(proof)) return refuse(`decision was recorded as '${proof}', not a proven human decision`);
      if (!item.resolved_by || item.resolved_by_is_human !== true) return refuse('the decision was not made by a human user');
      // WHO may decide (VULCAN review): only an owner or admin of this org. The role is the resolver's ACTIVE
      // membership role as auth's internal item read reports it, never the callback body's approver_role.
      if (!DECIDER_ROLES.has(item.resolved_by_role)) {
        return refuse(`the decision was made by a ${item.resolved_by_role || 'roleless'} user; only an owner or admin may approve a compact`);
      }

      if (row.status !== 'open') return res.status(409).json({ error: `this compact request was already ${row.status}`, request_id: row.id });
      const slot = devSlots.getSlot({ orgId, name: row.slot_name });
      if (!slot || slot.state !== 'held' || slot.holder_session !== row.holder_session) {
        store.close({ id: row.id, status: 'closed', decidedBy: item.resolved_by });
        return res.status(409).json({ error: `slot ${row.slot_name} changed hands since the request; nothing was compacted`, request_id: row.id });
      }
      // Claim the request first (single use), then the existing compact control as the approving human.
      if (!store.close({ id: row.id, status: 'approved', decidedBy: item.resolved_by })) {
        return res.status(409).json({ error: 'this compact request was already decided', request_id: row.id });
      }
      const by = String(item.resolved_by);
      const controlId = controlStore.create({
        orgId, slotId: slot.id, slotName: slot.name, command: 'compact', requestedBy: by, requestedVia: 'approval',
      });
      store.setControl({ id: row.id, controlId });
      audit({
        type: 'intent', from: `human.${by}`, to: 'audit.system', intent: 'quox.slot.control', corr: slot.id,
        payload: {
          org_id: orgId, name: slot.name, command: 'compact', requested_via: 'approval', control_id: controlId,
          approval_id: itemId, request_id: row.id,
        },
      });
      return res.json({ approved: true, request_id: row.id, control_id: controlId, approval_id: itemId });
    } catch (err) {
      console.error('[DevSlots] compact request decide failed:', err.message);
      return res.status(500).json({ error: 'compact request decide failed' });
    }
  };

  return { file, decide };
}

module.exports = {
  createSlotCompactRequestStore, createSlotCompactRequestHandlers, CALLBACK_URL, COMPACT_ACTION,
};
