/**
 * CommanderQ COMMITMENT tools (COMMANDERQ P8) — commitment ledger.
 *
 * Lets CommanderQ treat a promise as a governed object: record it, find open/overdue ones,
 * and resolve them (fulfilled / escalated / cancelled). Escalation surfaces to a human inbox;
 * Q never silently drops a promise.
 *
 * AQ-9H LADON P1a (owner S7): the names and input shapes are kept, and the tools are now
 * in-process wrappers over commitments.db (lib/commitments/p8Wrappers.js), writing
 * `agent_promise` rows owned by the person on the trusted ctx. The volt commitment_ledger is
 * the one-time migration source (lib/commitments/migrateP8.js). A store write failure now
 * fails the call, and an escalation card carries the id, status and note length, never the note.
 */

'use strict';

const p8 = require('./commitments/p8Wrappers.js');

function fail(e) {
  return { success: false, error: (e && (e.code || e.message)) || String(e), ...(e && e.status ? { status: e.status } : {}) };
}

const COMMANDERQ_COMMITMENT_TOOLS = {
  commitment_create: {
    name: 'commitment_create',
    description: 'Record a promise you are making as a governed commitment: a signed, witnessed object with an owner, an optional due time, and a channel. Use whenever you tell the user you will do something later ("I\'ll call back with the deploy result", "I\'ll chase this by 5pm") so it can be tracked, chased, and never silently dropped. Never use it for a promise the user made to someone ("I told Sam I\'d send the quote"): that is the user\'s own commitment, recorded with commitments_add in their exact words, and stored here it would be wrongly filed as your promise. Returns a commitment_id.',
    input_schema: {
      type: 'object',
      properties: {
        promise: { type: 'string', description: 'The promise, in plain language.' },
        owner: { type: 'string', description: 'Who is responsible (agent id or human ref). Defaults to you (agent.quox) if omitted upstream.' },
        due_at: { type: 'string', description: 'Optional ISO8601 deadline.' },
        channel: { type: 'string', description: 'Optional channel where it will be fulfilled (chat/telegram/call).' },
      },
      required: ['promise', 'owner'],
    },
    async execute(input, ctx) {
      try {
        const r = await p8.createAgentPromise(ctx, { promise: input.promise, owner: input.owner, due_at: input.due_at, channel: input.channel });
        return { success: true, ...r };
      } catch (e) { return fail(e); }
    },
  },

  commitment_list: {
    name: 'commitment_list',
    description: 'List the promises you (the agent) have made, recorded with commitment_create (agent promises only). It does NOT show the person\'s own commitments: for what the user promised someone or is owed, use commitments_list. filter: "open" (default), "overdue" (open and past due), "all", or a specific status (fulfilled/escalated/cancelled). Use "overdue" to find your promises that need chasing.',
    input_schema: {
      type: 'object',
      properties: { filter: { type: 'string', description: 'open | overdue | all | fulfilled | escalated | cancelled' } },
    },
    async execute(input, ctx) {
      try {
        return { success: true, ...p8.listAgentPromises(ctx, { filter: (input && input.filter) || 'open' }) };
      } catch (e) { return fail(e); }
    },
  },

  commitment_resolve: {
    name: 'commitment_resolve',
    description: 'Resolve a commitment: mark it fulfilled, escalated, or cancelled (with an optional note). Escalating files a human inbox card. Only an open commitment can be resolved. Use when you have delivered on a promise, or when it needs a human.',
    input_schema: {
      type: 'object',
      properties: {
        commitment_id: { type: 'string' },
        status: { type: 'string', enum: ['fulfilled', 'escalated', 'cancelled'] },
        note: { type: 'string', description: 'Optional short note on the resolution.' },
      },
      required: ['commitment_id', 'status'],
    },
    async execute(input, ctx) {
      try {
        const r = await p8.resolveAgentPromise(ctx, { commitment_id: input.commitment_id, status: input.status, note: input.note });
        if (!r.ok) return { success: false, ...r };
        return { success: true, ...r };
      } catch (e) { return fail(e); }
    },
  },
};

module.exports = { COMMANDERQ_COMMITMENT_TOOLS };
