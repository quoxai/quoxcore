'use strict';
/**
 * The calls one person may see, for LADON's office brief ("who rang while I was out", AQ-9H Phase 4; shape agreed
 * VoiceQ x LADON 2026-11-14). Owner card 01K7D32626M785CSGP92GTJFZT = a: an org owner or admin sees every call on the
 * org's line; any other member sees only calls from or to their own mapped number (telephony identities). Peers are
 * masked (the same mask as voice_calls / voice_identities), and no transcript or summary text is returned.
 * The call record has no missed/voicemail field, so outcome is what the store derives: answered or unknown.
 */
const { maskPeer } = require('../governedStoreReadTools.js');

const MAX_LIMIT = 50;

function defaultDeps() {
  return {
    listCalls: (orgId) => require('./voiceCallStore.js').listForOrg(orgId, 200),
    listIdentities: (orgId) => require('./telephonyIdentityStore.js').listForOrg(orgId),
    listLines: (orgId) => require('./numbersStore.js').listForOrg(orgId),
    now: () => Date.now(),
  };
}

function callsForPerson({ orgId, userId = null, sinceMs = 0, limit = 20, isAdmin = false } = {}, deps = {}) {
  if (!orgId) throw Object.assign(new Error('an org is required'), { code: 'org_required' });
  const d = { ...defaultDeps(), ...deps };
  const asOf = new Date(d.now()).toISOString();
  const n = Math.min(Math.max(parseInt(limit, 10) || 20, 1), MAX_LIMIT);
  let lines = [];
  try { lines = d.listLines(orgId) || []; } catch (_e) { return { items: [], coverage: { state: 'down', as_of: asOf } }; }
  if (!lines.length) return { items: [], coverage: { state: 'not_connected', as_of: asOf } };
  let calls; let ids;
  try { calls = d.listCalls(orgId) || []; ids = d.listIdentities(orgId) || []; } catch (_e) {
    return { items: [], coverage: { state: 'down', as_of: asOf } };
  }
  const own = new Set(ids.filter((i) => userId && i.user_id === userId).map((i) => i.number));
  const since = Number(sinceMs) || 0;
  const items = calls
    .filter((c) => c && c.org_id === orgId && (Number(c.started_at) || 0) >= since)
    .filter((c) => isAdmin === true || own.has(c.peer))
    .sort((a, b) => (Number(b.started_at) || 0) - (Number(a.started_at) || 0))
    .slice(0, n)
    .map((c) => ({
      call_sid: c.call_sid,
      direction: c.direction === 'outbound' ? 'outbound' : 'inbound',
      started_at_ms: Number(c.started_at) || null,
      peer_contact_name: null,
      peer_masked: maskPeer(c.peer),
      outcome: c.outcome === 'answered' ? 'answered' : 'unknown',
    }));
  return { items, coverage: { state: 'ok', as_of: asOf } };
}

module.exports = { callsForPerson };
