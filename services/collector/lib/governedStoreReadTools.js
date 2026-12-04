'use strict';
/**
 * QUOXON-ENGINE lane N, class 1 (quox#837): the governed QuoxVoice call record as an agent
 * read, the same store `quox voice calls` and the QuoxVoice Console read
 * (lib/telephony/voiceCallStore.js). Raw provider logs (twilio_list_calls) carry no turn
 * counts and mislabel direction; turnToolSelection withholds them when this tool is in
 * the pool and the user asks about calls.
 *
 * Org from the turn (ctx.orgId), never from the model. The counterparty number is masked
 * to its last four digits (ContactsQ rule: agents never hold a raw number). The totals come
 * from the whole store, not the page, so "N calls in total" is a total the tool returned.
 * A store that cannot be read is success:false with the reason, never "no calls".
 */

const NO_ORG = { success: false, error: 'No organization context for this turn; refusing to read.' };

function maskPeer(peer) {
  const s = String(peer || '');
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 4) return `***${digits.slice(-4)}`;
  return '***';
}

function shapeCall(c) {
  const dur = typeof c.started_at === 'number' && typeof c.ended_at === 'number' && c.ended_at > c.started_at
    ? Math.round((c.ended_at - c.started_at) / 1000) : null;
  return {
    call_sid: c.call_sid,
    direction: c.direction || 'unknown',
    peer: maskPeer(c.peer),
    started_at: c.started_at ? new Date(c.started_at).toISOString() : null,
    duration_sec: dur,
    turns: Array.isArray(c.transcript) ? c.transcript.length : 0,
    summary: String(c.summary || '').slice(0, 400),
    outcome: c.outcome || 'unknown',
    ...(c.outcome_reason ? { outcome_reason: c.outcome_reason } : {}),
  };
}

const MAX_TURNS = 200;

function callTurns(orgId, callId, limitIn) {
  try {
    const call = require('./telephony/voiceCallStore.js').getForOrg(orgId, callId);
    if (!call) return { success: false, error: 'Call not found for this organization.' };
    const asked = parseInt(limitIn, 10);
    const cap = Math.min(Math.max(asked || MAX_TURNS, 1), MAX_TURNS);
    const all = call.transcript;
    const turns = all.slice(0, cap).map((t) => {
      const ts = t && (t.ts || t.timestamp || t.at);
      const ms = typeof ts === 'number' ? (ts < 1e11 ? ts * 1000 : ts) : Date.parse(ts);
      return {
        speaker: String((t && (t.role || t.speaker)) || 'unknown'),
        text: String((t && (t.content != null ? t.content : t.text)) || ''),
        timestamp: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
      };
    });
    return {
      success: true,
      source: 'QuoxVoice call record',
      as_of: new Date().toISOString(),
      call: shapeCall(call),
      total_turns: all.length,
      truncated: all.length > turns.length,
      turns,
    };
  } catch (e) {
    return { success: false, error: `The QuoxVoice call record could not be read (${(e && e.code) || 'error'}). Say so; do not answer from another source.` };
  }
}

const voice_calls = {
  name: 'voice_calls',
  description: 'List the org\'s QuoxVoice calls from the governed call record (the store `quox voice calls` reads): direction (inbound or outbound), time, duration, turn count and summary, plus whole-store totals. Use this for any question about calls; raw provider logs (Twilio) do not track turns or Quox direction. Read-only.',
  input_schema: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: 'How many recent calls to return (1-50, default 20; 0 for totals only, the cheap answer to how-many asks).' },
      direction: { type: 'string', enum: ['inbound', 'outbound'], description: 'Optional filter.' },
      call_id: { type: 'string', description: 'A call_sid from the list: returns that one call\'s turns (speaker, text, timestamp; max 200, truncated:true when more) so "read me what was said" can be answered. Same record as `quox voice calls` JSON.' },
    },
    required: [],
  },
  execute: async (input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    if (input && input.call_id) return callTurns(orgId, String(input.call_id), input.limit);
    // limit 0 = totals only (a count ask never needs the rows).
    const asked = parseInt(input && input.limit, 10);
    const limit = asked === 0 ? 0 : Math.min(Math.max(asked || 20, 1), 50);
    try {
      const store = require('./telephony/voiceCallStore.js');
      let calls = (limit === 0 ? [] : store.listForOrg(orgId, input && input.direction ? 200 : limit)).map(shapeCall);
      if (input && input.direction) calls = calls.filter((c) => String(c.direction).toLowerCase().startsWith(input.direction.slice(0, 2))).slice(0, limit);
      const stats = store.statsForOrg(orgId);
      return {
        success: true,
        source: 'QuoxVoice call record',
        as_of: new Date().toISOString(),
        count: calls.length,
        total: stats.total_calls,
        totals: { calls: stats.total_calls, inbound: stats.inbound, outbound: stats.outbound, turns: stats.total_turns, avg_turns: stats.avg_turns },
        last_call_at: stats.last_call_at ? new Date(stats.last_call_at).toISOString() : null,
        calls,
      };
    } catch (e) {
      return { success: false, error: `The QuoxVoice call record could not be read (${(e && e.code) || 'error'}). Say so; do not answer from another source.` };
    }
  },
};

// The per-line policy keys that may hold a phone number; masked to last-4 on the
// way out so an agent never holds a raw third-party / owner-personal number
// (the same ContactsQ rule maskPeer enforces for call counterparties).
function sanitizePolicy(policy) {
  if (!policy || typeof policy !== 'object') return {};
  const out = { ...policy };
  if ('forward_to_mobile' in out) out.forward_to_mobile = maskPeer(out.forward_to_mobile);
  if (Array.isArray(out.caller_allowlist)) out.caller_allowlist = out.caller_allowlist.map(maskPeer);
  return out;
}

// QUOXON voice settings as an agent read: the same per-line policy the CLI
// `quox voice numbers list` and the QuoxVoice Console show (lib/telephony/numbersStore.js).
// Org from the turn (ctx.orgId), never the model. Phone-number policy fields are masked.
const voice_numbers = {
  name: 'voice_numbers',
  description: 'List this org\'s QuoxVoice phone lines (QuoxLines) and their per-line policy: the opener brand and name the line answers with, whether the IVR menu is on, voice, language, persona, verbosity, PIN requirement and recording mode. The same config `quox voice numbers list` and the QuoxVoice Console read. Use this for any question about how a line answers or is configured. Read-only; phone numbers in the policy are masked.',
  input_schema: {
    type: 'object',
    properties: {
      number: { type: 'string', description: 'Optional E.164 line to report on (e.g. +447782222972); omit to list all the org\'s lines.' },
    },
    required: [],
  },
  execute: async (input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    try {
      const store = require('./telephony/numbersStore.js');
      let lines = store.listForOrg(orgId);
      const want = input && input.number ? String(input.number).trim() : null;
      if (want) lines = lines.filter((l) => l.number === want);
      return {
        success: true,
        source: 'QuoxVoice per-line policy',
        as_of: new Date().toISOString(),
        count: lines.length,
        lines: lines.map((l) => ({ number: l.number, label: l.label || null, policy: sanitizePolicy(l.policy) })),
      };
    } catch (e) {
      return { success: false, error: `The QuoxVoice line policy could not be read (${(e && e.code) || 'error'}). Say so; do not answer from another source.` };
    }
  },
};

// LUCID-INTELLIGENCE 2026-11-12 (proof voice/chatgen-voice-identities-list ev_mwdn7p8i_e7cb8d): which caller numbers act
// on whose behalf, the same mapping `quox voice identities list` reads (lib/telephony/telephonyIdentityStore.js). Chat
// had no read for it, used the line list, found it empty and said none existed. Org from the turn; numbers masked.
const voice_identities = {
  name: 'voice_identities',
  description: 'List this org\'s QuoxVoice caller identities: which caller phone numbers are mapped to which user, so a call from that number acts on that person\'s behalf. The same mapping `quox voice identities list` reads. Use it for "which numbers can act for someone" or "whose number is this"; phone lines and how they answer are voice_numbers. Read-only; caller numbers are masked to their last four digits.',
  input_schema: { type: 'object', properties: {}, required: [] },
  execute: async (_input, ctx) => {
    const orgId = ctx && ctx.orgId;
    if (!orgId) return NO_ORG;
    try {
      const store = require('./telephony/telephonyIdentityStore.js');
      const rows = store.listForOrg(orgId);
      return {
        success: true,
        source: 'QuoxVoice caller identities',
        as_of: new Date().toISOString(),
        count: rows.length,
        identities: rows.map((r) => ({ number: maskPeer(r.number), user_id: r.user_id, label: r.label || null })),
      };
    } catch (e) {
      return { success: false, error: `The QuoxVoice caller identities could not be read (${(e && e.code) || 'error'}). Say so; do not answer from another source.` };
    }
  },
};

// class 5: the exact real TUI / CLI command for an ask (lib/commandGuidance.js).
const { quox_command_lookup } = require('./commandGuidance');

// QUOXON-AGG (quox#900): named aggregate reads (lib/aggregateReadTools.js).
const { AGGREGATE_READ_TOOLS } = require('./aggregateReadTools');

const GOVERNED_STORE_READ_TOOLS = { voice_calls, voice_numbers, voice_identities, quox_command_lookup, ...AGGREGATE_READ_TOOLS };

module.exports = { GOVERNED_STORE_READ_TOOLS, maskPeer, shapeCall };
